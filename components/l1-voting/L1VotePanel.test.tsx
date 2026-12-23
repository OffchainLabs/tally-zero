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
  HttpRequestError,
  isAddressEqual,
  keccak256,
  toHex,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";
import { setAddressFormat } from "@/lib/address-format";
import {
  claimTypedData,
  ENDED_UNLOCKED,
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
const DELEGATE = addr(0xd1);
const ASSERTION = keccak256(toHex("assertion")) as Hex;
const CONTRACT_CODE = "0x6080604052" as Hex;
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

function arbitrumContract(address: Address) {
  mocks.l2Code.mockImplementation(async (a: Address) =>
    isAddressEqual(a, address) ? CONTRACT_CODE : "0x"
  );
}

function ethereumContract(address: Address) {
  mocks.l1Code.mockImplementation(
    async ({ address: a }: { address: Address }) =>
      isAddressEqual(a, address) ? CONTRACT_CODE : "0x"
  );
}

function openSigningLink(voter: Address, delegate: Address) {
  const query = new URLSearchParams({ l1SignFor: voter, l1Delegate: delegate });
  window.history.replaceState(null, "", "/proposal/7?" + query);
}

function signingStepStates() {
  return [...voteElement("signing-steps").querySelectorAll("li")].map((li) =>
    li.getAttribute("data-state")
  );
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

function expectToast(
  kind: "error" | "info" | "success",
  message: string | RegExp
) {
  return waitFor(() =>
    expect(mocks.toast[kind]).toHaveBeenCalledWith(
      typeof message === "string" ? message : expect.stringMatching(message),
      expect.anything()
    )
  );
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

  describe("when a later read of this address's Ethereum claim fails", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The claim is read again every 15 seconds: the next read fails. */
    async function failClaimPoll() {
      const reads = mocks.readContract.mock.calls.length;
      mocks.readContract.mockRejectedValue(new Error("rate limited"));
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(mocks.readContract.mock.calls.length).toBeGreaterThan(reads);
    }

    it("keeps the delegate it read before, its header and its suggestions, and reads again", async () => {
      mocks.registrations.mockResolvedValue([
        { l2Delegate: DELEGATE, l1Address: VOTER },
      ]);
      renderPanel();
      await findVoteElement("use-suggested");
      await failClaimPoll();
      expect(queryVoteElement("claim-error")).toBeNull();
      // The pairing read before still says what this address names: no error above the steps.
      expect(queryVoteElement("pairing-error")).toBeNull();
      expect(voteElement("panel").getAttribute("data-state")).toBe("ready");
      expect(voteText("power")).toBe("1K ARB");
      expect(voteElement("use-suggested").getAttribute("data-delegate")).toBe(
        DELEGATE
      );
      // Nothing to click: the next read that answers is used.
      mocks.readContract.mockResolvedValue(DELEGATE);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await expectLastVoteRead(DELEGATE);
    });

    it("uses a signature given meanwhile, and keeps the recorded vote", async () => {
      const wallet = Promise.withResolvers<Hex>();
      mocks.signTypedDataAsync.mockReturnValueOnce(wallet.promise);
      await renderAndVote();
      await waitFor(() =>
        expect(mocks.signTypedDataAsync).toHaveBeenCalledOnce()
      );
      await failClaimPoll();
      await act(async () => wallet.resolve(`0x${"11".repeat(64)}1b`));
      expect(await findVoteText("done")).toMatch(/Your For vote is recorded/);
      expect(mocks.signTypedDataAsync).toHaveBeenCalledOnce();
      expect(sends()).toHaveLength(2);
      await failClaimPoll();
      expect(voteText("done")).toMatch(/Your For vote is recorded/);
      expect(queryVoteElement("claim-error")).toBeNull();
    });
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

  describe("a delegate picked in the Change box, when the page loads again", () => {
    // DELEGATE is a contract that named this address at the snapshot: its proofs take no signature.
    beforeEach(() => {
      voterState(VOTER).signs = false;
    });
    const input = () => voteElement("delegate-input") as HTMLInputElement;
    const noReadFor = (delegate: Address) =>
      expect(mocks.readLaterVote).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate })
      );

    /** Picks DELEGATE, then leaves the page. */
    async function pickThenLeave(props?: Parameters<typeof renderPanel>[0]) {
      const view = renderPanel(props);
      await enterDelegate(DELEGATE);
      await expectLastVoteRead(DELEGATE);
      view.unmount();
      mocks.readLaterVote.mockClear();
    }

    it.each(["proofs", "claim"])(
      "keeps the delegate, the choice and the pending %s",
      async (step) => {
        if (step === "claim") proveVotes(VOTER);
        mocks.waitForTransactionReceipt.mockImplementationOnce(
          () => new Promise(() => {})
        );
        const first = renderPanel();
        await enterDelegate(DELEGATE);
        fireEvent.click(await findVoteElement("support-against"));
        await voteWhenReady();
        await waitFor(() =>
          expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
        );
        first.unmount();
        renderPanel();
        expect(await findVoteText("pending")).toContain(
          `Waiting for your ${step} on Ethereum.`
        );
        expect(voteText("as-route")).toMatch(
          /Voting power fromArbitrum One0x0000\.\.\.00d1/i
        );
        expect(
          voteElement("support-against").getAttribute("aria-checked")
        ).toBe("true");
      }
    );

    it("keeps this address's own votes, picked over a signing link's delegate", async () => {
      openSigningLink(VOTER, DELEGATE);
      const first = renderPanel();
      fireEvent.click(await findVoteElement("change"));
      fireEvent.click(voteElement("use-own"));
      await expectLastVoteRead(VOTER);
      first.unmount();
      mocks.readLaterVote.mockClear();
      renderPanel();
      await findVoteElement("submit");
      await expectLastVoteRead(VOTER);
      noReadFor(DELEGATE);
    });

    it("keeps a full address or an emptied box, not half-typed text", async () => {
      const first = renderPanel();
      await enterDelegate(DELEGATE);
      fireEvent.change(input(), { target: { value: DELEGATE.slice(0, 41) } });
      first.unmount();
      const second = renderPanel();
      await expectLastVoteRead(DELEGATE);
      fireEvent.click(await findVoteElement("change"));
      expect(input().value).toBe(DELEGATE);
      fireEvent.change(input(), { target: { value: "" } });
      second.unmount();
      mocks.readLaterVote.mockClear();
      renderPanel();
      await findVoteElement("submit");
      await expectLastVoteRead(VOTER);
      noReadFor(DELEGATE);
    });

    it.each([
      [
        "another account",
        () => connect(OTHER_ACCOUNT),
        {},
        [OTHER_ACCOUNT, OTHER_ACCOUNT],
      ],
      ["another proposal", () => {}, { proposalId: "8" }, [VOTER, VOTER]],
      [
        "a signing link opened later",
        () => openSigningLink(VOTER, addr(0xe1)),
        {},
        [addr(0xe1), VOTER],
      ],
    ] as const)(
      "doesn't carry the pick over to %s",
      async (_, change, props, [delegate, voter]) => {
        await pickThenLeave();
        change();
        renderPanel(props);
        await findVoteElement("submit");
        await expectLastVoteRead(delegate, voter);
        noReadFor(DELEGATE);
      }
    );

    it("drops every pick of this account once Ethereum names a delegate, so none comes back when that claim is cleared", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await pickThenLeave({ proposalId: "8" });
        await pickThenLeave();
        expect(sessionStorage.length).toBe(2);
        // Named on Ethereum meanwhile, on the registration page or in another tab.
        mocks.readContract.mockResolvedValue(OTHER_ACCOUNT);
        renderPanel();
        await expectLastVoteRead(OTHER_ACCOUNT);
        expect(sessionStorage.length).toBe(0);
        // The claim is cleared while the panel stays open.
        mocks.readContract.mockResolvedValue(zeroAddress);
        await act(() => vi.advanceTimersByTimeAsync(16_000));
        await expectLastVoteRead(VOTER);
        noReadFor(DELEGATE);
      } finally {
        vi.useRealTimers();
      }
    });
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
    arbitrumContract(DELEGATE);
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

describe("a voter on its own signing link", () => {
  const openOwnLink = () => openSigningLink(VOTER, DELEGATE);

  it("says to send the link while its delegate still has to sign", async () => {
    openOwnLink();
    renderPanel();
    await findVoteElement("needs-delegate");
    expect(voteText("sign-link-other")).toBe(
      "This is the link for 0x0000...00D1 to sign for this address. Send it to them; once they have, this panel shows your remaining steps."
    );
  });

  it("doesn't say to send the link when its delegate is a contract on Ethereum, which can't sign", async () => {
    ethereumContract(DELEGATE);
    openOwnLink();
    renderPanel();
    expect((await findVoteElement("blocked")).textContent).toBe(
      "0x0000...00D1 can't sign for this address0x0000...00D1 is a contract deployed only on Ethereum, so it can't sign or pair on Arbitrum One. To vote, choose another voting power source.Choose a voting power source"
    );
    expect(queryVoteElement("sign-link-other")).toBeNull();
  });

  it("tells a visitor with no wallet that the link's voter connects to vote once the delegate has signed", async () => {
    connect(undefined);
    openOwnLink();
    renderPanel();
    expect(await findVoteText("panel")).toContain(
      `Connect the Arbitrum One delegate ${DELEGATE} to review the request to authorize ${VOTER} to vote. Once the delegate has signed, connect 0x0000...00A1 to vote.`
    );
  });

  it("stops saying so once the delegate has signed, and after the vote", async () => {
    proveVotes(VOTER);
    openOwnLink();
    renderPanel();
    await findVoteElement("submit");
    expect(queryVoteElement("sign-link-other")).toBeNull();
    await voteWhenReady();
    await findVoteElement("done");
    expect(queryVoteElement("sign-link-other")).toBeNull();
    expect(queryVoteElement("from-link")).toBeNull();
  });

  it.each<[string, () => void]>([
    ["once the delegate has signed", () => proveVotes(VOTER)],
    [
      "when the delegate named this address in time, so nothing is signed",
      () => {
        voterState(VOTER).signs = false;
      },
    ],
    [
      "before the first vote",
      () => {
        chain.blocker = { code: "NOT_LOCKED" };
      },
    ],
    [
      "when the delegate is a contract on Ethereum, which can't sign",
      () => ethereumContract(DELEGATE),
    ],
  ])(
    "names the link's delegate in full and offers this address's own votes %s",
    async (_, setup) => {
      setup();
      openOwnLink();
      renderPanel();
      const notice = await findVoteElement("from-link");
      expect(notice.textContent).toBe(
        `This link chose ${DELEGATE} as your voting power source. Check the address before you vote.Use this address's own votes instead`
      );
      expect(queryVoteElement("sign-link-other")).toBeNull();
      fireEvent.click(within(notice).getByRole("button"));
      await expectLastVoteRead(VOTER);
      expect(queryVoteElement("from-link")).toBeNull();
    }
  );

  it("doesn't ask to check the link's delegate above a vote it just recorded, before the next read answers", async () => {
    proveVotes(VOTER);
    openOwnLink();
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      const receipt = mine(hash);
      if (voterState(VOTER).voted)
        mocks.readLaterVote.mockReturnValue(new Promise(() => {}));
      return receipt;
    });
    renderPanel();
    await findVoteElement("from-link");
    await voteWhenReady();
    await findVoteElement("done");
    expect(queryVoteElement("from-link")).toBeNull();
  });

  it.each<[string, () => void, string]>([
    ["while it still says to send the link", () => {}, "needs-delegate"],
    [
      "once this address has voted",
      () => {
        voterState(VOTER).voted = true;
      },
      "blocked",
    ],
    [
      "once voting has closed",
      () => {
        chain.blocker = { code: "CLOSED", state: "Defeated" };
      },
      "blocked",
    ],
  ])("doesn't ask to check the link's delegate %s", async (_, setup, shown) => {
    setup();
    openOwnLink();
    renderPanel();
    await findVoteElement(shown);
    await act(async () => {});
    expect(queryVoteElement("from-link")).toBeNull();
  });
});

