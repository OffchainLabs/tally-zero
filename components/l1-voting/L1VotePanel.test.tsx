// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";
import {
  claimTypedData,
  type LaterVote,
  type LaterVoteBlocker,
  multicall3Abi,
} from "@/lib/l1-voting/later-vote";

import { L1VotePanel } from "./L1VotePanel";
import { useVotePanel } from "./vote/use-vote-panel";
import { voteHistory } from "./vote/use-vote-runner";

/**
 * The panel runs against mocked wagmi hooks and a small fake chain behind readLaterVote: the
 * chain records what is proven and claimed, and a mined transaction changes what the next read
 * returns. Transactions are encoded by the real later-vote helpers.
 */

const voteElement = (id: string) => screen.getByTestId(`l1-vote-${id}`);
const findVoteElement = (id: string) => screen.findByTestId(`l1-vote-${id}`);
const queryVoteElement = (id: string) => screen.queryByTestId(`l1-vote-${id}`);
const voteText = (id: string) => voteElement(id).textContent;
const findVoteText = async (id: string) =>
  (await findVoteElement(id)).textContent;

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
const OTHER_ACCOUNT = addr(0xb2);
const ASSERTION = keccak256(toHex("assertion")) as Hex;
const PROPOSAL_ID = "7";
const POWER = BigInt(1000) * BigInt(10) ** BigInt(18);

const deployment = {
  governor: addr(1),
  stateMirror: addr(3),
  l1DelegateMapping: addr(4),
  l2DelegateMapping: addr(8),
  multicall3: addr(5),
  excludeAddress: addr(6),
  l1ChainId: 1,
  l2ChainId: 42161,
  l2Token: addr(7),
} as PinnedDeployment;

const mocks = vi.hoisted(() => ({
  account: { address: undefined as string | undefined, isConnected: false },
  sendTransactionAsync: vi.fn(),
  signTypedDataAsync: vi.fn(),
  recover: vi.fn(),
  wrongNetwork: false,
  writeContractAsync: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
  getTransactionReceipt: vi.fn(),
  readContract: vi.fn(),
  readLaterVote: vi.fn(),
  readCurrentVotes: vi.fn(),
  registrations: vi.fn(),
  /** Arbitrum One: DelegateMapping.claimed(delegate), and account code. */
  l2Claimed: vi.fn(),
  l2Code: vi.fn(),
  /** Ethereum: the connected account's code. */
  l1Code: vi.fn(),
  /** Arbitrum One multicall: the suggested addresses' voting power. */
  l2Multicall: vi.fn(),
  openSettings: vi.fn(),
  /** Asks the wallet to switch to Ethereum; resolves once it is there. */
  ensure: vi.fn(async () => {}),
  l2Rpc: "https://arb.example",
  /** The chain the Arbitrum One RPC says it serves. */
  l2ChainId: 42161 as number | Promise<number>,
  env: {} as Record<string, string | undefined>,
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({
    ensure: mocks.ensure,
    isWrongNetwork: mocks.wrongNetwork,
  }),
}));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => ({ l2Rpc: mocks.l2Rpc, isHydrated: true }),
}));
vi.mock("@/context/SettingsSheetContext", () => ({
  useSettingsSheet: () => ({ openSettings: mocks.openSettings }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/l1-voting/later-vote", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/later-vote")>()),
  readLaterVote: mocks.readLaterVote,
  readCurrentVotes: mocks.readCurrentVotes,
}));
vi.mock("@/hooks/use-profile-name", () => ({
  useProfileName: () => null,
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { registrations: mocks.registrations },
}));
vi.mock("viem", async (importActual) => ({
  ...(await importActual<typeof import("viem")>()),
  recoverTypedDataAddress: mocks.recover,
  createPublicClient: () => ({
    uid: mocks.l2Rpc,
    getChainId: async () => mocks.l2ChainId,
    getBlock: async () => ({ timestamp: BigInt(1_764_000_000) }),
    readContract: ({ args }: { args: [string] }) => mocks.l2Claimed(args[0]),
    getCode: ({ address }: { address: Address }) => mocks.l2Code(address),
    multicall: (args: unknown) => mocks.l2Multicall(args),
  }),
}));
// Wagmi keeps the public client stable across ordinary renders.
const l1Client = {
  waitForTransactionReceipt: mocks.waitForTransactionReceipt,
  getTransactionReceipt: mocks.getTransactionReceipt,
  readContract: mocks.readContract,
  getCode: mocks.l1Code,
};
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => l1Client,
  useSendTransaction: () => ({
    sendTransactionAsync: mocks.sendTransactionAsync,
  }),
  useConfig: () => ({}),
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
}));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ ...mocks.account, chainId: 1 }),
  getWalletClient: async () => ({ signTypedData: mocks.signTypedDataAsync }),
}));

