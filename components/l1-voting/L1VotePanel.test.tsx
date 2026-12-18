// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
const DELEGATE = addr(0xd1);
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
  l2ChainId: 42161,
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
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => ({
    waitForTransactionReceipt: mocks.waitForTransactionReceipt,
    readContract: mocks.readContract,
    getCode: mocks.l1Code,
  }),
  useSendTransaction: () => ({
    sendTransactionAsync: mocks.sendTransactionAsync,
  }),
  useSignTypedData: () => ({ signTypedDataAsync: mocks.signTypedDataAsync }),
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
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

function expectVoteRead(delegate: Address, l1Voter: Address) {
  return waitFor(() =>
    expect(mocks.readLaterVote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ delegate, l1Voter })
    )
  );
}

async function expectLastVoteRead(delegate: Address, l1Voter: Address = VOTER) {
  await waitFor(() =>
    expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ delegate, l1Voter })
    )
  );
}

async function enterDelegate(value: Address) {
  fireEvent.click(await findVoteElement("change"));
  fireEvent.change(voteElement("delegate-input"), { target: { value } });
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
  return { ...view, rerenderPanel: () => view.rerender(element()) };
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
  mocks.signTypedDataAsync.mockResolvedValue(`0x${"11".repeat(65)}`);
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
          /Prove that this address votes with its own votes.*Sign a free message, then sent with step 1/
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
    const methods = args[0].map(
      (c) =>
        decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
          .functionName
    );
    expect(methods).toEqual(["proveVotes", "claimL1AddressBySig"]);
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

describe("which delegate", () => {
  it("votes for the delegate this address claimed on Ethereum", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    voterState(VOTER).signs = false;
    renderPanel();
    await findVoteElement("power");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereumConnected walletVoting power fromArbitrum One0x0000\.\.\.00d1·1K ARBChange pairingCounted at/i
    );
    // The Ethereum voter links to Etherscan, the Arbitrum One delegate to Arbiscan.
    expect(
      [...voteElement("as-route").querySelectorAll("a[target=_blank]")].map(
        (a) => a.getAttribute("href")
      )
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${DELEGATE}`,
    ]);
    // Already linked: no picking or suggestions here, only a way to the registration page.
    expect(queryVoteElement("change")).toBeNull();
    expect(voteElement("change-delegate").getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(queryVoteElement("delegate-input")).toBeNull();
    expect(queryVoteElement("use-own")).toBeNull();
    expect(mocks.registrations).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(DELEGATE));
    expect(queryVoteElement("link-broken")).toBeNull();
    await expectVoteRead(DELEGATE, VOTER);
  });

  it("doesn't guess the delegate when this address's Ethereum claim can't be read", async () => {
    mocks.readContract.mockRejectedValueOnce(new Error("rate limited"));
    renderPanel();
    expect(await findVoteText("claim-error")).toMatch(/rate limited/);
    // Not the voter itself: that would offer to re-pair an address that names a Safe.
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
    expect(queryVoteElement("as")).toBeNull();

    mocks.readContract.mockResolvedValue(DELEGATE);
    fireEvent.click(screen.getByText("Try again"));
    await expectVoteRead(DELEGATE, VOTER);
  });

  it("reads a new RPC's pairing immediately for the same wallets", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    const { rerenderPanel } = renderPanel();
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(DELEGATE));
    expect(mocks.readContract).toHaveBeenCalledTimes(1);
    mocks.l2Rpc = "https://other.example";
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    rerenderPanel();
    expect(await findVoteElement("link-broken")).toBeTruthy();
    expect(mocks.l2Claimed).toHaveBeenCalledTimes(2);
  });

  it("votes for a delegate the voter types", async () => {
    // The delegate's proofs for this address are on chain: the pairing and the vote are left.
    proveVotes(VOTER);
    renderPanel();
    await enterDelegate(DELEGATE);
    await expectLastVoteRead(DELEGATE);
    await voteWhenReady();
    // The Ethereum pairing names the typed delegate, not this address.
    await waitFor(() => expect(sends()).toHaveLength(1));
    const [claim] = sends();
    expect(claim!.to).toBe(deployment.l1DelegateMapping);
    expect(
      decodeFunctionData({ abi: DelegateMappingAbi, data: claim!.data })
    ).toEqual({ functionName: "claim", args: [DELEGATE] });
    await findVoteElement("done");
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync.mock.calls[0][0]).toMatchObject({
      address: deployment.governor,
      functionName: "castVote",
      args: [BigInt(PROPOSAL_ID), 1],
      account: VOTER,
    });
  });

  it("keeps the picked delegate when the Change box closes over a mistyped address", async () => {
    proveVotes(VOTER);
    renderPanel();
    await enterDelegate(DELEGATE);
    fireEvent.click(voteElement("change"));
    await expectLastVoteRead(DELEGATE);
    // Reopened, one character deleted, then closed with the box still holding that.
    fireEvent.click(voteElement("change"));
    fireEvent.change(voteElement("delegate-input"), {
      target: { value: DELEGATE.slice(0, 41) },
    });
    expect(queryVoteElement("delegate-invalid")).not.toBeNull();
    fireEvent.click(voteElement("change"));
    await waitFor(() =>
      expect(voteText("as-route")).toMatch(
        /Voting power fromArbitrum One0x0000\.\.\.00d1/i
      )
    );
    await voteWhenReady();
    // The Ethereum pairing names the picked delegate, not this address.
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(
      decodeFunctionData({ abi: DelegateMappingAbi, data: sends()[0]!.data })
    ).toEqual({ functionName: "claim", args: [DELEGATE] });
  });

  it("flags a link the delegate no longer names on Arbitrum One, and sends the voter to fix it", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    voterState(VOTER).signs = false;
    renderPanel();
    const notice = await findVoteElement("link-broken");
    expect(notice.textContent).toMatch(
      /on Arbitrum One 0x0000\.\.\.00d1 names 0x0000\.\.\.00b2 as its Ethereum address/i
    );
    expect(notice.textContent).toMatch(
      /A new pairing takes about 7 days to count on Ethereum\./
    );
    expect(voteElement("fix-link").getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(voteElement("as").getAttribute("data-linked")).toBe("broken");
    expect(queryVoteElement("change")).toBeNull();
    // The warning's own link is the only way to the pairing page.
    expect(queryVoteElement("change-delegate")).toBeNull();
  });

  it("flags a linked contract delegate that never named this address on Arbitrum One", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Code.mockResolvedValue("0x6080604052");
    voterState(VOTER).signs = false;
    renderPanel();
    expect(await findVoteText("link-broken")).toMatch(
      /hasn't named this address as its Ethereum address/
    );
  });

  it("keeps a linked self-delegate and offers no other delegate", async () => {
    mocks.readContract.mockResolvedValue(VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE, l1Address: VOTER },
    ]);
    renderPanel();
    expect((await findVoteElement("as-route")).getAttribute("data-same")).toBe(
      "true"
    );
    await findVoteElement("submit");
    expect(queryVoteElement("suggested")).toBeNull();
    expect(queryVoteElement("change")).toBeNull();
    expect(voteElement("change-delegate").getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${VOTER}&ethereum=${VOTER}`
    );
  });

  it("offers a delegate the indexer suggests, and reads its votes once picked", async () => {
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE.toLowerCase(), l1Address: VOTER.toLowerCase() },
      { l2Delegate: addr(0xe1), l1Address: OTHER_ACCOUNT },
      { l2Delegate: VOTER, l1Address: VOTER },
    ]);
    renderPanel();
    const offers = await screen.findAllByTestId("l1-vote-use-suggested");
    expect(offers.map((b) => b.getAttribute("data-delegate"))).toEqual([
      DELEGATE,
    ]);
    expect(voteText("suggested")).toMatch(
      new RegExp(
        `^The indexer says ${DELEGATE} named this address as its Ethereum address on Arbitrum One\\.`
      )
    );
    expect(voteText("suggested-note")).toMatch(
      /Anyone on Arbitrum One can name this address/
    );
    // Only a suggestion: nothing is read for it until the voter picks it.
    expect(
      mocks.readLaterVote.mock.calls.every(([, i]) => i.delegate === VOTER)
    ).toBe(true);
    fireEvent.click(offers[0]!);
    await expectLastVoteRead(DELEGATE);
    expect(queryVoteElement("suggested")).toBeNull();

    fireEvent.click(voteElement("change"));
    fireEvent.click(voteElement("use-own"));
    await expectLastVoteRead(VOTER);
  });

  it("lists the suggestions with the most voting power first, three at a time", async () => {
    const named = [0xe1, 0xe2, 0xe3, 0xe4, 0xe5].map(addr);
    const powers = [BigInt(0), POWER * BigInt(3), BigInt(1), POWER, BigInt(0)];
    mocks.registrations.mockResolvedValue(
      named.map((a) => ({ l2Delegate: a, l1Address: VOTER }))
    );
    mocks.l2Multicall.mockImplementation(
      async ({ contracts }: { contracts: { args: [Address] }[] }) =>
        contracts.map(({ args: [a] }) => {
          const i = named.indexOf(a);
          return i === 2
            ? { status: "failure", error: new Error("reverted") }
            : { status: "success", result: powers[i] };
        })
    );
    renderPanel();
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("l1-vote-use-suggested")
          .map((b) => b.getAttribute("data-delegate"))
      ).toEqual([named[1], named[3], named[0]])
    );
    expect(
      screen.getAllByTestId("l1-vote-suggested-power").map((p) => p.textContent)
    ).toEqual([
      "Voting power on Arbitrum One: 3K ARB now",
      "Voting power on Arbitrum One: 1K ARB now",
      "Voting power on Arbitrum One: 0 ARB now",
    ]);
    fireEvent.click(voteElement("suggested-more"));
    expect(
      screen
        .getAllByTestId("l1-vote-use-suggested")
        .map((b) => b.getAttribute("data-delegate"))
    ).toEqual([named[1], named[3], named[0], named[4], named[2]]);
    expect(queryVoteElement("suggested-more")).toBeNull();
  });

  it("still votes when the indexer can't list registrations", async () => {
    mocks.registrations.mockRejectedValue(new Error("indexer down"));
    await renderAndVote();
    expect(await findVoteText("done")).toMatch(/Your For vote is recorded/);
    expect(queryVoteElement("suggested")).toBeNull();
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a one-character typo", "0x52908400098527886E0F7030069857D2E4169EE8"],
    ["one letter's case changed", "0x52908400098527886e0F7030069857D2E4169EE7"],
  ])(
    "says a typed address with %s doesn't match its checksum, and holds the vote",
    async (_, typed) => {
      renderPanel();
      const button = (await findVoteElement("submit")) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(voteElement("change"));
      fireEvent.change(voteElement("delegate-input"), {
        target: { value: typed },
      });
      expect(voteText("delegate-invalid")).toBe(
        "This address doesn't match its checksum. Check it for a typo."
      );
      // The read stays on the connected address, so its own vote must not go out instead.
      expect((voteElement("submit") as HTMLButtonElement).disabled).toBe(true);
      // With the box closed, the vote is for the votes the header names again.
      fireEvent.click(voteElement("change"));
      await waitFor(() =>
        expect((voteElement("submit") as HTMLButtonElement).disabled).toBe(
          false
        )
      );
    }
  );

  it("says a typed address that is too short isn't a full address, and holds the vote", async () => {
    renderPanel();
    const button = (await findVoteElement("submit")) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(voteElement("change"));
    fireEvent.change(voteElement("delegate-input"), {
      target: { value: "0x1234" },
    });
    expect(voteText("delegate-invalid")).toBe(
      "Enter a full address: 0x followed by 40 hex characters."
    );
    expect((voteElement("submit") as HTMLButtonElement).disabled).toBe(true);
  });
});