describe("a delegate on a voter's signing link", () => {
  beforeEach(() => openSigningLink(OTHER_ACCOUNT, VOTER));

  it("asks the delegate, as you, to name the voter for future proposals", async () => {
    renderPanel();
    const authorizeAs = await findVoteElement("authorize-as");
    await findVoteElement("submit");
    expect(authorizeAs.textContent).toContain(
      "To skip this on future proposals, name 0x0000...00b2 as your Ethereum address on Arbitrum One. That takes about 7 days to count on Ethereum. Pair on Arbitrum One"
    );
  });

  it("doesn't ask it to pair when it already names the voter on Arbitrum One", async () => {
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const authorizeAs = await findVoteElement("authorize-as");
    await waitFor(() =>
      expect(authorizeAs.textContent).not.toMatch(
        /To skip this on future proposals/
      )
    );
    expect(authorizeAs.textContent).not.toMatch(/Pair on Arbitrum One/);
    expect(queryVoteElement("sign-overrides")).toBeNull();
  });

  it("doesn't put a failed Ethereum read of the voter's claim on Arbitrum One", async () => {
    mocks.readContract.mockImplementation(
      async ({ args }: { args: [Address] }) => {
        if (isAddressEqual(args[0], OTHER_ACCOUNT))
          throw new Error("Ethereum RPC unavailable");
        return zeroAddress;
      }
    );
    renderPanel();
    expect(await findVoteText("pairing-error")).toBe(
      "Couldn't read this pairing from the chains: Ethereum RPC unavailableTry again"
    );
    expect(queryVoteElement("submit")).toBeNull();
  });

  it("keeps its steps when its own Ethereum claim, which signing doesn't use, can't be read", async () => {
    mocks.readContract.mockImplementation(
      async ({ args }: { args: [Address] }) => {
        if (isAddressEqual(args[0], VOTER)) throw new Error("rate limited");
        return zeroAddress;
      }
    );
    renderPanel();
    await findVoteElement("submit");
    expect(queryVoteElement("claim-error")).toBeNull();
    expect(voteText("authorize-as")).toContain(
      "vote with your voting power (1K ARB) on this proposal"
    );
    expect(voteElement("panel").getAttribute("data-state")).toBe("ready");
  });

  describe("when a later read of the pairing fails", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The pairing is read again every 15 seconds: the next read fails. */
    async function failPairingPoll() {
      const reads = mocks.l2Claimed.mock.calls.length;
      mocks.l2Claimed.mockRejectedValue(new Error("RPC unavailable"));
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(mocks.l2Claimed.mock.calls.length).toBeGreaterThan(reads);
    }
    const ticked = () =>
      (voteElement("authorize-confirm") as HTMLInputElement).checked;

    it("keeps the running steps and the pending transaction's link", async () => {
      mocks.waitForTransactionReceipt.mockImplementationOnce(
        () => new Promise(() => {})
      );
      renderPanel();
      await voteWhenReady();
      await waitFor(() =>
        expect(voteText("steps")).toContain(
          "Confirming on Ethereum…View transaction"
        )
      );
      await failPairingPoll();
      expect(queryVoteElement("pairing-error")).toBeNull();
      expect(voteText("steps")).toContain(
        "Confirming on Ethereum…View transaction"
      );
    });

    it("keeps the tick, and sends the proofs with a signature given meanwhile", async () => {
      mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
        mine(hash, OTHER_ACCOUNT)
      );
      const signature = Promise.withResolvers<Hex>();
      mocks.signTypedDataAsync.mockReturnValueOnce(signature.promise);
      renderPanel();
      await voteWhenReady();
      await waitFor(() =>
        expect(mocks.signTypedDataAsync).toHaveBeenCalledOnce()
      );
      await failPairingPoll();
      expect(ticked()).toBe(true);
      // The read answers again, with the pairing the delegate ticked for.
      mocks.l2Claimed.mockResolvedValue(zeroAddress);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(ticked()).toBe(true);
      await act(async () => signature.resolve(`0x${"11".repeat(64)}1b`));
      await findVoteElement("authorized");
      expect(sends()).toHaveLength(1);
      expect(mocks.signTypedDataAsync).toHaveBeenCalledOnce();
      expect(mocks.toast.error).not.toHaveBeenCalled();
    });
  });

  it("says the voter can't get its votes once its address for this proposal is another wallet", async () => {
    chain.blocker = { code: "OTHER_L1_ADDRESS", registered: DELEGATE };
    renderPanel();
    expect(await findVoteText("blocked")).toBe(
      "Another Ethereum address votes with this voting powerFor this proposal, your voting power already goes to 0x0000...00D1, so 0x0000...00b2 can't vote with it."
    );
    expect(queryVoteElement("signing-steps")).toBeNull();
    expect(queryVoteElement("authorize-check")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
    expect(voteElement("authorize-cancel")).toBeTruthy();
  });

  it("says the link's voter has already voted, naming it", async () => {
    voterState(OTHER_ACCOUNT).voted = true;
    renderPanel();
    expect(await findVoteText("blocked")).toBe(
      "Already voted0x0000...00b2 has already voted on this proposal."
    );
    expect(queryVoteElement("submit")).toBeNull();
  });

  it.each([
    [zeroAddress, VOTER],
    [OTHER_ACCOUNT, zeroAddress],
  ])(
    "ignores a zero address in the signing link (%s, %s)",
    async (voter, delegate) => {
      openSigningLink(voter, delegate);
      renderPanel();
      await findVoteElement("submit");
      expect(queryVoteElement("authorize-as")).toBeNull();
      expect(queryVoteElement("sign-link-other")).toBeNull();
      await expectLastVoteRead(VOTER);
    }
  );

  it.each(["unreadable", "contract"])(
    "stops before signing if the delegate's Ethereum code becomes %s",
    async (result) => {
      renderPanel();
      await findVoteElement("submit");
      if (result === "contract") mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
      else mocks.l1Code.mockRejectedValue(new Error("offline"));
      await voteWhenReady();
      await expectToast(
        "error",
        /current pairing changed or could not be checked/
      );
      expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
      expect(sends()).toHaveLength(0);
    }
  );

  it("abandons a signing run when another tab restores a cached Arbitrum RPC", async () => {
    const original = mocks.l2Rpc;
    const { rerenderPanel } = renderPanel();
    await findVoteElement("submit");
    mocks.l2Rpc = "https://other.example";
    rerenderPanel();
    await findVoteElement("submit");
    const read = Promise.withResolvers<LaterVote>();
    mocks.readLaterVote.mockClear().mockReturnValueOnce(read.promise);
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.readLaterVote.mock.calls[0]?.[0].l2.uid).toBe(mocks.l2Rpc)
    );
    mocks.l2Rpc = original;
    rerenderPanel();
    await act(async () => read.resolve(readVote(VOTER, OTHER_ACCOUNT)));
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(0);
    await findVoteElement("submit");
  });
});

describe("a contract (a Safe) on Arbitrum One whose vote read has no answer", () => {
  beforeEach(() => {
    arbitrumContract(VOTER);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
  });

  it("names no voting wallet when Arbitrum One can't be read", async () => {
    chain.blocker = {
      code: "L2_UNREADABLE",
      l2Block: BigInt(5000),
      detail: "missing trie node",
    };
    renderPanel();
    await findVoteElement("blocked");
    const notice = await findVoteElement("arbitrum-contract");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereumNot known yetVoting power fromArbitrum OneConnected wallet/
    );
    expect(notice.textContent).not.toMatch(/Connect 0x/);
  });

  it("names no voting wallet while the read is pending", async () => {
    mocks.readLaterVote.mockReturnValue(new Promise(() => {}));
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    expect(voteText("as-route")).toMatch(/^Voting walletEthereumNot known yet/);
    expect(notice.textContent).not.toMatch(/Connect 0x/);
    expect(voteElement("loading")).toBeTruthy();
  });
});

describe("before the first vote", () => {
  it.each([
    [
      { code: "NOT_STARTED", snapshotBlock: BigInt(200) },
      "0x0000...00D1 is a contract, so it can't sign. On Arbitrum One it has to name this address as its Ethereum address. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14.Pair on Arbitrum One",
    ],
    [
      { code: "NOT_LOCKED" },
      "0x0000...00D1 is a contract, so it can't sign. On Arbitrum One it has to name this address as its Ethereum address. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14.",
    ],
  ] as [LaterVoteBlocker, string][])(
    "%o: asks a contract delegate to pair only while that can count for this proposal",
    async (blocker, text) => {
      chain.blocker = blocker;
      arbitrumContract(DELEGATE);
      renderPanel();
      await enterDelegate(DELEGATE);
      await waitFor(() => expect(voteText("readiness")).toBe(text));
      expect(voteElement("readiness").getAttribute("data-tone")).toBe("warn");
    }
  );

  it.each([
    [
      { code: "NOT_STARTED", snapshotBlock: BigInt(200) },
      "When voting opens, 0x0000...00D1 can sign a free message authorizing this address for all proposals that share this snapshot. Pairing the two addresses on Arbitrum One within 3 days of this proposal's creation leaves time for confirmation before the first vote.",
    ],
    [
      { code: "NOT_LOCKED" },
      "When voting opens, 0x0000...00D1 can sign a free message authorizing this address for all proposals that share this snapshot. The first vote locks the snapshot. A new pairing may not be confirmed in time.",
    ],
  ] as [LaterVoteBlocker, string][])(
    "%o: says when pairing can spare an EOA delegate the signature",
    async (blocker, text) => {
      chain.blocker = blocker;
      renderPanel();
      await enterDelegate(DELEGATE);
      await waitFor(() => expect(voteText("readiness")).toBe(text));
    }
  );

  it("says voting opens after the first vote, which can come once the snapshot block has passed", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    renderPanel();
    expect(await findVoteText("blocked")).toMatch(
      /^Voting hasn't startedVoting on this site opens after the first vote, which can be cast after Ethereum block 200 \(about .+\)\./
    );
  });

  it("says voting ended with no first vote, so no votes count", async () => {
    chain.blocker = { code: "CLOSED", state: ENDED_UNLOCKED };
    renderPanel();
    expect(await findVoteText("blocked")).toBe(
      "Voting has closedVoting ended without a first vote, so the snapshot was never locked and no votes count."
    );
    expect(queryVoteElement("submit")).toBeNull();
  });

  it("asks a Safe on Arbitrum One that names no Ethereum wallet to name one", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    arbitrumContract(VOTER);
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereumNone yetVoting power fromArbitrum OneConnected wallet/
    );
    expect(notice.textContent).toMatch(
      /Name an Ethereum wallet to voteThis contract wallet exists only on Arbitrum One, so it votes through an Ethereum wallet it names there\. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14\.Pair on Arbitrum One$/
    );
    expect(voteElement("arbitrum-contract-pair").getAttribute("href")).toBe(
      "/delegates/l1-registration"
    );
  });
});

describe("with full addresses", () => {
  // Unmount first, so the reset re-renders nothing.
  afterEach(() => {
    cleanup();
    setAddressFormat("short");
  });

  it("prints a blocker's addresses in full", async () => {
    chain.blocker = { code: "OTHER_L1_ADDRESS", registered: OTHER_ACCOUNT };
    renderPanel();
    await findVoteElement("blocked");
    fireEvent.click(screen.getByTestId("address-format-full"));
    expect(voteText("blocked")).toBe(
      `Another Ethereum address votes with this voting powerFor this proposal, ${VOTER} votes from ${OTHER_ACCOUNT}. Connect that wallet to vote.`
    );
  });

  it("prints the readiness line's addresses in full", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    arbitrumContract(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    await enterDelegate(DELEGATE);
    fireEvent.click(screen.getByTestId("address-format-full"));
    await waitFor(() =>
      expect(voteText("readiness")).toContain(
        `${DELEGATE} is a contract, so it can't sign. On Arbitrum One it has to name this address as its Ethereum address (it names ${OTHER_ACCOUNT} now).`
      )
    );
  });

  it("prints the signing link's addresses in full", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    renderPanel();
    const notice = await findVoteElement("needs-delegate");
    fireEvent.click(screen.getByTestId("address-format-full"));
    expect(notice.querySelector("p")!.textContent).toBe(
      `${DELEGATE} has to sign for this address first`
    );
    expect(voteElement("signing-steps").textContent).toContain(
      `Send ${DELEGATE} this proposal's signing link.`
    );
    expect(notice.textContent).toContain(
      `To skip this on future proposals, ${DELEGATE} names ${VOTER} on Arbitrum One.`
    );
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    fireEvent.click(voteElement("copy-sign-link"));
    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        `Link copied. Send it to ${DELEGATE}.`
      )
    );
  });

  it("prints the steps' addresses in full", async () => {
    proveVotes(VOTER);
    renderPanel();
    await enterDelegate(DELEGATE);
    fireEvent.click(screen.getByTestId("address-format-full"));
    const step = (kind: string) =>
      voteElement("steps").querySelector(`li[data-kind='${kind}']`)!
        .textContent;
    // The voter's Ethereum claim says nothing about who runs the address it names.
    await waitFor(() =>
      expect(step("claim")).toContain(
        `Pair this address on Ethereum with the Arbitrum One address ${DELEGATE}`
      )
    );
    expect(step("claim")).not.toMatch(/your/i);
    expect(step("votes")).toContain(
      `Prove the voting power delegated to ${DELEGATE} at the snapshot`
    );
    expect(step("address")).toContain(
      `Prove that this address can vote with ${DELEGATE}'s voting power`
    );
  });

  it("names a signing link's voter in full above the steps", async () => {
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    await findVoteElement("authorize-as");
    fireEvent.click(screen.getByTestId("address-format-full"));
    expect(
      await screen.findByText(
        `What ${OTHER_ACCOUNT} needs from you for this proposal:`
      )
    ).toBeTruthy();
  });
});

function needsClaim(
  claimed: Address | null = null,
  claimedNow = claimed
): LaterVoteBlocker {
  return {
    code: "NEEDS_L2_CLAIM",
    claimed,
    claimedNow,
    votingPower: POWER,
    l2Block: BigInt(5000),
  };
}