// ---- A fake chain ----

type Voter = {
  votesProven: boolean;
  /** The delegate's L1 address for the snapshot is on chain (claimed by signature or proven). */
  registered: boolean;
  /** The delegate's L1 address can only come from its signature. */
  signs: boolean;
  claimedOnL1: Address | null;
  voted: boolean;
};

const chain = {
  head: BigInt(100),
  blocker: null as LaterVoteBlocker | null,
  voters: new Map<string, Voter>(),
  /** Every transaction sent, by hash. */
  sent: new Map<Hex, { to: Address; data: Hex }>(),
  nonce: 0,
};

function voterState(voter: Address): Voter {
  const key = voter.toLowerCase();
  if (!chain.voters.has(key))
    chain.voters.set(key, {
      votesProven: false,
      registered: false,
      signs: true,
      claimedOnL1: null,
      voted: false,
    });
  return chain.voters.get(key)!;
}

function readVote(delegate: Address, voter: Address): LaterVote {
  const v = voterState(voter);
  if (v.voted)
    return {
      status: "blocked",
      blocker: { code: "ALREADY_VOTED" },
      head: chain.head,
    };
  if (chain.blocker)
    return { status: "blocked", blocker: chain.blocker, head: chain.head };
  const proofCalls: Extract<LaterVote, { status: "ready" }>["proofCalls"] = [];
  if (!v.votesProven)
    proofCalls.push({
      functionName: "proveVotes",
      args: [ASSERTION, delegate, ["0x01"], ["0x02"]],
    });
  if (!v.registered && !v.signs)
    proofCalls.push({
      functionName: "proveL1Address",
      args: [ASSERTION, delegate, ["0x03"]],
    });
  return {
    status: "ready",
    head: chain.head,
    snapshotBlock: BigInt(90),
    assertionHash: ASSERTION,
    l2Block: BigInt(5000),
    votingPower: POWER,
    proofCalls,
    signer: !v.registered && v.signs ? delegate : null,
    votesProven: v.votesProven,
    addressProven: v.registered,
    l1Claim:
      v.claimedOnL1 && isAddressEqual(v.claimedOnL1, delegate)
        ? null
        : { replaces: v.claimedOnL1 },
  };
}

/** Applies a mined transaction to the voter that sent it. */
function mine(hash: Hex, voter: Address = VOTER) {
  const tx = chain.sent.get(hash)!;
  const v = voterState(voter);
  chain.head += BigInt(1);
  if (isAddressEqual(tx.to, deployment.l1DelegateMapping)) {
    const { args } = decodeFunctionData({
      abi: DelegateMappingAbi,
      data: tx.data,
    });
    v.claimedOnL1 = args[0] as Address;
  } else if (isAddressEqual(tx.to, deployment.governor)) {
    v.voted = true;
  } else {
    v.votesProven = true;
    v.registered = true;
  }
  return {
    status: "success" as const,
    blockNumber: chain.head,
    transactionHash: hash,
  };
}

function nextHash(to: Address, data: Hex): Hex {
  const hash = keccak256(toHex(`tx-${chain.nonce++}`));
  chain.sent.set(hash, { to, data });
  return hash;
}

type VoteInput = { delegate: Address; l1Voter: Address };

function proveVotes(voter: Address) {
  Object.assign(voterState(voter), { votesProven: true, registered: true });
}

// ---- Rendering ----

async function contractCalls(kind: string) {
  const id = "l1-vote-step-calls-" + kind;
  const button = await screen.findByTestId(id);
  fireEvent.click(button);
  const calls = (await screen.findByTestId(id + "-content")).textContent!;
  fireEvent.click(button);
  return calls;
}

async function renderAndVote() {
  renderPanel();
  await voteWhenReady();
}

function renderPanel(props: Partial<Parameters<typeof L1VotePanel>[0]> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const element = () => (
    <L1VotePanel
      proposalId={PROPOSAL_ID}
      governorAddress={deployment.governor}
      deployment={deployment}
      blockedReason={null}
      {...props}
    />
  );
  const view = render(element(), { wrapper });
  return { client, ...view, rerenderPanel: () => view.rerender(element()) };
}

function connect(address: Address | undefined) {
  mocks.account = { address, isConnected: !!address };
}

async function voteWhenReady() {
  const button = (await findVoteElement("submit")) as HTMLButtonElement;
  // A signing link waits for the delegate to tick that the voter is theirs.
  const check = queryVoteElement(
    "authorize-confirm"
  ) as HTMLInputElement | null;
  if (check && !check.checked) fireEvent.click(check);
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

const sends = () =>
  mocks.sendTransactionAsync.mock.calls.map(([args]) => ({
    to: args.to as Address,
    data: args.data as Hex,
  }));

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  voteHistory.clear();
  mocks.getTransactionReceipt
    .mockReset()
    .mockRejectedValue(new Error("offline"));
  mocks.wrongNetwork = false;
  mocks.recover.mockImplementation(async () => mocks.account.address);
  window.history.replaceState(null, "", "/");
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  mocks.registrations.mockResolvedValue([]);
  mocks.l2Claimed.mockResolvedValue(
    "0x0000000000000000000000000000000000000000"
  );
  mocks.l2Code.mockResolvedValue("0x");
  mocks.l1Code.mockResolvedValue("0x");
  mocks.l2Multicall.mockRejectedValue(new Error("no multicall"));
  chain.head = BigInt(100);
  chain.blocker = null;
  chain.voters.clear();
  chain.sent.clear();
  connect(VOTER);
  mocks.l2Rpc = "https://arb.example";
  mocks.l2ChainId = deployment.l2ChainId;
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.readCurrentVotes.mockResolvedValue(
    BigInt(2500) * BigInt(10) ** BigInt(18)
  );
  mocks.readLaterVote.mockImplementation(
    async (_deps: unknown, input: VoteInput) =>
      readVote(input.delegate, input.l1Voter)
  );
  mocks.sendTransactionAsync.mockImplementation(async ({ to, data }) =>
    nextHash(to, data)
  );
  mocks.writeContractAsync.mockImplementation(async (args) =>
    nextHash(
      args.address,
      encodeFunctionData({
        abi: L1ArbitrumGovernorAbi,
        functionName: "castVote",
        args: args.args,
      })
    )
  );
  mocks.signTypedDataAsync.mockResolvedValue(`0x${"11".repeat(64)}1b`);
  mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
    mine(hash)
  );
});

afterEach(cleanup);