describe("when voting can't go ahead", () => {
  it.each([
    [{ code: "NOT_LOCKED" }, /Waiting for the first vote/, /cast by script/],
    [
      { code: "ALREADY_VOTED" },
      /You've voted/,
      /This address has already voted on this proposal\./,
    ],
    [{ code: "CLOSED", state: "Defeated" }, /Voting has closed/, /defeated/],
    [
      { code: "NO_VOTING_POWER", l2Block: BigInt(5000) },
      /No voting power/,
      /block 5,000/,
    ],
    [
      { code: "OTHER_L1_ADDRESS", registered: OTHER_ACCOUNT },
      /Another Ethereum address votes with this voting power/,
      /0x0000\.\.\.00b2/,
    ],
  ] as [LaterVoteBlocker, RegExp, RegExp][])(
    "%o: says so, with no vote button",
    async (blocker, title, body) => {
      chain.blocker = blocker;
      renderPanel();
      const shown = await findVoteElement("blocked");
      expect(shown.getAttribute("data-code")).toBe(blocker.code);
      expect(shown.textContent).toMatch(title);
      expect(shown.textContent).toMatch(body);
      expect(queryVoteElement("submit")).toBeNull();
      expect(queryVoteElement("power")).toBeNull();
    }
  );

  it.each([
    ["Canceled", "This proposal was canceled."],
    ["Defeated", "This proposal was defeated."],
    ["Succeeded", "This proposal passed."],
    ["Queued", "This proposal passed and is queued for execution."],
    ["Expired", "This proposal expired before it was executed."],
    ["Executed", "This proposal passed and was executed."],
  ])("%s: says what happened to the proposal", async (state, body) => {
    chain.blocker = { code: "CLOSED", state };
    renderPanel();
    const shown = await findVoteElement("blocked");
    expect(shown.textContent).toContain(body);
  });

  it("sends a voter whose delegate hasn't named it on Arbitrum One to registration", async () => {
    chain.blocker = needsClaim();
    arbitrumContract(DELEGATE);
    renderPanel();
    await enterDelegate(DELEGATE);
    const link = (await screen.findByText(
      "Finish pairing"
    )) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(voteText("blocked")).toMatch(
      /by this proposal's snapshot counts for it\. A pairing takes about 7 days to count on Ethereum, so one made now applies to later proposals\./
    );
    // The delegate's power stands, but no pairing made now lets any wallet use it here.
    expect(voteText("power")).toBe("1K ARB");
    expect(voteText("power-at")).toMatch(
      /^Voting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. No Ethereum wallet can vote with it on this proposal\.$/
    );
  });

  it("names the wallet a contract delegate named at the snapshot as the only one that can use its power", async () => {
    chain.blocker = needsClaim(OTHER_ACCOUNT);
    arbitrumContract(DELEGATE);
    renderPanel();
    await enterDelegate(DELEGATE);
    await screen.findByText("Finish pairing");
    expect(voteText("power")).toBe("1K ARB");
    expect(voteText("power-at")).toMatch(
      /^Voting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. Only 0x0000\.\.\.00b2 can vote with it on this proposal\.$/
    );
  });

  it("stops polling once a ready vote has archive proofs to build", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPanel();
      await findVoteElement("submit");
      const afterFirst = mocks.readLaterVote.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.readLaterVote.mock.calls.length).toBe(afterFirst);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ code: "NOT_LOCKED" }, true],
    [{ code: "ALREADY_VOTED" }, false],
    [{ code: "OTHER_L1_ADDRESS", registered: OTHER_ACCOUNT }, false],
    [{ code: "NO_VOTING_POWER", l2Block: BigInt(5000) }, false],
    [needsClaim(), false],
    [{ code: "L2_UNREADABLE", l2Block: BigInt(5000), detail: "timeout" }, true],
    [{ code: "CLOSED", state: "Defeated" }, true],
  ] as [LaterVoteBlocker, boolean][])(
    "%o: polls again only if the chain can still change it (%s)",
    async (blocker, polls) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        chain.blocker = blocker;
        renderPanel();
        await findVoteElement("blocked");
        const afterFirst = mocks.readLaterVote.mock.calls.length;
        await act(() => vi.advanceTimersByTimeAsync(60_000));
        const more = mocks.readLaterVote.mock.calls.length - afterFirst;
        if (polls) expect(more).toBeGreaterThanOrEqual(3);
        else expect(more).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("stops a run the chain blocks partway, and sends nothing more", async () => {
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      const receipt = mine(hash);
      chain.blocker = { code: "CLOSED", state: "Defeated" };
      return receipt;
    });
    await renderAndVote();
    await expectToast("error", "This proposal was defeated.");
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("disables voting on a page whose governor isn't the pinned one", async () => {
    renderPanel({ governorAddress: addr(0xbad) });
    expect(await findVoteText("stopped")).toMatch(/not the L1 voting governor/);
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
  });
});