describe("ready to vote", () => {
  it("says who votes, with what power, and every step of the spec before anything is sent", async () => {
    renderPanel();
    expect(await findVoteText("power")).toBe("1K ARB");
    const route = voteElement("as-route");
    expect(route.getAttribute("data-same")).toBe("true");
    // Each row names its chain with the chain's logo.
    expect(
      [...route.querySelectorAll("img[data-chain-logo]")].map((img) => [
        img.getAttribute("data-chain-logo"),
        img.getAttribute("src"),
      ])
    ).toEqual([
      ["ethereum", "/logos/EthereumLogoRoundLight.svg"],
      ["arbitrum", "/logos/ArbitrumOneLogo.svg"],
    ]);
    // The connected wallet is a pill, as on the registration page, still linked to its address.
    expect(
      [...route.querySelectorAll("[data-connected-wallet]")].map((a) =>
        a.getAttribute("title")
      )
    ).toEqual([VOTER, VOTER]);
    expect(route.textContent).toMatch(
      /^Voting walletEthereumConnected walletVoting power fromArbitrum OneConnected wallet·1K ARBChangeCounted at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses$/i
    );
    const steps = [...voteElement("steps").querySelectorAll("li")].map((li) => [
      li.getAttribute("data-kind"),
      li.getAttribute("data-status"),
      li.textContent,
    ]);
    expect(steps).toEqual([
      [
        "votes",
        "todo",
        expect.stringMatching(
          /Prove the voting power delegated to this address at the snapshot.*1 transaction, together with step 2/
        ),
      ],
      [
        "address",
        "todo",
        expect.stringMatching(
          /Prove that this address votes with its own voting power.*Sign a free message, then sent with step 1/
        ),
      ],
      [
        "claim",
        "todo",
        expect.stringMatching(
          /Pair this address with the same address on Arbitrum One.*one time/
        ),
      ],
      ["vote", "todo", expect.stringMatching(/Cast your vote1 transaction$/)],
    ]);
    expect(voteText("count")).toBe("1 signature and 3 transactions");
    expect(voteText("submit")).toBe("Vote For");
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();

    // Only the button names the choice; the step keeps its wording.
    fireEvent.click(voteElement("support-abstain"));
    expect(voteText("submit")).toBe("Vote Abstain");
    expect(
      voteElement("steps").querySelector('li[data-kind="vote"]')?.textContent
    ).toMatch(/Cast your vote1 transaction$/);
  });

  it("says its signature counts only if recorded on Ethereum first while it names another wallet on Arbitrum One", async () => {
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const step = () =>
      voteElement("steps").querySelector("li[data-kind='address']")!
        .textContent;
    await waitFor(() =>
      expect(step()).toContain(
        "Sign a free message, then sent with step 1. This address names 0x0000...00b2 on Arbitrum One. The signature authorizes this address only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts."
      )
    );
  });

  it("says so when its own pairing on Arbitrum One can't be read, above the steps", async () => {
    mocks.l2Claimed.mockRejectedValue(new Error("RPC unavailable"));
    renderPanel();
    expect(await findVoteText("pairing-error")).toMatch(/RPC unavailable/);
    expect(voteElement("steps")).toBeTruthy();
    expect(voteText("submit")).toBe("Vote For");
  });

  it("shows no contract-call details by default", async () => {
    renderPanel();
    await findVoteElement("steps");
    expect(screen.queryByLabelText(/Contract calls for step/)).toBeNull();
  });

  it("says the voting address is proven, or signed for, to a contract the governor reads", async () => {
    renderPanel();
    await findVoteElement("steps");
    expect(
      screen.getByText("Why several steps?").closest("details")!.textContent
    ).toMatch(
      /are proven to a contract the governor reads: the power with a Merkle proof of Arbitrum state, the address with another such proof or the delegate's signature\./
    );
  });

  it("signs, proves, claims and votes the chosen way at the pinned governor", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    renderPanel();
    const displayedProofs =
      (await contractCalls("votes")) + (await contractCalls("address"));
    const displayedClaim = await contractCalls("claim");
    const displayedVote = await contractCalls("vote");
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    expect(await findVoteText("done")).toMatch(/Your Against vote is recorded/);

    // The claim is built here from the pinned mirror, the locked assertion and this voter.
    const signed = mocks.signTypedDataAsync.mock.calls[0][0];
    const canonical = claimTypedData(
      1,
      deployment.stateMirror,
      ASSERTION,
      VOTER
    );
    expect(signed).toMatchObject({ ...canonical, account: VOTER });

    const [proofs, claim] = sends();
    expect(proofs.to).toBe(deployment.multicall3);
    const { args } = decodeFunctionData({
      abi: multicall3Abi,
      data: proofs.data,
    });
    const calls = args[0].map((c) =>
      decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
    );
    const methods = calls.map((c) => c.functionName);
    expect(methods).toEqual(["proveVotes", "claimL1AddressBySig"]);
    // The signature the wallet gave is the one sent, for this assertion, delegate and voter.
    const signature = await mocks.signTypedDataAsync.mock.results[0]!.value;
    expect(calls[1]!.args).toEqual([ASSERTION, VOTER, VOTER, signature]);
    for (const method of methods)
      expect(displayedProofs).toContain("L2StateMirror." + method);
    const claimCall = decodeFunctionData({
      abi: DelegateMappingAbi,
      data: claim.data,
    });
    expect(displayedClaim).toContain(
      "DelegateMapping." + claimCall.functionName
    );
    expect(claim.to).toBe(deployment.l1DelegateMapping);
    expect(sends()).toHaveLength(2);

    const vote = mocks.writeContractAsync.mock.calls[0][0];
    expect(displayedVote).toContain("L1ArbitrumGovernor." + vote.functionName);
    expect(vote).toMatchObject({
      address: deployment.governor,
      functionName: "castVote",
      args: [BigInt(PROPOSAL_ID), 0],
      account: VOTER,
    });
  });

  it("asks the wallet to switch to Ethereum before it signs or sends", async () => {
    await renderAndVote();
    await findVoteElement("done");
    expect(mocks.ensure).toHaveBeenCalledTimes(1);
    const [switched] = mocks.ensure.mock.invocationCallOrder;
    for (const call of [
      mocks.signTypedDataAsync,
      mocks.sendTransactionAsync,
      mocks.writeContractAsync,
    ])
      expect(switched).toBeLessThan(call.mock.invocationCallOrder[0]!);
  });

  it("sends nothing, and shows no error, when the voter declines the switch to Ethereum", async () => {
    mocks.ensure.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), { code: 4001 })
    );
    await renderAndVote();
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledTimes(1));
    // The run is over: the button offers the vote again.
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.info).not.toHaveBeenCalled();
  });

  it("ignores a stale first read after the preview showed a completed pairing", async () => {
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    renderPanel();
    await waitFor(() => expect(voteText("count")).toBe("1 transaction"));
    mocks.readLaterVote.mockResolvedValueOnce({
      ...readVote(VOTER, VOTER),
      head: chain.head - BigInt(1),
      l1Claim: { replaces: null },
    });
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 5000 });
    expect(sends()).toHaveLength(0);
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
  });

  it("only asks for the vote once everything else is on chain", async () => {
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    renderPanel();
    await waitFor(() => expect(voteText("count")).toBe("1 transaction"));
    await voteWhenReady();
    await findVoteElement("done");
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });

  it("doesn't send a step the last run mined when the next run's first read predates it", async () => {
    // The pairing mines, then the voter rejects the vote prompt.
    proveVotes(VOTER);
    mocks.writeContractAsync.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), { code: 4001 })
    );
    await renderAndVote();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1)
    );
    expect(voterState(VOTER).claimedOnL1).toBe(VOTER);
    // For a second, reads come from a node one block before the pairing's receipt.
    const pairedAt = chain.head;
    let lagUntil = 0;
    mocks.readLaterVote.mockImplementation(
      async (_deps: unknown, input: VoteInput) => {
        const vote = readVote(input.delegate, input.l1Voter);
        return Date.now() < lagUntil && vote.status === "ready"
          ? { ...vote, head: pairedAt - BigInt(1), l1Claim: { replaces: null } }
          : vote;
      }
    );
    const button = (await findVoteElement("submit")) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    lagUntil = Date.now() + 1_000;
    fireEvent.click(button);
    await screen.findByTestId("l1-vote-done", {}, { timeout: 5_000 });
    expect(sends().map((s) => s.to)).toEqual([deployment.l1DelegateMapping]);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(2);
  });

  it("tries a read again when it fails right after a step mined", async () => {
    // The first read after the pairing mines fails: the node doesn't have that block yet.
    proveVotes(VOTER);
    let failed = false;
    mocks.readLaterVote.mockImplementation(
      async (_deps: unknown, input: VoteInput) => {
        if (sends().length > 0 && !failed) {
          failed = true;
          throw new Error("header not found");
        }
        return readVote(input.delegate, input.l1Voter);
      }
    );
    await renderAndVote();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 5_000 });
    expect(failed).toBe(true);
    expect(sends().map((s) => s.to)).toEqual([deployment.l1DelegateMapping]);
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
});

describe("the contract calls behind each step", () => {
  beforeEach(() => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
  });

  const status = (kind: string) =>
    voteElement("steps")
      .querySelector(`li[data-kind="${kind}"]`)
      ?.getAttribute("data-status");

  it("keeps listing the calls a Safe queued after the chain proves part of them", async () => {
    // A contract wallet on Ethereum, with its votes and address to prove in one bundle.
    mocks.l1Code.mockResolvedValue("0x6080604052");
    voterState(VOTER).signs = false;
    // While the bundle waits in the Safe's queue, another account proves the votes.
    mocks.sendTransactionAsync.mockImplementationOnce(async ({ to, data }) => {
      voterState(VOTER).votesProven = true;
      return nextHash(to, data);
    });
    await renderAndVote();
    await findVoteElement("queued");
    await waitFor(() => expect(status("votes")).toBe("before"));
    expect(status("address")).toBe("queued");
    const bundle =
      "These calls are sent as one Multicall3.aggregate3 transaction. If any call fails, none of them apply.";
    expect(await contractCalls("votes")).toBe(
      "L2StateMirror.proveVotes" + bundle
    );
    expect(await contractCalls("address")).toBe(
      "L2StateMirror.proveL1Address" + bundle
    );
  });

  it("marks the calls of a proof already on chain as sent before", async () => {
    proveVotes(VOTER);
    renderPanel();
    await waitFor(() => expect(status("votes")).toBe("before"));
    const before =
      "Already on chain for this proposal's snapshot, sent by you or anyone else. Sending it again would revert (AlreadyProven).";
    expect(await contractCalls("votes")).toBe(
      "L2StateMirror.proveVotes" + before
    );
    expect(await contractCalls("address")).toBe(
      "L2StateMirror.claimL1AddressBySig or L2StateMirror.proveL1Address" +
        before
    );
  });

  it.each([
    [
      "without",
      false,
      "These calls are sent as one Multicall3.aggregate3 transaction. If any call fails, none of them apply.",
    ],
    [
      "with",
      true,
      "These calls are sent as one Multicall3.aggregate3 transaction. If a call fails, none of them apply. The one exception is proveDelegateMappingStorageRoot: if someone else has already sent it for this snapshot, the other calls still apply.",
    ],
  ] as const)(
    "says what still applies when a call fails, in a bundle %s the shared DelegateMapping root",
    async (_, root, note) => {
      voterState(VOTER).signs = false;
      if (root)
        mocks.readLaterVote.mockImplementation(
          async (_deps: unknown, input: VoteInput) => {
            const vote = readVote(input.delegate, input.l1Voter);
            if (vote.status !== "ready") return vote;
            const [votes, address] = vote.proofCalls;
            return {
              ...vote,
              proofCalls: [
                votes,
                {
                  functionName: "proveDelegateMappingStorageRoot",
                  args: [ASSERTION, ["0x04"]],
                },
                address,
              ],
            };
          }
        );
      renderPanel();
      expect(await contractCalls("votes")).toBe(
        "L2StateMirror.proveVotes" + note
      );
      expect(await contractCalls("address")).toBe(
        (root ? "L2StateMirror.proveDelegateMappingStorageRoot" : "") +
          "L2StateMirror.proveL1Address" +
          note
      );
    }
  );
});