describe("an EOA delegate voting from another Ethereum address", () => {
  it("tells the voter the delegate has to sign, and sends nothing", async () => {
    // Paired on Ethereum with DELEGATE, an EOA that never named VOTER on Arbitrum One.
    mocks.readContract.mockResolvedValue(DELEGATE);
    window.history.replaceState(null, "", "/proposal/7?govId=keep");
    renderPanel();
    const notice = await findVoteElement("needs-delegate");
    expect(notice.textContent).toMatch(
      /0x0000\.\.\.00d1 has to sign for this address/i
    );
    // Whatever the delegate names today, another wallet's authorization can be recorded first.
    expect(notice.textContent).toContain(
      "0x0000...00D1 hasn't named this address on Arbitrum One. It can authorize this address by signing a free message. Only the first authorization recorded on Ethereum for a snapshot counts. The signature covers every proposal that uses this Arbitrum One snapshot."
    );
    expect(queryVoteElement("submit")).toBeNull();
    expect(voteText("power")).toBe("1K ARB");
    expect(voteText("as-route")).toMatch(
      /Voting power fromArbitrum One0x0000\.\.\.00d1·1K ARB/i
    );
    // The flow, in order, with the voter's step first.
    const steps = [...voteElement("signing-steps").querySelectorAll("li")];
    expect(steps.map((li) => li.getAttribute("data-state"))).toEqual([
      "now",
      "later",
      "later",
    ]);
    expect(steps[0]!.textContent).toMatch(
      /Send 0x0000\.\.\.00d1 this proposal's signing link/i
    );
    expect(steps[1]!.textContent).toMatch(/opens the link, signs and submits/);
    expect(steps[2]!.textContent).toMatch(/pair \(once\) and vote/);
    // The voter keeps its delegate only through the link: a plain visit reads its own votes.
    expect(steps[2]!.textContent).toMatch(
      /^3Once 0x0000\.\.\.00d1 is done, come back through the same link with this address to pair \(once\) and vote\./i
    );
    // Pairing instead is the way out, and it says how long that takes.
    expect(voteElement("signing-steps").parentElement!.textContent).toMatch(
      /That takes about 7 days to count on Ethereum\./
    );
    // Linked on Ethereum to an EOA that names nobody on Arbitrum One: supported, not broken. Only
    // this address's claim links them, so the notice says the EOA's signature is still needed.
    const signingNotice = await findVoteText("link-signing");
    expect(signingNotice).toMatch(
      /^0x0000\.\.\.00d1 may need to sign for each new snapshotThis address names 0x0000\.\.\.00d1 on Ethereum, but 0x0000\.\.\.00d1 hasn't named it on Arbitrum One\./i
    );
    expect(signingNotice).toMatch(
      /One signature covers all proposals.*takes about 7 days to count on Ethereum\./
    );
    expect(queryVoteElement("link-broken")).toBeNull();
    // The delegate signs first, from a link the voter sends it.
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    fireEvent.click(voteElement("copy-sign-link"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const link = new URL(writeText.mock.calls[0]![0] as string);
    expect(link.searchParams.get("l1SignFor")).toBe(VOTER);
    expect(link.searchParams.get("l1Delegate")).toBe(DELEGATE);
    expect(link.searchParams.get("govId")).toBe("keep");
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
  });

  it("says a delegate that is a contract on Ethereum can't sign, and offers no signing link", async () => {
    // No code on Arbitrum One, so the vote read takes DELEGATE for a signer, but no key either.
    mocks.readContract.mockResolvedValue(DELEGATE);
    ethereumContract(DELEGATE);
    renderPanel();
    const blocked = await findVoteElement("blocked");
    expect(blocked.textContent).toMatch(
      /0x0000\.\.\.00d1 is a contract deployed only on Ethereum, so it can't sign or pair on Arbitrum One\. To vote, choose another voting power source\./i
    );
    expect(queryVoteElement("needs-delegate")).toBeNull();
    expect(queryVoteElement("copy-sign-link")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
  });

  it("shows the signing link to copy by hand when the clipboard refuses", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    renderPanel();
    const notice = await findVoteElement("needs-delegate");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    fireEvent.click(voteElement("copy-sign-link"));
    const field = await waitFor(() => {
      const input = notice.querySelector("input");
      expect(input).not.toBeNull();
      return input!;
    });
    const link = new URL(field.value);
    expect(link.searchParams.get("l1SignFor")).toBe(VOTER);
    expect(link.searchParams.get("l1Delegate")).toBe(DELEGATE);
    expect(field.readOnly).toBe(true);
    // Focused and selected, ready to copy.
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([
      0,
      field.value.length,
    ]);
    expect(notice.textContent).toContain(
      "Couldn't access the clipboard. Copy this signing link manually and send it to 0x0000...00D1."
    );
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("keeps reading while it waits for the delegate, and moves on once it has signed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.readContract.mockResolvedValue(DELEGATE);
      renderPanel();
      await findVoteElement("needs-delegate");
      // The delegate signs and proves for this address elsewhere.
      proveVotes(VOTER);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() =>
        expect(queryVoteElement("needs-delegate")).toBeNull()
      );
      const rows = [...voteElement("steps").querySelectorAll("li")].map((li) =>
        li.getAttribute("data-status")
      );
      expect(rows).toEqual(["before", "before", "todo", "todo"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a delegate that named this address after the snapshot signs for this proposal, without asking it to pair", async () => {
    // V names D on Ethereum; D names V on Arbitrum One now, but didn't at the snapshot.
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    renderPanel();
    const notice = await findVoteElement("needs-delegate");
    // No promise about the next proposal: a pairing counts only for snapshots after its wait.
    await waitFor(() =>
      expect(
        [...notice.querySelectorAll("p")].map((p) => p.textContent)
      ).toContain(
        "0x0000...00D1 named this address on Arbitrum One too late for this proposal's snapshot, so it can authorize this address by signing a free message. Only the first authorization recorded on Ethereum for a snapshot counts. The signature covers every proposal that uses this Arbitrum One snapshot."
      )
    );
    expect(notice.textContent).not.toMatch(/hasn't named this address/);
    expect(notice.textContent).not.toMatch(/To skip this on future proposals/);
    expect(screen.queryByText("Pair on Arbitrum One")).toBeNull();
    // Still the signing link for this proposal.
    expect(voteElement("copy-sign-link")).toBeTruthy();
  });

  it("says so when the delegate's pairing can't be read, instead of saying it hasn't named this address", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockRejectedValue(new Error("RPC unavailable"));
    renderPanel();
    expect(await findVoteText("pairing-error")).toMatch(/RPC unavailable/);
    expect(queryVoteElement("needs-delegate")).toBeNull();
    expect(voteText("panel")).not.toMatch(/hasn't named this address/);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    fireEvent.click(screen.getByText("Try again"));
    const notice = await findVoteElement("needs-delegate");
    expect(notice.textContent).toMatch(/too late for this proposal's snapshot/);
  });

  it("explains how a signature authorizes an address for a shared snapshot", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteText("link-broken");
    expect(notice).toMatch(
      /^0x0000\.\.\.00d1 doesn't name this address on Arbitrum OneOn Ethereum this address names 0x0000\.\.\.00d1, but on Arbitrum One 0x0000\.\.\.00d1 names 0x\S+ as its Ethereum address\./i
    );
    expect(notice).toMatch(
      /0x0000\.\.\.00d1 can sign to authorize this address for a new snapshot\. The signature counts only if it is recorded on Ethereum first, and covers all proposals sharing that snapshot\./i
    );
    expect(notice).not.toMatch(/paired with|broken/i);
  });

  it("says the delegate's signature counts only if recorded on Ethereum first while it names another wallet", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteElement("needs-delegate");
    await waitFor(() =>
      expect(
        [...notice.querySelectorAll("p")].map((p) => p.textContent)
      ).toContain(
        "0x0000...00D1 names 0x0000...00b2 on Arbitrum One. Its signature can authorize this address instead only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts. The signature covers every proposal that uses this Arbitrum One snapshot."
      )
    );
    expect(notice.textContent).not.toMatch(/hasn't named this address/);
  });

  it("lets the delegate sign and prove for another address, then stops before pairing and voting", async () => {
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
      mine(hash, OTHER_ACCOUNT)
    );
    // VOTER is the EOA delegate here, opening the link OTHER_ACCOUNT sent it.
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();

    const authorizeAs = await findVoteElement("authorize-as");
    await waitFor(() =>
      expect(authorizeAs.textContent).toMatch(
        /Let 0x00000000000000000000000000000000000000b2 vote with your voting power \(1K ARB\) on this proposal/
      )
    );
    const signingSteps = [
      ...voteElement("signing-steps").querySelectorAll("li"),
    ];
    expect(signingSteps.map((li) => li.getAttribute("data-state"))).toEqual([
      "done",
      "now",
      "later",
    ]);
    // The page can't know who made the link, so it says what the link asks, with the full address.
    expect(signingSteps[0]!.textContent).toBe(
      `This link asks you to let ${OTHER_ACCOUNT} vote.`
    );
    expect(authorizeAs.textContent).not.toMatch(/sent you/);
    expect(signingSteps[1]!.textContent).toMatch(
      /Only the first authorization recorded on Ethereum for a snapshot counts\. If your signature is the first, only 0x00000000000000000000000000000000000000b2 can vote with this voting power on this proposal, and on any other proposal that reads the same Arbitrum One snapshot\. That can't be undone\./
    );
    expect(signingSteps[2]!.textContent).toMatch(
      /^30x0000\.\.\.00b2 opens this proposal from this link, pairs/i
    );
    await expectLastVoteRead(VOTER, OTHER_ACCOUNT);
    const submit = await findVoteElement("submit");
    await waitFor(() =>
      expect(submit.textContent).toBe("Sign and submit for 0x0000...00b2")
    );
    expect(
      [...voteElement("steps").querySelectorAll("li")].map((li) =>
        li.getAttribute("data-kind")
      )
    ).toEqual(["votes", "address"]);
    expect(voteText("count")).toBe("1 signature and 1 transaction");
    expect(queryVoteElement("support-for")).toBeNull();
    // With no header on this screen, this line is the only power figure.
    const power = voteElement("power");
    expect(power.textContent).toBe("1K ARB");
    expect(power.parentElement!.textContent).toBe("Your voting power: 1K ARB");
    expect(voteText("power-at")).toMatch(
      /^Counted at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses$/
    );

    // Signing waits for the delegate to tick that the voter, printed in full, is theirs.
    expect(voteText("authorize-check")).toBe(
      `Only sign if ${OTHER_ACCOUNT} is your own Ethereum wallet, or you confirmed it with its owner yourself. Being sent this link doesn't show who controls it.It's my Ethereum wallet, or I confirmed it with its owner`
    );
    const button = submit as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    fireEvent.click(voteElement("authorize-confirm"));
    await waitFor(() => expect(button.disabled).toBe(false));

    await voteWhenReady();
    expect(await findVoteText("authorized")).toMatch(
      /Done\. 0x0000\.\.\.00b2 can now vote with your voting power \(1K ARB\) on this proposal\./
    );
    expect(queryVoteElement("authorize-check")).toBeNull();
    // Leaving this screen undoes nothing that was signed, so the button doesn't say "Cancel".
    expect(voteText("authorize-cancel")).toBe("Close");
    // Opened without the link, the voter's panel doesn't know this delegate.
    expect(voteText("authorized")).toMatch(
      /Tell 0x0000\.\.\.00b2 to open this proposal from this same signing link: its panel then shows step 3, pairing \(once\) and voting, ready to go\./
    );
    // Step 3 is the voter's: it is due, not done.
    expect(signingStepStates()).toEqual(["done", "done", "now"]);
    expect(queryVoteElement("power")).toBeNull();
    // Signed by the connected delegate, naming the other address.
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
    const [signArgs] = mocks.signTypedDataAsync.mock.calls[0]!;
    expect(signArgs.account).toBe(VOTER);
    expect(signArgs.message.l1Address).toBe(OTHER_ACCOUNT);
    // One proofs transaction naming it too; no pairing on Ethereum, no vote.
    expect(sends()).toHaveLength(1);
    const { args } = decodeFunctionData({
      abi: multicall3Abi,
      data: sends()[0]!.data,
    });
    const bySig = args[0]
      .map((c) =>
        decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
      )
      .find((c) => c.functionName === "claimL1AddressBySig")!;
    const signature = await mocks.signTypedDataAsync.mock.results[0]!.value;
    expect(bySig.args).toEqual([ASSERTION, VOTER, OTHER_ACCOUNT, signature]);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("shows the delegate's part as done after a reload, from the chain", async () => {
    proveVotes(OTHER_ACCOUNT);
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    expect(await findVoteText("authorized")).toMatch(
      /Done\. 0x0000\.\.\.00b2 can now vote with your voting power \(1K ARB\) on this proposal\./
    );
    expect(signingStepStates()).toEqual(["done", "done", "now"]);
    expect(queryVoteElement("submit")).toBeNull();
    // The done message names the power; the power line above it is gone.
    expect(queryVoteElement("power")).toBeNull();
  });

  it("shows no steps once the link's voter has voted, which doesn't say with whose voting power", async () => {
    voterState(OTHER_ACCOUNT).voted = true;
    // It names another Ethereum address now, which would warn before signing.
    mocks.l2Claimed.mockResolvedValue(addr(0xe1));
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    expect(await findVoteText("blocked")).toMatch(/^Already voted/);
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(VOTER));
    await act(async () => {});
    expect(queryVoteElement("signing-steps")).toBeNull();
    expect(voteText("link-voted")).toBe(
      "There is nothing left to sign on this link. Close it to see if you can still vote with your own voting power."
    );
    expect(voteText("authorize-cancel")).toBe("Close");
    expect(queryVoteElement("sign-overrides")).toBeNull();
    expect(queryVoteElement("authorize-check")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
  });

  it.each<[string, () => void, RegExp]>([
    [
      "the voter has voted",
      () => {
        voterState(OTHER_ACCOUNT).voted = true;
      },
      /^Already voted/,
    ],
    [
      "voting has closed",
      () => {
        chain.blocker = { code: "CLOSED", state: "Defeated" };
      },
      /^Voting has closed/,
    ],
  ])(
    'says that %s in the tab that signed, in place of "Done"',
    async (_, later, text) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
          mine(hash, OTHER_ACCOUNT)
        );
        openSigningLink(OTHER_ACCOUNT, VOTER);
        renderPanel();
        await voteWhenReady();
        await findVoteElement("authorized");
        later();
        // The next read, 15 seconds on.
        await act(() => vi.advanceTimersByTimeAsync(16_000));
        expect(await findVoteText("blocked")).toMatch(text);
        expect(queryVoteElement("authorized")).toBeNull();
        expect(queryVoteElement("signing-steps")).toBeNull();
        expect(queryVoteElement("authorize-check")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps "Done" in the tab that signed while a later read can\'t reach Arbitrum One', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
        mine(hash, OTHER_ACCOUNT)
      );
      openSigningLink(OTHER_ACCOUNT, VOTER);
      renderPanel();
      await voteWhenReady();
      await findVoteElement("authorized");
      const reads = mocks.readLaterVote.mock.calls.length;
      chain.blocker = {
        code: "L2_UNREADABLE",
        l2Block: BigInt(5000),
        detail: "timeout",
      };
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(mocks.readLaterVote.mock.calls.length).toBeGreaterThan(reads);
      expect(voteElement("authorized")).toBeTruthy();
      expect(queryVoteElement("authorize-check")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, LaterVoteBlocker, RegExp, boolean]>([
    [
      "no steps and no tick box once voting has closed",
      { code: "CLOSED", state: "Defeated" },
      /^Voting has closed/,
      false,
    ],
    [
      "no steps and no tick box while nobody has cast the first vote",
      { code: "NOT_LOCKED" },
      /^Waiting for the first vote/,
      false,
    ],
    [
      "its steps while Arbitrum One can't be read, which can pass",
      { code: "L2_UNREADABLE", l2Block: BigInt(5000), detail: "timeout" },
      /^Couldn't read Arbitrum One/,
      true,
    ],
  ])("shows %s", async (_, blocker, text, steps) => {
    chain.blocker = blocker;
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    expect(await findVoteText("blocked")).toMatch(text);
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(VOTER));
    await act(async () => {});
    expect(!!queryVoteElement("signing-steps")).toBe(steps);
    expect(!!queryVoteElement("authorize-check")).toBe(steps);
    expect(queryVoteElement("submit")).toBeNull();
  });

  describe("when the delegate names another Ethereum address on Arbitrum One now", () => {
    const NAMED = addr(0xe1);
    const openLink = () => openSigningLink(OTHER_ACCOUNT, VOTER);
    // The pairing read has answered once the step list shows the button.
    const settled = async () => {
      await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(VOTER));
      await findVoteElement("authorize-as");
      await act(async () => {});
    };

    it("warns that signing lets the link's address vote, not the one it names", async () => {
      mocks.l2Claimed.mockResolvedValue(NAMED);
      openLink();
      renderPanel();
      const warning = await findVoteElement("sign-overrides");
      expect(warning.textContent).toBe(
        "On Arbitrum One you name 0x0000...00e1 as your Ethereum address now. Your signature lets 0x00000000000000000000000000000000000000b2 vote instead of 0x0000...00e1 on this proposal, and on any other proposal that reads the same Arbitrum One snapshot, only if it is recorded on Ethereum first."
      );
      expect(
        [...warning.querySelectorAll("a")].map((a) => a.getAttribute("title"))
      ).toEqual([NAMED, OTHER_ACCOUNT, NAMED]);
      // With step 2, where the cost of signing is stated.
      expect(warning.closest("li")?.getAttribute("data-state")).toBe("now");
    });

    it("drops the warning once the delegate has signed and submitted", async () => {
      mocks.l2Claimed.mockResolvedValue(NAMED);
      mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
        mine(hash, OTHER_ACCOUNT)
      );
      openLink();
      renderPanel();
      await findVoteElement("sign-overrides");
      await voteWhenReady();
      await findVoteElement("authorized");
      await settled();
      expect(queryVoteElement("sign-overrides")).toBeNull();
    });

    it("shows no warning once the delegate's part is on chain", async () => {
      mocks.l2Claimed.mockResolvedValue(NAMED);
      proveVotes(OTHER_ACCOUNT);
      openLink();
      renderPanel();
      await findVoteElement("authorized");
      await settled();
      expect(queryVoteElement("sign-overrides")).toBeNull();
    });
  });

  it("signs for its own Arbitrum One votes even when paired on Ethereum with another delegate", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    await findVoteElement("authorize-as");
    await expectVoteRead(VOTER, OTHER_ACCOUNT);
    expect(
      mocks.readLaterVote.mock.calls.every(([, i]) => i.delegate === VOTER)
    ).toBe(true);
  });

  it("keeps the link's delegate for a voter that opens its own link before pairing on Ethereum", async () => {
    // The delegate has signed and proven for VOTER; VOTER names nobody on Ethereum yet.
    proveVotes(VOTER);
    openSigningLink(VOTER, DELEGATE);
    renderPanel();
    // The connected wallet votes, with the link's delegate's voting power.
    const route = within(await findVoteElement("as")).getByTestId(
      "l1-vote-as-route"
    );
    expect(route.textContent).toMatch(
      /^Voting walletEthereumConnected walletVoting power fromArbitrum One0x0000\.\.\.00d1(·.+ ARB( now)?)?Change/i
    );
    expect(
      [...route.querySelectorAll("a[target=_blank]")].map((a) =>
        a.getAttribute("href")
      )
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${DELEGATE}`,
    ]);
    await waitFor(() =>
      expect(
        [...voteElement("steps").querySelectorAll("li")].map((li) =>
          li.getAttribute("data-status")
        )
      ).toEqual(["before", "before", "todo", "todo"])
    );
    expect(mocks.readLaterVote).toHaveBeenCalled();
    expect(
      mocks.readLaterVote.mock.calls.every(
        ([, i]) => i.delegate === DELEGATE && i.l1Voter === VOTER
      )
    ).toBe(true);

    // The chain decides: the voter can still pick its own votes.
    fireEvent.click(voteElement("change"));
    fireEvent.click(voteElement("use-own"));
    await expectLastVoteRead(VOTER);
  });

  it("says whose signing link it is, and who connects for what, when another wallet opens it", async () => {
    openSigningLink(OTHER_ACCOUNT, DELEGATE);
    renderPanel();
    expect(await findVoteText("sign-link-other")).toBe(
      "This link lets 0x0000...00b2 vote with the voting power of 0x0000...00D1 on this proposal. Connect 0x0000...00D1 to sign. Once it has signed, connect 0x0000...00b2 to vote."
    );
    expect(queryVoteElement("authorize-as")).toBeNull();
    // Its own vote is unaffected.
    expect(await findVoteElement("submit")).toBeTruthy();
  });

  it("cancels signing for another address and votes as itself", async () => {
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    fireEvent.click(await findVoteElement("authorize-cancel"));
    expect(queryVoteElement("authorize-as")).toBeNull();
    await expectLastVoteRead(VOTER);
  });
});

describe("before the snapshot locks", () => {
  it.each([
    [
      "an EOA voting from itself",
      "0x",
      null,
      "ok",
      /signs a free message and sends up to 3 Ethereum transactions/,
    ],
    [
      "a contract that names this address",
      CONTRACT_CODE,
      VOTER,
      "ok",
      /^On Arbitrum One, 0x0000\.\.\.00d1 names this address as its Ethereum address now\. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14\.$/i,
    ],
    [
      "a contract that hasn't named it",
      CONTRACT_CODE,
      null,
      "warn",
      /is a contract, so it can't sign\. On Arbitrum One it has to name this address as its Ethereum address\. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14\.$/,
    ],
    [
      "a contract that names another address",
      CONTRACT_CODE,
      OTHER_ACCOUNT,
      "warn",
      /it names 0x0000\.\.\.00b2 now/,
    ],
  ] as [string, Hex, Address | null, string, RegExp][])(
    "%s: says what voting will need",
    async (_, code, names, tone, text) => {
      chain.blocker = { code: "NOT_LOCKED" };
      mocks.l2Code.mockImplementation(async (a: Address) =>
        code !== "0x" && isAddressEqual(a, DELEGATE) ? code : "0x"
      );
      mocks.l2Claimed.mockResolvedValue(names ?? zeroAddress);
      renderPanel();
      if (code !== "0x") {
        fireEvent.click(await findVoteElement("change"));
        fireEvent.change(voteElement("delegate-input"), {
          target: { value: DELEGATE },
        });
      }
      const readiness = await findVoteElement("readiness");
      expect(readiness.getAttribute("data-tone")).toBe(tone);
      expect(readiness.textContent).toMatch(text);
      // Past the snapshot block, a pairing made now can't count for this proposal.
      expect(screen.queryByText("Pair on Arbitrum One")).toBeNull();
    }
  );

  it("says a delegate with no code on Arbitrum One that is a contract on Ethereum can't sign", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    mocks.readContract.mockResolvedValue(DELEGATE);
    ethereumContract(DELEGATE);
    renderPanel();
    const readiness = await findVoteElement("readiness");
    expect(readiness.getAttribute("data-tone")).toBe("warn");
    expect(readiness.textContent).toMatch(
      /^0x0000\.\.\.00d1 is a contract deployed only on Ethereum, so it can't sign or pair on Arbitrum One\. To vote, choose another voting power source\./i
    );
    expect(readiness.textContent).not.toMatch(/free message/);
  });

  it("says so when the delegate's pairing can't be read, and reads it again from Try again", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    mocks.readContract.mockResolvedValue(DELEGATE);
    arbitrumContract(DELEGATE);
    mocks.l2Claimed.mockRejectedValue(new Error("RPC unavailable"));
    renderPanel();
    expect(await findVoteText("pairing-error")).toMatch(/RPC unavailable/);
    expect(voteText("blocked")).toMatch(/^Voting hasn't started/);
    expect(queryVoteElement("readiness")).toBeNull();
    mocks.l2Claimed.mockResolvedValue(zeroAddress);
    fireEvent.click(screen.getByText("Try again"));
    expect((await findVoteElement("readiness")).textContent).toMatch(
      /is a contract, so it can't sign/
    );
    expect(queryVoteElement("pairing-error")).toBeNull();
  });

  it("says so when this address's Ethereum code can't be read, and reads it again from Try again", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    mocks.l1Code.mockRejectedValue(new Error("code RPC failed"));
    renderPanel();
    expect(await findVoteText("code-error")).toMatch(/code RPC failed/);
    expect(voteText("blocked")).toMatch(/^Voting hasn't started/);
    expect(queryVoteElement("readiness")).toBeNull();
    mocks.l1Code.mockResolvedValue("0x");
    fireEvent.click(screen.getByText("Try again"));
    expect(await findVoteText("readiness")).toMatch(
      /^Ready\. When voting opens, this address signs a free message and sends up to 3 Ethereum transactions, so keep some ETH on Ethereum\./
    );
    expect(queryVoteElement("code-error")).toBeNull();
  });

  it.each([
    [
      "an EOA voting as itself",
      null,
      "This address names 0x0000...00b2 on Arbitrum One. Its signature can authorize this address instead only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts, for every proposal sharing that snapshot.",
    ],
    [
      "an EOA delegate of this address",
      DELEGATE,
      "0x0000...00D1 names 0x0000...00b2 on Arbitrum One. Its signature can authorize this address instead only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts, for every proposal sharing that snapshot.",
    ],
  ] as const)(
    "%s that names another wallet on Arbitrum One: says a signature counts only if it is recorded on Ethereum first",
    async (_, delegate, text) => {
      chain.blocker = { code: "NOT_LOCKED" };
      if (delegate) mocks.readContract.mockResolvedValue(delegate);
      mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
      renderPanel();
      const readiness = await findVoteElement("readiness");
      expect(readiness.getAttribute("data-tone")).toBe("warn");
      expect(readiness.textContent).toBe(text);
    }
  );

  it.each(["NOT_LOCKED", "NOT_STARTED"] as const)(
    "%s: previews the delegate's power now, and says it can change",
    async (code) => {
      chain.blocker =
        code === "NOT_STARTED"
          ? { code, snapshotBlock: BigInt(200) }
          : { code };
      renderPanel();
      const preview = await findVoteElement("power-now");
      expect(preview.textContent).toBe("2.5K ARB now");
      expect(voteText("as-route")).toMatch(
        /Voting power fromArbitrum OneConnected wallet·2.5K ARB now/i
      );
      expect(voteText("power-now-note")).toMatch(
        /This number can change before you vote\. This proposal counts voting power at an Arbitrum One block from about 7 days before its snapshot\. The first vote fixes that block, and this panel then shows the power that counts\./
      );
      expect(mocks.readCurrentVotes).toHaveBeenCalledWith(
        expect.objectContaining({ deployment }),
        VOTER
      );
      expect(queryVoteElement("power")).toBeNull();
    }
  );
});

describe("an address that is a contract (a Safe) on Arbitrum One", () => {
  beforeEach(() => {
    arbitrumContract(VOTER);
  });

  it("doesn't offer its own votes: the wallet it names votes for it", async () => {
    chain.blocker = needsClaim(OTHER_ACCOUNT);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    // The same rows as any voter: the wallet it names votes, with the Safe's votes and power.
    await findVoteElement("power");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereum0x0000\.\.\.00b2Voting power fromArbitrum OneConnected wallet·1K ARBChange pairingCounted at Arbitrum One block 5,000/i
    );
    expect(notice.textContent).toMatch(
      /Connect 0x0000\.\.\.00b2 to voteThis contract wallet exists only on Arbitrum One, so its votes are cast from the Ethereum wallet it names there\.$/i
    );
    expect(voteText("arbitrum-contract-pair")).toBe("Change pairing");
    expect(voteElement("arbitrum-contract-pair").getAttribute("href")).toBe(
      "/delegates/l1-registration"
    );
    // No own-votes header with its Change, and no blocker saying the same thing again.
    expect(queryVoteElement("as")).toBeNull();
    expect(queryVoteElement("change")).toBeNull();
    expect(queryVoteElement("blocked")).toBeNull();
  });

  it.each<[string, LaterVoteBlocker]>([
    [
      "before voting starts",
      { code: "NOT_STARTED", snapshotBlock: BigInt(200) },
    ],
    ["while nobody has cast the first vote", { code: "NOT_LOCKED" }],
  ])(
    "says %s that the wallet it names counts only if Ethereum confirms the pairing before the first vote",
    async (_, blocker) => {
      chain.blocker = blocker;
      mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
      renderPanel();
      const notice = await findVoteElement("arbitrum-contract");
      await waitFor(() =>
        expect(notice.textContent).toMatch(
          /Connect 0x0000\.\.\.00b2 when voting opensThis contract wallet exists only on Arbitrum One, so its votes are cast from the Ethereum wallet it names there\. The pairing counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after it was made and up to 14\.$/i
        )
      );
      expect(queryVoteElement("submit")).toBeNull();
    }
  );

  it("points a contract that names nobody at pairing on Arbitrum One", async () => {
    chain.blocker = needsClaim();
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet/
    );
    expect(notice.textContent).toMatch(
      /No Ethereum wallet was paired in time for this proposal's snapshotThis contract wallet exists only on Arbitrum One, so it votes through an Ethereum wallet it names there\. A pairing takes about 7 days to count on Ethereum, so one made now applies to later proposals\.Pair on Arbitrum One$/
    );
    expect(voteText("arbitrum-contract-pair")).toBe("Pair on Arbitrum One");
  });

  it("names no voting wallet for a locked proposal when the Safe paired only after its snapshot", async () => {
    chain.blocker = needsClaim(null, OTHER_ACCOUNT);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    await findVoteElement("power");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet·1K ARBChange pairingVoting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. No Ethereum wallet can vote with it on this proposal\.$/i
    );
    expect(notice.textContent).toMatch(
      /No Ethereum wallet was paired in time for this proposal's snapshotThis contract wallet exists only on Arbitrum One, so it votes through an Ethereum wallet it names there\.It names 0x0000\.\.\.00b2 now\. That pairing came too late for this proposal's snapshot, so it applies to later proposals, not this one\.$/
    );
    expect(notice.textContent).not.toMatch(/Connect 0x.* to vote/);
    expect(queryVoteElement("blocked")).toBeNull();
  });

  it("names the wallet paired at a locked proposal's snapshot, and the one paired since", async () => {
    chain.blocker = needsClaim(DELEGATE, OTHER_ACCOUNT);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    await findVoteElement("power");
    const route = voteElement("as-route");
    expect(route.textContent).toMatch(
      /^Voting walletEthereum0x0000\.\.\.00d1Voting power fromArbitrum OneConnected wallet·1K ARBChange pairingCounted at Arbitrum One block 5,000/i
    );
    expect(route.querySelector("a[target=_blank]")!.getAttribute("href")).toBe(
      `https://etherscan.io/address/${DELEGATE}`
    );
    expect(notice.textContent).toMatch(
      /Connect 0x0000\.\.\.00d1 to voteThis contract wallet exists only on Arbitrum One, so its votes are cast from the Ethereum wallet it names there\.It names 0x0000\.\.\.00b2 now\. That pairing came too late for this proposal's snapshot, so it applies to later proposals, not this one\.$/i
    );
  });

  it("names the wallet that proved its pairing for a locked proposal, not the one named since", async () => {
    // The wallet paired at the snapshot has proven it: the read is OTHER_L1_ADDRESS from then on.
    chain.blocker = { code: "OTHER_L1_ADDRESS", registered: DELEGATE };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await findVoteElement("arbitrum-contract");
    await findVoteElement("blocked");
    expect(voteText("as-route")).toMatch(
      /^Voting walletEthereum0x0000\.\.\.00d1Voting power fromArbitrum One/i
    );
    expect(notice.textContent).toMatch(/Connect 0x0000\.\.\.00d1 to vote/i);
    expect(notice.textContent).not.toMatch(/Connect 0x0000\.\.\.00b2/i);
    expect(voteText("arbitrum-contract-since")).toMatch(
      /^It names 0x0000\.\.\.00b2 now\./
    );
    expect(voteText("blocked")).toMatch(/votes from 0x0000\.\.\.00D1/);
  });

  // With no contract at its address on Ethereum, whatever it names and whoever it picked.
  it.each<[string, () => void, RegExp, string]>([
    [
      "named its own address at the snapshot",
      () => {
        voterState(VOTER).signs = false;
        mocks.l2Claimed.mockResolvedValue(VOTER);
      },
      /^Voting walletEthereumThis address, not deployed on EthereumVoting power fromArbitrum OneConnected wallet·1K ARBChange pairingCounted at Arbitrum One block 5,000/,
      "This contract exists only on Arbitrum OneFor this proposal's snapshot it named its own address as its Ethereum address, and there is no contract at this address on Ethereum. To vote, deploy the contract on Ethereum at the same address before voting ends, and connect it there. An Ethereum wallet named on Arbitrum One now takes about 7 days to count on Ethereum, so it applies to later proposals, not this one.",
    ],
    [
      "named its own address at the snapshot and names another wallet now",
      () => {
        voterState(VOTER).signs = false;
        mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
      },
      /^Voting walletEthereumThis address, not deployed on EthereumVoting power fromArbitrum OneConnected wallet·1K ARBChange pairingCounted at/,
      "To vote, deploy the contract on Ethereum at the same address before voting ends, and connect it there.It names 0x0000...00b2 now. That pairing came too late for this proposal's snapshot, so it applies to later proposals, not this one.",
    ],
    [
      "names its own address before the first vote",
      () => {
        chain.blocker = { code: "NOT_LOCKED" };
        mocks.l2Claimed.mockResolvedValue(VOTER);
      },
      /^Voting walletEthereumThis address, not deployed on EthereumVoting power fromArbitrum OneConnected wallet·2\.5K ARB nowChange pairing/,
      "This contract exists only on Arbitrum OneOn Arbitrum One it names its own address as its Ethereum address, and there is no contract at this address on Ethereum. To vote, deploy the contract on Ethereum at the same address, or name an Ethereum wallet on Arbitrum One. A pairing counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after it was made and up to 14.",
    ],
    [
      "opened its own signing link for an EOA delegate",
      () => {
        openSigningLink(VOTER, DELEGATE);
        mocks.readLaterVote.mockImplementation(
          async (_deps: unknown, input: VoteInput): Promise<LaterVote> =>
            isAddressEqual(input.delegate, DELEGATE)
              ? readVote(DELEGATE, VOTER)
              : { status: "blocked", blocker: needsClaim(), head: chain.head }
        );
      },
      /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet·1K ARB/,
      "No Ethereum wallet was paired in time for this proposal's snapshot",
    ],
  ])(
    "%s: gets no vote steps, no Change box and no signing link",
    async (_, setup, route, text) => {
      setup();
      renderPanel();
      await waitFor(() =>
        expect(voteText("arbitrum-contract")).toContain(text)
      );
      await waitFor(() => expect(voteText("as-route")).toMatch(route));
      await expectLastVoteRead(VOTER);
      for (const id of [
        "as",
        "change",
        "steps",
        "submit",
        "needs-delegate",
        "copy-sign-link",
        "sign-link-other",
        "readiness",
      ])
        expect(queryVoteElement(id)).toBeNull();
      expect(voteText("panel")).not.toMatch(/Connect 0x0000\.\.\.00a1/i);
    }
  );

  it.each([
    ["is pending", () => new Promise<Hex>(() => {})],
    ["has failed", () => Promise.reject<Hex>(new Error("rate limited"))],
  ] as const)(
    "offers no signing link from its own link while the read of its Ethereum code %s",
    async (state, code) => {
      voterState(VOTER).signs = false;
      openSigningLink(VOTER, DELEGATE);
      mocks.l1Code.mockImplementation(({ address }: { address: Address }) =>
        isAddressEqual(address, VOTER) ? code() : Promise.resolve("0x")
      );
      renderPanel();
      await expectLastVoteRead(VOTER);
      if (state === "has failed") await findVoteElement("code-error");
      else await findVoteElement("code-loading");
      for (const id of [
        "as",
        "change",
        "steps",
        "submit",
        "needs-delegate",
        "copy-sign-link",
      ])
        expect(queryVoteElement(id)).toBeNull();
    }
  );

  it("shows no steps until the Ethereum code read settles, then those for the delegate it names there", async () => {
    voterState(VOTER).signs = false;
    mocks.readContract.mockResolvedValue(DELEGATE);
    let settle!: (code: Hex) => void;
    mocks.l1Code.mockReturnValue(new Promise<Hex>((r) => (settle = r)));
    renderPanel();
    await expectLastVoteRead(VOTER);
    await waitFor(() =>
      expect(voteElement("panel").getAttribute("data-state")).toBe("ready")
    );
    expect(queryVoteElement("steps")).toBeNull();
    expect(queryVoteElement("submit")).toBeNull();
    expect(voteText("code-loading")).toMatch(
      /Checking whether this address is a contract on Ethereum…$/
    );

    await act(async () => settle(CONTRACT_CODE));
    await expectLastVoteRead(DELEGATE);
    expect(await findVoteElement("steps")).toBeTruthy();
    expect(queryVoteElement("code-loading")).toBeNull();
  });

  it("gives a contract on both chains the usual header, Change and the indexer's suggestions", async () => {
    chain.blocker = needsClaim();
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE, l1Address: VOTER },
    ]);
    renderPanel();
    const offers = await screen.findAllByTestId("l1-vote-use-suggested");
    expect(offers.map((b) => b.getAttribute("data-delegate"))).toEqual([
      DELEGATE,
    ]);
    expect(voteElement("as")).toBeTruthy();
    expect(voteElement("change")).toBeTruthy();
    expect(queryVoteElement("arbitrum-contract")).toBeNull();
    const panel = voteText("panel");
    expect(panel).not.toMatch(/exists only on Arbitrum One/);
    expect(panel).not.toMatch(/owners/);

    fireEvent.click(offers[0]!);
    await expectLastVoteRead(DELEGATE);
  });

  it("says nothing about where the contract exists until the Ethereum code read settles", async () => {
    chain.blocker = needsClaim();
    let settle: (code: Hex) => void = () => {};
    mocks.l1Code.mockReturnValue(new Promise<Hex>((r) => (settle = r)));
    renderPanel();
    await waitFor(() =>
      expect(voteElement("panel").getAttribute("data-state")).toBe("blocked")
    );
    await waitFor(() => expect(queryVoteElement("pairing-loading")).toBeNull());
    expect(queryVoteElement("arbitrum-contract")).toBeNull();
    expect(queryVoteElement("as")).toBeNull();
    // Nor that it should name itself: on Ethereum it may have no code.
    expect(queryVoteElement("blocked")).toBeNull();
    expect(voteText("panel")).not.toMatch(
      /exists only on Arbitrum One|has to name this address/
    );

    await act(async () => settle("0x"));
    expect(await findVoteText("arbitrum-contract")).toMatch(
      /exists only on Arbitrum One/
    );
  });

  it("says so when the Ethereum code read fails, and tries again, without asking it to name itself", async () => {
    chain.blocker = needsClaim();
    mocks.l1Code.mockRejectedValueOnce(new Error("rate limited"));
    renderPanel();
    expect(await findVoteText("code-error")).toMatch(
      /Couldn't read whether this address is a contract on Ethereum: rate limited/
    );
    expect(queryVoteElement("blocked")).toBeNull();
    expect(screen.queryByText("Finish pairing")).toBeNull();
    expect(voteText("panel")).not.toMatch(/has to name this address/);

    fireEvent.click(screen.getByText("Try again"));
    await findVoteElement("arbitrum-contract");
    expect(queryVoteElement("code-error")).toBeNull();
  });

  it.each([
    ["is pending", false, () => new Promise<Hex>(() => {})],
    ["has failed", true, () => Promise.reject<Hex>(new Error("rate limited"))],
  ] as const)(
    "before the snapshot, gives no advice on pairing this address while the Ethereum code read %s",
    async (_, failed, code) => {
      chain.blocker = { code: "NOT_LOCKED" };
      mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
      mocks.l1Code.mockImplementation(code);
      renderPanel();
      await waitFor(() =>
        expect(voteElement("panel").getAttribute("data-state")).toBe("blocked")
      );
      await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalled());
      await act(async () => {});
      if (failed) await findVoteElement("code-error");
      expect(queryVoteElement("readiness")).toBeNull();
      expect(voteText("panel")).not.toMatch(/has to name this address/);
    }
  );

  describe("while its pairing on Arbitrum One isn't read", () => {
    const pairThis = `/delegates/l1-registration?arbitrum=${VOTER}&ethereum=${VOTER}`;
    const pairLinks = () =>
      [...document.querySelectorAll("a")].filter(
        (a) => a.getAttribute("href") === pairThis
      );
    beforeEach(() => {
      chain.blocker = needsClaim();
    });

    it("waits for the read instead of asking it to name itself", async () => {
      let answer!: (named: Address) => void;
      mocks.l2Claimed.mockReturnValue(
        new Promise<Address>((r) => (answer = r))
      );
      renderPanel();
      expect(await findVoteText("pairing-loading")).toMatch(
        /Checking this pairing on the chains/
      );
      expect(queryVoteElement("blocked")).toBeNull();
      expect(pairLinks()).toEqual([]);
      await act(async () => answer(zeroAddress));
      await findVoteElement("arbitrum-contract");
      expect(queryVoteElement("pairing-loading")).toBeNull();
      expect(queryVoteElement("blocked")).toBeNull();
    });

    it("never links an Arbitrum One-only contract to a pair with itself on both sides", async () => {
      // The pairing read is newer than the vote read: it names this address, the snapshot didn't.
      mocks.l2Claimed.mockResolvedValue(VOTER);
      renderPanel();
      expect(await findVoteText("arbitrum-contract-since")).toBe(
        "It names its own address now. That pairing came too late for this proposal's snapshot. It applies to later proposals once this contract is deployed on Ethereum at the same address."
      );
      expect(voteText("as-route")).toMatch(
        /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet/
      );
      expect(queryVoteElement("blocked")).toBeNull();
      expect(queryVoteElement("submit")).toBeNull();
      expect(voteElement("arbitrum-contract-pair").getAttribute("href")).toBe(
        "/delegates/l1-registration"
      );
      expect(pairLinks()).toEqual([]);
    });

    it("keeps the pair with itself for a contract on both chains", async () => {
      // A Safe at the same address on Ethereum can pair with itself.
      mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
      mocks.l2Claimed.mockResolvedValue(VOTER);
      renderPanel();
      await findVoteElement("blocked");
      await waitFor(() =>
        expect(screen.getByText("Finish pairing").getAttribute("href")).toBe(
          pairThis
        )
      );
    });

    it("says so when the read fails, and reads again from Try again", async () => {
      mocks.l2Claimed.mockRejectedValueOnce(new Error("rate limited"));
      renderPanel();
      const error = await findVoteElement("pairing-error");
      expect(error.textContent).toBe(
        "Couldn't read this pairing from the chains: rate limitedTry again"
      );
      expect(queryVoteElement("pairing-loading")).toBeNull();
      expect(queryVoteElement("blocked")).toBeNull();
      expect(pairLinks()).toEqual([]);

      fireEvent.click(within(error).getByText("Try again"));
      await findVoteElement("arbitrum-contract");
      expect(queryVoteElement("pairing-error")).toBeNull();
    });
  });
});

describe("a pairing made too late for the proposal", () => {
  it("says it applies to later proposals, with no pairing link", async () => {
    chain.blocker = needsClaim(null, VOTER);
    renderPanel();
    const shown = await findVoteElement("blocked");
    expect(shown.textContent).toMatch(/Paired too late for this proposal/);
    expect(shown.textContent).toMatch(
      /A pairing takes about 7 days to count on Ethereum, so it applies to later proposals\.$/
    );
    expect(screen.queryByText("Finish pairing")).toBeNull();
  });
});

describe("a contract wallet (Safe) on Ethereum", () => {
  beforeEach(() => {
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
  });

  async function queueFirstStep() {
    voterState(VOTER).signs = false;
    await renderAndVote();
    await findVoteElement("queued");
  }

  it("sends one step per click, waits on the chain instead of a receipt, and goes on from what ran", async () => {
    await queueFirstStep();
    expect(sends()).toHaveLength(1);
    expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();
    const rows = () =>
      Object.fromEntries(
        [...voteElement("steps").querySelectorAll("li")].map((li) => [
          li.getAttribute("data-kind"),
          li.getAttribute("data-status"),
        ])
      );
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });
    expect(voteText("submit")).toBe("Continue");

    // Continue before the owners execute it: nothing is sent again.
    await voteWhenReady();
    await expectToast("info", /hasn't run yet/);
    expect(sends()).toHaveLength(1);
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });

    // The Safe's owners execute the proofs; Continue only sees that they ran, and the next click
    // sends the pairing.
    const [proofs] = [...chain.sent.keys()];
    mine(proofs!);
    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(sends()).toHaveLength(1);
    await voteWhenReady();
    await waitFor(() => expect(sends()).toHaveLength(2));
    expect(sends()[1]!.to).toBe(deployment.l1DelegateMapping);
    await waitFor(() =>
      expect(rows()).toMatchObject({
        votes: "before",
        address: "before",
        claim: "queued",
      })
    );

    mine([...chain.sent.keys()][1]!);
    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1)
    );
    expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(2);

    // A changed choice doesn't queue a second vote.
    mocks.toast.info.mockClear();
    fireEvent.click(voteElement("support-against"));
    await voteWhenReady();
    await waitFor(() => expect(mocks.toast.info).toHaveBeenCalled());
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });

  it("sends a queued step again only from Send again, and stops offering it once the step ran", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await queueFirstStep();
      // The owners rejected it in the Safe: the same step goes to the queue again.
      fireEvent.click(await findVoteElement("send-again"));
      await waitFor(() => expect(sends()).toHaveLength(2));
      expect(sends()[1]).toEqual(sends()[0]);
      expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();

      mine([...chain.sent.keys()][1]!);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() => expect(queryVoteElement("send-again")).toBeNull());
      expect(sends()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a queued step shown as queued after a failed check and a declined Send again", async () => {
    await queueFirstStep();
    const rows = () =>
      Object.fromEntries(
        [...voteElement("steps").querySelectorAll("li")].map((li) => [
          li.getAttribute("data-kind"),
          li.getAttribute("data-status"),
        ])
      );
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });

    mocks.readLaterVote.mockRejectedValueOnce(new Error("read failed"));
    await voteWhenReady();
    await expectToast("error", /read failed/);
    await waitFor(() => expect(voteText("submit")).toBe("Continue"));
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });

    mocks.sendTransactionAsync.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), {
        code: 4001,
        name: "UserRejectedRequestError",
      })
    );
    fireEvent.click(voteElement("send-again"));
    await waitFor(() =>
      expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(2)
    );
    await waitFor(() => expect(voteText("submit")).toBe("Continue"));
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });
  });

  it("says an earlier step comes first when Send again meets one on another proposal, and keeps the claim queued", async () => {
    voterState(VOTER).signs = false;
    proveVotes(VOTER);
    const first = renderPanel();
    await voteWhenReady();
    await findVoteElement("queued");
    expect(sends()).toHaveLength(1);
    first.unmount();

    // Proposal 8 has nothing proven for its snapshot yet, and the claim still waits in the queue.
    Object.assign(voterState(VOTER), { votesProven: false, registered: false });
    renderPanel({ proposalId: "8" });
    await findVoteElement("queued");
    fireEvent.click(await findVoteElement("send-again"));
    await expectToast("info", /an earlier step to send first/);
    expect(mocks.toast.info).not.toHaveBeenCalledWith(
      expect.stringMatching(/already ran/),
      expect.anything()
    );
    expect(sends()).toHaveLength(1);
    await waitFor(() => expect(voteText("submit")).toBe("Continue"));
    expect(
      voteElement("steps")
        .querySelector('li[data-kind="claim"]')
        ?.getAttribute("data-status")
    ).toBe("queued");
  });

  it("moves a queued step to done once the Safe runs it, without another click", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await queueFirstStep();
      const status = (kind: string) =>
        voteElement("steps")
          .querySelector(`li[data-kind="${kind}"]`)
          ?.getAttribute("data-status");
      expect(status("votes")).toBe("queued");
      mine([...chain.sent.keys()][0]!);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() => expect(status("votes")).toBe("before"));
      expect(status("address")).toBe("before");
      expect(sends()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the vote button disabled until it knows whether this address is a contract", async () => {
    voterState(VOTER).signs = false;
    let settle!: (code: Hex) => void;
    mocks.l1Code.mockReturnValue(new Promise<Hex>((r) => (settle = r)));
    renderPanel();
    await findVoteElement("count");
    const button = voteElement("submit") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    settle(CONTRACT_CODE);
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("asks to check its queue for an earlier vote on this proposal before the first click", async () => {
    voterState(VOTER).signs = false;
    renderPanel();
    await waitFor(() =>
      expect(voteText("panel")).toMatch(
        /Check your wallet's queue for an earlier vote on this proposal before you queue another\./
      )
    );
    expect(sends()).toHaveLength(0);
  });

  it("can't sign or pair itself, so it's sent to choose a voting power source", async () => {
    ethereumContract(VOTER);
    renderPanel();
    const notice = await findVoteElement("contract-cant-sign");
    expect(notice.textContent).toBe(
      "This address can't sign for itselfIt's a contract that exists only on Ethereum, so it can't sign and can't pair itself on Arbitrum One. To vote, choose another voting power source. A personal wallet can sign for this address on this proposal, unless another Ethereum address is already recorded for that wallet's voting power. A Safe or other contract has to name this address on Arbitrum One, which counts for this proposal only if Ethereum confirmed it before the first vote. A pairing made now takes about 7 days to count on Ethereum, so it applies to later proposals.Choose a voting power source"
    );
    expect(voteText("power")).toBe("1K ARB");
    // No pair in the link: the registration page refuses this address on the Arbitrum One side.
    expect(
      within(notice)
        .getByText("Choose a voting power source")
        .getAttribute("href")
    ).toBe("/delegates/l1-registration");
    expect(queryVoteElement("submit")).toBeNull();
  });

  it("can't sign for the wallet in a signing link, so it gets no signing steps and no tick box", async () => {
    ethereumContract(VOTER);
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    expect(await findVoteText("contract-cant-sign")).toBe(
      "This address can't sign for 0x0000...00b2It's a contract that exists only on Ethereum, so it can't sign and can't pair itself on Arbitrum One. To vote, 0x0000...00b2 has to choose another voting power source."
    );
    for (const id of ["signing-steps", "authorize-confirm", "submit"])
      expect(queryVoteElement(id)).toBeNull();
    expect(voteElement("authorize-cancel")).toBeTruthy();
  });

  it("says it can't sign for itself before asking it to connect on Ethereum", async () => {
    mocks.wrongNetwork = true;
    renderPanel();
    await findVoteElement("contract-cant-sign");
    expect(queryVoteElement("connect-ethereum")).toBeNull();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  describe("a step queued for one delegate and voter, then another pair", () => {
    const D2 = addr(0xd2);
    const status = () =>
      Object.fromEntries(
        [...voteElement("steps").querySelectorAll("li")].map((li) => [
          li.getAttribute("data-kind"),
          li.getAttribute("data-status"),
        ])
      );
    const proofsFor = (i: number) =>
      decodeFunctionData({ abi: multicall3Abi, data: sends()[i]!.data })
        .args[0].map((c) =>
          decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
        )
        .map((c) => c.args?.[1]);

    it("starts the new delegate's steps afresh, and the vote button sends its proofs", async () => {
      voterState(VOTER).signs = false;
      renderPanel();
      fireEvent.click(await findVoteElement("change"));
      fireEvent.change(voteElement("delegate-input"), {
        target: { value: DELEGATE },
      });
      await waitFor(() =>
        expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ delegate: DELEGATE })
        )
      );
      await voteWhenReady();
      await findVoteElement("queued");
      expect(proofsFor(0)).toEqual([DELEGATE, DELEGATE]);

      // Nothing was sent for D2: its steps are still to do, and the button votes.
      fireEvent.change(voteElement("delegate-input"), {
        target: { value: D2 },
      });
      await waitFor(() =>
        expect(voteText("steps")).toMatch(/0x0000\.\.\.00d2/i)
      );
      expect(status()).toEqual({
        votes: "todo",
        address: "todo",
        claim: "todo",
        vote: "todo",
      });
      expect(queryVoteElement("queued")).toBeNull();
      expect(queryVoteElement("send-again")).toBeNull();
      expect(voteText("submit")).toBe("Vote For");

      await voteWhenReady();
      await waitFor(() => expect(sends()).toHaveLength(2));
      expect(proofsFor(1)).toEqual([D2, D2]);
      expect(mocks.toast.info).not.toHaveBeenCalled();
    });

    it("starts over when a delegate cancels a signing link it queued proofs for", async () => {
      // VOTER is a Safe on Ethereum, and the delegate in OTHER_ACCOUNT's link.
      voterState(OTHER_ACCOUNT).signs = false;
      voterState(VOTER).signs = false;
      openSigningLink(OTHER_ACCOUNT, VOTER);
      await renderAndVote();
      await findVoteElement("queued");
      expect(sends()).toHaveLength(1);

      fireEvent.click(voteElement("authorize-cancel"));
      await expectLastVoteRead(VOTER);
      await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
      expect(status()).toMatchObject({ votes: "todo", address: "todo" });
      expect(queryVoteElement("queued")).toBeNull();
      expect(queryVoteElement("send-again")).toBeNull();
    });

    it("starts over for another connected wallet", async () => {
      voterState(VOTER).signs = false;
      const view = renderPanel();
      await voteWhenReady();
      await findVoteElement("queued");

      mocks.l1Code.mockResolvedValue("0x");
      connect(OTHER_ACCOUNT);
      view.rerenderPanel();
      await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
      expect(queryVoteElement("queued")).toBeNull();
    });

    it("shows the queued step as queued again after another wallet and back, with its claim read cached", async () => {
      voterState(VOTER).signs = false;
      const view = renderPanel();
      await voteWhenReady();
      await findVoteElement("queued");

      connect(OTHER_ACCOUNT);
      view.rerenderPanel();
      await waitFor(() => expect(queryVoteElement("queued")).toBeNull());
      connect(VOTER);
      view.rerenderPanel();
      await waitFor(() => expect(voteText("submit")).toBe("Continue"));
      expect(status()).toMatchObject({ votes: "queued", address: "queued" });
      expect(sends()).toHaveLength(1);
    });
  });
});