describe("with voting disabled", () => {
  it.each([
    [
      "the page couldn't confirm the proposal",
      {
        blockedReason:
          "Could not confirm this proposal's content on Ethereum (rpc down), so voting is disabled.",
      },
      "Could not confirm this proposal's content on Ethereum (rpc down), so voting is disabled.",
    ],
    [
      "no deployment is pinned",
      { deployment: null },
      "L1 voting is not deployed on this network.",
    ],
  ] as const)(
    "%s: tells a visitor with no wallet why, without asking it to connect",
    async (_, props, reason) => {
      connect(undefined);
      renderPanel(props);
      expect(await findVoteText("stopped")).toBe(reason);
      expect(screen.queryByText("Connect wallet")).toBeNull();
      expect(voteText("panel")).not.toMatch(/Connect the Ethereum address/);
    }
  );

  it("asks a visitor with no wallet to connect while the page's content check runs", async () => {
    connect(undefined);
    renderPanel({
      blockedReason: "Checking the proposal's content on Ethereum…",
      blockedPending: true,
    });
    expect(await screen.findByText("Connect wallet")).toBeTruthy();
    expect(voteText("panel")).toMatch(
      /Connect the Ethereum address that votes for your delegate\./
    );
    expect(queryVoteElement("stopped")).toBeNull();
  });

  it("keeps its own stop for a visitor with no wallet while the check runs", async () => {
    connect(undefined);
    renderPanel({
      deployment: null,
      blockedReason: "Checking the proposal's content on Ethereum…",
      blockedPending: true,
    });
    expect(await findVoteText("stopped")).toBe(
      "L1 voting is not deployed on this network."
    );
    expect(screen.queryByText("Connect wallet")).toBeNull();
  });

  it("waits for a verified Arbitrum chain before reading the vote", async () => {
    const check = Promise.withResolvers<number>();
    mocks.l2ChainId = check.promise;
    renderPanel();
    await findVoteElement("loading");
    check.reject(new Error("offline"));
    const error = await findVoteElement("chain-error");
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
    mocks.l2ChainId = deployment.l2ChainId;
    fireEvent.click(within(error).getByRole("button"));
    await findVoteElement("submit");
  });

  it("disables voting when the Arbitrum RPC serves another chain", async () => {
    mocks.l2ChainId = 421614;
    renderPanel();
    expect(await findVoteText("stopped")).toBe(
      "The Arbitrum RPC this site reads from serves chain 421614, not Arbitrum One (chain 42161), so voting is disabled."
    );
    expect(queryVoteElement("blocked")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
  });
});

describe("changing the connected account", () => {
  it("starts over for a new account: its own delegate, no old vote", async () => {
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("done");

    mocks.readLaterVote.mockClear();
    connect(OTHER_ACCOUNT);
    view.rerenderPanel();

    await waitFor(() => expect(mocks.readLaterVote).toHaveBeenCalled());
    for (const [, input] of mocks.readLaterVote.mock.calls) {
      expect(input.l1Voter).toBe(OTHER_ACCOUNT);
      expect(input.delegate).toBe(OTHER_ACCOUNT);
    }
    expect(queryVoteElement("done")).toBeNull();
  });
});

describe("the page's content check", () => {
  const CHECKING = "Checking the proposal's content on Ethereum…";

  it("shows a check still running as loading, and offers no vote", async () => {
    renderPanel({ blockedReason: CHECKING, blockedPending: true });
    const checking = await findVoteElement("checking");
    expect(checking.textContent?.trim()).toBe(CHECKING);
    expect(checking.className).toContain("text-muted-foreground");
    expect(queryVoteElement("stopped")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
  });

  it("keeps its own stop while the check runs", async () => {
    renderPanel({
      governorAddress: addr(0xbad),
      blockedReason: CHECKING,
      blockedPending: true,
    });
    expect(await findVoteText("stopped")).toMatch(/not the L1 voting governor/);
    expect(queryVoteElement("checking")).toBeNull();
  });

  it("stops the vote when the page could not confirm the proposal", async () => {
    const reason =
      "Could not confirm this proposal's content on Ethereum (HTTP request failed. Status: 429), so voting is disabled.";
    renderPanel({ blockedReason: reason });
    expect(await findVoteText("stopped")).toBe(reason);
    expect(queryVoteElement("submit")).toBeNull();
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
  });
});

describe("recovering a pending wallet step", () => {
  it("recovers a wallet hash returned after the remount saw the vote", async () => {
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    const wallet = Promise.withResolvers<Hex>();
    mocks.writeContractAsync.mockReturnValueOnce(wallet.promise);
    const view = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledOnce()
    );
    view.unmount();
    const hash = nextHash(deployment.governor, "0x");
    mocks.getTransactionReceipt.mockResolvedValueOnce(mine(hash));
    renderPanel();
    await findVoteElement("blocked");
    wallet.resolve(hash);
    expect(await findVoteText("done")).toContain(
      "Your Against vote is recorded"
    );
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
  });
});

it("keeps wallet requests disabled while a new RPC is unverified", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const check = Promise.withResolvers<number>();
  mocks.account = { address: VOTER, isConnected: true };
  mocks.l1Code.mockResolvedValue("0x");
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.registrations.mockResolvedValue([]);
  mocks.l2ChainId = check.promise;
  const { result } = renderHook(
    () =>
      useVotePanel({
        proposalId: PROPOSAL_ID,
        governorAddress: deployment.governor,
        deployment,
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  await waitFor(() => expect(result.current.code.isSuccess).toBe(true));
  await act(() => result.current.runner.runVote(vi.fn()));
  check.resolve(421614);
  await waitFor(() => expect(result.current.stopReason).toContain("421614"));
  expect(mocks.readLaterVote).not.toHaveBeenCalled();
  expect(mocks.ensure).not.toHaveBeenCalled();
});