describe("an EIP-7702 account, delegated code on both chains", () => {
  const DELEGATED = `0xef0100${"ab".repeat(20)}` as Hex;
  beforeEach(() => {
    mocks.l1Code.mockResolvedValue(DELEGATED);
    mocks.l2Code.mockResolvedValue(DELEGATED);
  });

  it("says before the first vote what it will sign and send", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    renderPanel();
    const readiness = await findVoteElement("readiness");
    expect(readiness.getAttribute("data-tone")).toBe("ok");
    expect(readiness.textContent).toBe(
      "Ready. When voting opens, this address signs a free message and sends up to 3 Ethereum transactions, so keep some ETH on Ethereum."
    );
  });

  it("is asked to switch to Ethereum, not to connect a contract wallet there", async () => {
    mocks.wrongNetwork = true;
    await renderAndVote();
    await findVoteElement("done");
    expect(queryVoteElement("connect-ethereum")).toBeNull();
    expect(queryVoteElement("contract-cant-sign")).toBeNull();
    expect(mocks.ensure).toHaveBeenCalled();
  });

  it("signs and votes like an EOA, without a contract wallet's queue", async () => {
    renderPanel();
    await findVoteElement("submit");
    expect(screen.queryByText(/Check your wallet.s queue/)).toBeNull();
    await voteWhenReady();
    await findVoteElement("done");
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
    expect(queryVoteElement("queued")).toBeNull();
    expect(voterState(VOTER).voted).toBe(true);
  });

  it("signs and submits for a voter from a signing link, as an EOA delegate does", async () => {
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
      mine(hash, OTHER_ACCOUNT)
    );
    openSigningLink(OTHER_ACCOUNT, VOTER);
    renderPanel();
    await findVoteElement("authorize-as");
    await voteWhenReady();
    expect(await findVoteText("authorized")).toMatch(
      /can now vote with your voting power/
    );
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
  });
});

describe("when Arbitrum One can't be read", () => {
  beforeEach(() => {
    chain.blocker = {
      code: "L2_UNREADABLE",
      l2Block: BigInt(5000),
      detail: "missing trie node",
    };
  });

  it("says the site's node couldn't serve the snapshot block, with no settings to open", async () => {
    renderPanel();
    expect(await findVoteText("blocked")).toBe(
      "Couldn't read Arbitrum OneYour vote is proven against Arbitrum One state at block 5,000, which needs an archive node. The Arbitrum One node this site uses couldn't serve it (missing trie node). This panel keeps trying."
    );
    expect(screen.queryByText("Open RPC settings")).toBeNull();
  });

  it("offers the RPC settings in dev mode, where the sheet renders", async () => {
    window.history.replaceState(null, "", "/proposal/7?devmode=true");
    renderPanel();
    expect(await findVoteText("blocked")).toMatch(
      /Your Arbitrum RPC couldn't serve it \(missing trie node\)\.Open RPC settings$/
    );
    fireEvent.click(screen.getByText("Open RPC settings"));
    expect(mocks.openSettings).toHaveBeenCalledWith("rpc");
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

describe("reviewing a vote before wallet prompts", () => {
  it("does not revive cleared consent when the original claim returns", async () => {
    openSigningLink(OTHER_ACCOUNT, VOTER);
    const network = Promise.withResolvers<void>();
    mocks.ensure.mockReturnValueOnce(network.promise);
    const { client } = renderPanel();
    await voteWhenReady();
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledOnce());
    for (const claim of [DELEGATE, zeroAddress]) {
      mocks.l2Claimed.mockResolvedValue(claim);
      await act(() =>
        client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
      );
      await waitFor(() =>
        expect(!!queryVoteElement("sign-overrides")).toBe(claim === DELEGATE)
      );
      expect(
        (voteElement("authorize-confirm") as HTMLInputElement).checked
      ).toBe(false);
    }
    await act(async () => network.resolve());
    await expectToast("error", /confirm the voting wallet again/);
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(0);
  });

  it("never overwrites an Ethereum claim that changed after the preview", async () => {
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    mocks.readContract.mockResolvedValue(VOTER);
    renderPanel();
    await findVoteElement("submit");
    voterState(VOTER).claimedOnL1 = DELEGATE;
    mocks.readContract.mockResolvedValue(DELEGATE);
    await voteWhenReady();
    await expectToast("error", /source changed/);
    expect(sends()).toHaveLength(0);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(voterState(VOTER).claimedOnL1).toBe(DELEGATE);
  });

  it("does not promise a self signature from a contract only deployed on Ethereum", async () => {
    chain.blocker = { code: "NOT_STARTED", snapshotBlock: BigInt(200) };
    mocks.l1Code.mockResolvedValue("0x6080");
    renderPanel();
    await waitFor(() =>
      expect(voteText("readiness")).toMatch(/Choose a voting power source/)
    );
    expect(voteText("readiness")).not.toMatch(/Ready\./);
  });

  it("reconnects a contract on Ethereum instead of requesting a chain switch", async () => {
    mocks.l1Code.mockResolvedValue("0x6080");
    mocks.wrongNetwork = true;
    voterState(VOTER).signs = false;
    renderPanel();
    await findVoteElement("connect-ethereum");
    expect(queryVoteElement("submit")).toBeNull();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("refuses to relay a signature that does not recover the delegate, and points to pairing on Arbitrum One", async () => {
    mocks.recover.mockResolvedValueOnce(OTHER_ACCOUNT);
    await renderAndVote();
    await expectToast(
      "error",
      "This signature isn't from this address's own key, so Ethereum would reject it. A smart wallet has to pair on Arbitrum One instead, which applies to later proposals, not this one."
    );
    expect(sends()).toHaveLength(0);
  });

  it("relays the signature of an EIP-7702 account, which signs with its own key", async () => {
    mocks.l1Code.mockResolvedValue(
      `0xef0100${DELEGATE.slice(2).toLowerCase()}` as Hex
    );
    await renderAndVote();
    await findVoteElement("done");
    expect(mocks.recover).toHaveBeenCalledTimes(1);
    expect(sends()[0]!.to).toBe(deployment.multicall3);
  });

  it("requires a current pairing and fresh consent for a changed override", async () => {
    openSigningLink(OTHER_ACCOUNT, VOTER);
    mocks.l2Claimed.mockRejectedValue(new Error("RPC unavailable"));
    renderPanel();
    await findVoteElement("pairing-error");
    expect(queryVoteElement("submit")).toBeNull();
    mocks.l2Claimed.mockResolvedValue(zeroAddress);
    fireEvent.click(screen.getByText("Try again"));
    await findVoteElement("submit");
    mocks.l2Claimed.mockResolvedValue(DELEGATE);
    await voteWhenReady();
    await findVoteElement("sign-overrides");
    expect((voteElement("authorize-confirm") as HTMLInputElement).checked).toBe(
      false
    );
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
  });
});

describe("recovering a pending wallet step", () => {
  const timeout = () =>
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
  // The first wait never ends: the panel unmounts with the step in flight.
  const hang = () =>
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () => new Promise(() => {})
    );
  const votesCast = () =>
    mocks.writeContractAsync.mock.calls.map(([a]) => a.args);
  const checked = (label: string) =>
    voteElement("support-" + label).getAttribute("aria-checked");

  async function sendAgainstThenRemount() {
    hang();
    const first = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    first.unmount();
    renderPanel();
    await findVoteElement("pending");
  }

  it("shows the choice of a pending claim after a remount, checks only the claim, then votes that choice", async () => {
    proveVotes(VOTER);
    await sendAgainstThenRemount();
    expect(checked("against")).toBe("true");
    expect(voteText("submit")).toBe("Check transaction");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote Against"));
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(queryVoteElement("pending")).toBeNull();

    await voteWhenReady();
    await findVoteElement("done");
    expect(votesCast()).toEqual([[BigInt(PROPOSAL_ID), 0]]);
    expect(sends()).toHaveLength(1);
  });

  it("shows the choice of pending proofs after a remount, checks only the proofs, then pairs and votes that choice", async () => {
    await sendAgainstThenRemount();
    expect(checked("against")).toBe("true");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote Against"));
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();

    await voteWhenReady();
    await findVoteElement("done");
    expect(sends().map((s) => s.to)).toEqual([
      deployment.multicall3,
      deployment.l1DelegateMapping,
    ]);
    expect(votesCast()).toEqual([[BigInt(PROPOSAL_ID), 0]]);
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
  });

  it("checks only the proofs whose wait timed out, with no remount, and votes from the next click", async () => {
    timeout();
    renderPanel();
    await voteWhenReady();
    await findVoteElement("pending");
    expect(voteText("submit")).toBe("Check transaction");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();

    await voteWhenReady();
    await findVoteElement("done");
    expect(sends()).toHaveLength(2);
    expect(votesCast()).toEqual([[BigInt(PROPOSAL_ID), 1]]);
  });
  it("reads a recovered claim as done before waiting on its hash, as after a speed-up", async () => {
    proveVotes(VOTER);
    hang();
    const first = renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    first.unmount();
    // The wallet's repriced copy mined; the stored hash never will.
    voterState(VOTER).claimedOnL1 = VOTER;
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    renderPanel();
    await findVoteElement("pending");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(queryVoteElement("pending")).toBeNull();
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });
  it("reads a recovered claim again when its wait fails, and goes on if it's done", async () => {
    proveVotes(VOTER);
    await sendAgainstThenRemount();
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      voterState(VOTER).claimedOnL1 = VOTER;
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote Against"));
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(queryVoteElement("pending")).toBeNull();
    expect(sends()).toHaveLength(1);
  });
  it("waits on signed proofs after a remount before asking for another signature", async () => {
    timeout();
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("pending");
    view.unmount();
    await renderAndVote();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    await voteWhenReady();
    await findVoteElement("done");
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
    expect(mocks.waitForTransactionReceipt.mock.calls[1][0].hash).toEqual(
      mocks.waitForTransactionReceipt.mock.calls[0][0].hash
    );
  });
  it("recovers a pending vote after a reload and offers explicit cancellation recovery", async () => {
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    timeout();
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("pending");
    view.unmount();
    renderPanel();
    expect(await findVoteText("pending")).toMatch(/For vote/);
    expect(voteText("submit")).toEqual("Check transaction");
    fireEvent.click(screen.getByText(/I verified it was cancelled/));
    await voteWhenReady();
    await findVoteElement("done");
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(2);
  });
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
  it.each(["original", "offline", "sped up"])(
    "recovers a counted vote on remount without another wallet prompt (%s)",
    async (outcome) => {
      proveVotes(VOTER);
      voterState(VOTER).claimedOnL1 = VOTER;
      timeout();
      const view = renderPanel();
      fireEvent.click(await findVoteElement("support-against"));
      await voteWhenReady();
      await findVoteElement("pending");
      view.unmount();
      const receipt = mine([...chain.sent.keys()][0]!);
      mocks.getTransactionReceipt.mockReset().mockResolvedValue(receipt);
      if (outcome === "sped up")
        mocks.getTransactionReceipt.mockRejectedValue(
          new TransactionReceiptNotFoundError({ hash: receipt.transactionHash })
        );
      if (outcome === "offline")
        mocks.getTransactionReceipt
          .mockRejectedValueOnce(new Error("offline"))
          .mockRejectedValueOnce(new Error("offline"));
      renderPanel();
      if (outcome === "offline") {
        await waitFor(() =>
          expect(mocks.getTransactionReceipt).toHaveBeenCalledTimes(2)
        );
        expect(queryVoteElement("done")).toBeNull();
        fireEvent.click(
          screen.getByRole("button", { name: "Check vote receipt" })
        );
      }
      if (outcome === "sped up") {
        await findVoteElement("blocked");
        await waitFor(() => expect(sessionStorage.length).toBe(0));
        expect(queryVoteElement("done")).toBeNull();
      } else {
        expect(await findVoteText("done")).toContain(
          "Your Against vote is recorded"
        );
      }
      expect(mocks.getTransactionReceipt).toHaveBeenCalledWith({
        hash: receipt.transactionHash,
      });
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledOnce();
      expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
      expect(sessionStorage.length).toBe(0);
    }
  );

  it("keeps a queued Safe vote and its choice through a remount", async () => {
    mocks.l1Code.mockResolvedValue("0x6080");
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    const view = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await findVoteElement("queued");
    view.unmount();
    renderPanel();
    await findVoteElement("queued");
    expect(voteElement("support-against").getAttribute("aria-checked")).toBe(
      "true"
    );
    await voteWhenReady();
    await waitFor(() => expect(mocks.toast.info).toHaveBeenCalled());
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });
  it("can dismiss a rejected Safe claim after the wallet pairs elsewhere", async () => {
    ethereumContract(VOTER);
    proveVotes(VOTER);
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("queued");
    view.unmount();

    chain.head++;
    voterState(VOTER).claimedOnL1 = DELEGATE;
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    renderPanel({ proposalId: "8" });
    expect((await findVoteElement("previous-claim")).textContent).toContain(
      VOTER
    );
    expect(queryVoteElement("send-again")).toBeNull();
    await voteWhenReady();
    await expectToast("error", /Check the queued claim/);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    fireEvent.click(await findVoteElement("forget-queued"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledOnce()
    );
    expect(sends()).toHaveLength(1);
  });

  it("forgets a queued Safe vote its owners rejected, and unlocks the choice", async () => {
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
    proveVotes(VOTER);
    voterState(VOTER).claimedOnL1 = VOTER;
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("queued");
    view.unmount();
    renderPanel();
    await findVoteElement("queued");
    expect((voteElement("support-against") as HTMLButtonElement).disabled).toBe(
      true
    );

    fireEvent.click(await findVoteElement("forget-queued"));
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(queryVoteElement("queued")).toBeNull();
    expect(
      voteElement("steps")
        .querySelector('li[data-kind="vote"]')
        ?.getAttribute("data-status")
    ).toBe("todo");
    expect(sessionStorage.length).toBe(0);

    fireEvent.click(voteElement("support-against"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledTimes(2)
    );
    expect(votesCast()).toEqual([
      [BigInt(PROPOSAL_ID), 1],
      [BigInt(PROPOSAL_ID), 0],
    ]);
  });
  it("shows the choice of a queued Safe claim after a remount, and Continue queues nothing once it ran", async () => {
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
    proveVotes(VOTER);
    const first = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await findVoteElement("queued");
    // Its owners execute the claim; the panel is opened again.
    voterState(VOTER).claimedOnL1 = VOTER;
    first.unmount();
    renderPanel();
    await findVoteElement("queued");
    expect(checked("against")).toBe("true");
    expect(voteText("submit")).toBe("Continue");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote Against"));
    expect(queryVoteElement("queued")).toBeNull();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(1);

    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1)
    );
    expect(votesCast()).toEqual([[BigInt(PROPOSAL_ID), 0]]);
  });
});

describe("run lifetime and repeated sends", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  beforeEach(() => {
    // Only the L1 claim is left before the vote.
    proveVotes(VOTER);
  });

  it("waits again on the same hash after a receipt wait times out", async () => {
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    await renderAndVote();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    // One click checks the claim, the next votes.
    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    await voteWhenReady();
    await findVoteElement("done");

    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    const claimHash = [...chain.sent.keys()][0];
    const waited = mocks.waitForTransactionReceipt.mock.calls.map(
      ([args]) => args.hash
    );
    expect(waited.filter((h) => h === claimHash)).toHaveLength(2);
  });

  it("keeps the choice of a pending vote locked, also after a remount", async () => {
    voterState(VOTER).claimedOnL1 = VOTER;
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    const view = renderPanel();
    await voteWhenReady();
    await findVoteElement("pending");
    const against = () => voteElement("support-against") as HTMLButtonElement;
    expect(against().disabled).toBe(true);

    view.unmount();
    renderPanel();
    await findVoteElement("pending");
    expect(against().disabled).toBe(true);
    expect(voteElement("support-for").getAttribute("aria-checked")).toBe(
      "true"
    );
  });

  it("waits on a vote whose wait timed out, not a second vote, with its choice locked", async () => {
    voterState(VOTER).claimedOnL1 = VOTER;
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    await renderAndVote();
    await expectToast(
      "error",
      "Your For vote is still pending on Ethereum. Voting again waits for it instead of sending another."
    );
    fireEvent.click(voteElement("support-against"));
    await voteWhenReady();
    await expectToast("success", "Your For vote is recorded on Ethereum");
    expect(mocks.toast.info).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync.mock.calls.map(([a]) => a.args)).toEqual([
      [BigInt(PROPOSAL_ID), 1],
    ]);
    const voteHash = [...chain.sent.keys()][0];
    expect(
      mocks.waitForTransactionReceipt.mock.calls.map(([args]) => args.hash)
    ).toEqual([voteHash, voteHash]);
    expect(await findVoteText("done")).toMatch(/Your For vote is recorded/);
  });

  it("says the earlier vote counts when this one fails because the address already voted", async () => {
    voterState(VOTER).claimedOnL1 = VOTER;
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      // A vote sent from another tab mined first.
      voterState(VOTER).voted = true;
      chain.head += BigInt(1);
      return {
        status: "reverted" as const,
        blockNumber: chain.head,
        transactionHash: hash,
      };
    });
    renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await expectToast(
      "error",
      "This address had already voted on this proposal, so this vote failed. The earlier vote is the one that counts."
    );
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more once the panel has unmounted", async () => {
    const receipt = deferred<void>();
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      await receipt.promise;
      return mine(hash);
    });
    const view = renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1)
    );
    view.unmount();
    await act(async () => {
      receipt.resolve();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("a remounted panel waits on the transaction the old one sent", async () => {
    // The first wait never ends: the old panel unmounts with the claim in flight.
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () => new Promise(() => {})
    );
    const first = renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    const inFlight = mocks.waitForTransactionReceipt.mock.calls[0][0].hash;
    first.unmount();

    await renderAndVote();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    await voteWhenReady();
    await findVoteElement("done");
    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mocks.waitForTransactionReceipt.mock.calls[1][0].hash).toBe(
      inFlight
    );
  });

  it("only checks a step that mined in the old panel's run after a remount, and votes from the next click", async () => {
    // The claim is in flight when the panel remounts with no reload. The old panel's run sees
    // the receipt and clears the stored step, while the new panel still shows it.
    const receipt = deferred<void>();
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      await receipt.promise;
      return mine(hash);
    });
    const first = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    first.unmount();

    renderPanel();
    await findVoteElement("pending");
    await act(async () => receipt.resolve());
    const receiptKey = expect.stringMatching(/:receipt$/);
    await waitFor(() =>
      expect(Object.keys(sessionStorage)).toEqual([receiptKey])
    );
    expect(voteText("submit")).toBe("Check transaction");

    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote Against"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    await voteWhenReady();
    await findVoteElement("done");
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync.mock.calls.map(([a]) => a.args)).toEqual([
      [BigInt(7), 0],
    ]);
  });

  it("waits on an Ethereum claim sent from another proposal's panel instead of sending it again", async () => {
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () => new Promise(() => {})
    );
    const first = renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    first.unmount();

    renderPanel({ proposalId: "8" });
    expect(await findVoteText("pending")).toMatch(/claim/);
    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    await voteWhenReady();
    await findVoteElement("done");
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync.mock.calls.map(([a]) => a.args)).toEqual([
      [BigInt(8), 1],
    ]);
  });

  it("doesn't carry the choice of another proposal's pending claim into this proposal", async () => {
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () => new Promise(() => {})
    );
    const first = renderPanel();
    fireEvent.click(await findVoteElement("support-against"));
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.waitForTransactionReceipt).toHaveBeenCalledTimes(1)
    );
    first.unmount();

    // The claim is one per address, so proposal 8 waits on it. The choice was made on proposal 7.
    renderPanel({ proposalId: "8" });
    expect(await findVoteText("pending")).toMatch(/claim/);
    expect(voteElement("support-for").getAttribute("aria-checked")).toBe(
      "true"
    );
    expect(voteElement("support-against").getAttribute("aria-checked")).toBe(
      "false"
    );
    await voteWhenReady();
    await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("reads again when a read predates the block its last step was mined in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The RPC lags one block behind the claim's receipt, once.
      let lagged = false;
      mocks.readLaterVote.mockImplementation(
        async (_deps: unknown, input: VoteInput) => {
          const vote = readVote(input.delegate, input.l1Voter);
          if (sends().length > 0 && !lagged) {
            lagged = true;
            return {
              ...vote,
              head: chain.head - BigInt(1),
              l1Claim: { replaces: null },
            };
          }
          return vote;
        }
      );
      await renderAndVote();
      await waitFor(() => expect(lagged).toBe(true));
      // The run waits 2 s before it reads again, instead of going on from the lagging read.
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      await findVoteElement("done");
      expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never sends a mined step again, even when the RPC stays behind past its retries", async () => {
    // After the L1 claim mines, the next four reads still predate it: more than one fresh()
    // gives up on, so the run sees the claim listed as missing once more.
    let before: LaterVote | null = null;
    let lagging = 4;
    mocks.readLaterVote.mockImplementation(
      async (_deps: unknown, input: VoteInput) => {
        const vote = readVote(input.delegate, input.l1Voter);
        if (sends().length === 0) before = vote;
        else if (lagging > 0 && before) {
          lagging--;
          return { ...before, head: chain.head - BigInt(1) };
        }
        return vote;
      }
    );
    await renderAndVote();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 15_000 });
    const data = sends().map((s) => s.data);
    expect(new Set(data).size).toBe(data.length);
    expect(sends().map((s) => s.to)).toEqual([deployment.l1DelegateMapping]);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  }, 20_000);

  // Only the governor call is replaced. A cancellation mines a self-send instead of a vote.
  function replaceVote(reason: "cancelled" | "repriced", transactionHash: Hex) {
    mocks.waitForTransactionReceipt.mockImplementation(
      async ({
        hash,
        onReplaced,
      }: {
        hash: Hex;
        onReplaced?: (r: {
          reason: string;
          transactionReceipt: { transactionHash: Hex };
        }) => void;
      }) => {
        if (!isAddressEqual(chain.sent.get(hash)!.to, deployment.governor))
          return mine(hash);
        const receipt =
          reason === "repriced"
            ? { ...mine(hash), transactionHash }
            : {
                status: "success" as const,
                blockNumber: ++chain.head,
                transactionHash,
              };
        onReplaced?.({ reason, transactionReceipt: receipt });
        return receipt;
      }
    );
  }

  it("doesn't call a vote cancelled in the wallet recorded", async () => {
    replaceVote("cancelled", keccak256(toHex("cancel")));
    await renderAndVote();
    await expectToast("error", "The transaction was cancelled in your wallet.");
    expect(queryVoteElement("done")).toBeNull();
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("follows a vote the wallet sped up to its new hash", async () => {
    const sped = keccak256(toHex("sped up"));
    replaceVote("repriced", sped);
    await renderAndVote();
    const done = await findVoteElement("done");
    expect(done.innerHTML).toContain(sped);
  });

  it("goes on when a step fails because another account already did it", async () => {
    voterState(VOTER).votesProven = false;
    // The proof transaction reverts: someone proved the same votes first.
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      mine(hash);
      return { status: "reverted" as const, blockNumber: chain.head };
    });
    await renderAndVote();
    await findVoteElement("done");
    expect(sends().map((s) => s.to)).toEqual([
      deployment.stateMirror,
      deployment.l1DelegateMapping,
    ]);
  });

  describe("a proofs bundle that reverts", () => {
    beforeEach(() => {
      // Two proofs left, so they go out as one Multicall3 aggregate3.
      Object.assign(voterState(VOTER), {
        votesProven: false,
        registered: false,
        signs: false,
      });
    });

    it("sends the rest when another account proved part of it first", async () => {
      mocks.waitForTransactionReceipt.mockImplementationOnce(async () => {
        voterState(VOTER).votesProven = true;
        chain.head += BigInt(1);
        return { status: "reverted" as const, blockNumber: chain.head };
      });
      await renderAndVote();
      await findVoteElement("done");
      expect(sends().map((s) => s.to)).toEqual([
        deployment.multicall3,
        deployment.stateMirror,
        deployment.l1DelegateMapping,
      ]);
      expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    it("stops with an error when the same proofs are still needed", async () => {
      mocks.waitForTransactionReceipt.mockImplementationOnce(async () => {
        chain.head += BigInt(1);
        return { status: "reverted" as const, blockNumber: chain.head };
      });
      await renderAndVote();
      await expectToast("error", "The transaction failed on Ethereum.");
      expect(sends().map((s) => s.to)).toEqual([deployment.multicall3]);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    });

    it("sends nothing more while a bundle whose wait timed out may still be pending", async () => {
      mocks.waitForTransactionReceipt.mockImplementationOnce(
        async ({ hash }) => {
          voterState(VOTER).votesProven = true;
          throw new WaitForTransactionReceiptTimeoutError({ hash });
        }
      );
      await renderAndVote();
      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
      expect(sends().map((s) => s.to)).toEqual([deployment.multicall3]);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();

      // Once the same bundle is listed again, the next click waits on the pending one instead
      // of sending it again, and it mines: no later test finds its hash still pending.
      voterState(VOTER).votesProven = false;
      await voteWhenReady();
      await waitFor(() => expect(voteText("submit")).toBe("Vote For"));
      expect(sends()).toHaveLength(1);
      await voteWhenReady();
      await findVoteElement("done");
      expect(sends().map((s) => s.to)).toEqual([
        deployment.multicall3,
        deployment.l1DelegateMapping,
      ]);
    });
  });

  it("treats malformed claim data as a failed read", async () => {
    mocks.readContract.mockResolvedValue("not an address");
    renderPanel();
    await findVoteElement("claim-error");
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
  });

  it("says so when the vote can't be read, and reads again from Try again", async () => {
    // The panel's read tries once more by itself before it shows the error.
    mocks.readLaterVote
      .mockRejectedValueOnce(new Error("rate limited"))
      .mockRejectedValueOnce(new Error("rate limited"));
    renderPanel();
    const error = await screen.findByTestId(
      "l1-vote-error",
      {},
      { timeout: 5_000 }
    );
    expect(error.textContent).toBe(
      "Couldn't read this vote from Ethereum: rate limitedTry again"
    );
    expect(queryVoteElement("loading")).toBeNull();

    fireEvent.click(within(error).getByText("Try again"));
    await findVoteElement("submit");
    expect(queryVoteElement("error")).toBeNull();
  });

  it("leaves the RPC's URL and request out of the error a failed read shows during a vote", async () => {
    renderPanel();
    await findVoteElement("submit");
    mocks.readLaterVote.mockRejectedValue(
      new HttpRequestError({
        url: "https://rpc.example/v1/key-123",
        status: 429,
        body: { method: "eth_getProof" },
      })
    );
    await voteWhenReady();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    const [shown] = mocks.toast.error.mock.calls[0]!;
    expect(shown).toMatch(/^HTTP request failed\./);
    expect(shown).not.toContain("key-123");
    expect(shown).not.toContain("eth_getProof");
    expect(sends()).toHaveLength(0);
  });

  it("keeps the page up when the panel fails to render", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderPanel({ governorAddress: "not an address" });
      await findVoteElement("panel-error");
    } finally {
      quiet.mockRestore();
    }
  });
});

it("identifies both parties before the signing delegate connects", async () => {
  connect(undefined);
  openSigningLink(OTHER_ACCOUNT, VOTER);
  renderPanel();
  const panel = await findVoteText("panel");
  expect(panel).toContain("Connect the Arbitrum One delegate");
  expect(panel).toContain(VOTER);
  expect(panel).toContain(OTHER_ACCOUNT);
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
