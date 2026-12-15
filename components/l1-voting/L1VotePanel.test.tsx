// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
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
  WaitForTransactionReceiptTimeoutError,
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
  writeContractAsync: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
  readContract: vi.fn(),
  readLaterVote: vi.fn(),
  registrations: vi.fn(),
  /** Arbitrum One: DelegateMapping.claimed(delegate), and account code. */
  l2Claimed: vi.fn(),
  l2Code: vi.fn(),
  /** Arbitrum One multicall: the suggested addresses' voting power. */
  l2Multicall: vi.fn(),
  openSettings: vi.fn(),
  l2Rpc: "https://arb.example",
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
  useEnsureChain: () => ({ ensure: async () => {} }),
}));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => ({ l2Rpc: mocks.l2Rpc, isHydrated: true }),
}));
vi.mock("@/context/SettingsSheetContext", () => ({
  useSettingsSheet: () => ({ openSettings: mocks.openSettings }),
}));
vi.mock("@/lib/l1-voting/later-vote", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/later-vote")>()),
  readLaterVote: mocks.readLaterVote,
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { registrations: mocks.registrations },
}));
vi.mock("viem", async (importActual) => ({
  ...(await importActual<typeof import("viem")>()),
  createPublicClient: () => ({
    getBlock: async () => ({ timestamp: BigInt(1_764_000_000) }),
    readContract: ({ args }: { args: [string] }) => mocks.l2Claimed(args[0]),
    getCode: () => mocks.l2Code(),
    multicall: (args: unknown) => mocks.l2Multicall(args),
  }),
}));
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => ({
    waitForTransactionReceipt: mocks.waitForTransactionReceipt,
    readContract: mocks.readContract,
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
      kind: "votes",
      callData: encodeFunctionData({
        abi: L2StateMirrorAbi,
        functionName: "proveVotes",
        args: [ASSERTION, delegate, ["0x01"], ["0x02"]],
      }),
    });
  if (!v.registered && !v.signs)
    proofCalls.push({
      kind: "l1Address",
      callData: encodeFunctionData({
        abi: L2StateMirrorAbi,
        functionName: "proveL1Address",
        args: [ASSERTION, delegate, ["0x03"]],
      }),
    });
  return {
    status: "ready",
    head: chain.head,
    snapshotBlock: BigInt(90),
    assertionHash: ASSERTION,
    l2Block: BigInt(5000),
    votingPower: POWER,
    proofCalls,
    needsSignature: !v.registered && v.signs,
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
  return { status: "success" as const, blockNumber: chain.head };
}

function nextHash(to: Address, data: Hex): Hex {
  const hash = keccak256(toHex(`tx-${chain.nonce++}`));
  chain.sent.set(hash, { to, data });
  return hash;
}

// ---- Rendering ----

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
  const button = (await screen.findByTestId(
    "l1-vote-submit"
  )) as HTMLButtonElement;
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
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  mocks.registrations.mockResolvedValue([]);
  mocks.l2Claimed.mockResolvedValue(
    "0x0000000000000000000000000000000000000000"
  );
  mocks.l2Code.mockResolvedValue("0x");
  mocks.l2Multicall.mockRejectedValue(new Error("no multicall"));
  chain.head = BigInt(100);
  chain.blocker = null;
  chain.voters.clear();
  chain.sent.clear();
  connect(VOTER);
  mocks.l2Rpc = "https://arb.example";
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.readLaterVote.mockImplementation(
    async (
      _deps: unknown,
      input: { delegate: Address; l1Voter: Address; proposalId: bigint }
    ) => readVote(input.delegate, input.l1Voter)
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
  it("says who votes, with what power, and every wallet prompt before anything is sent", async () => {
    renderPanel();
    expect((await screen.findByTestId("l1-vote-power")).textContent).toMatch(
      /1,000 ARB delegated on Arbitrum One at block 5,000/
    );
    expect(screen.getByTestId("l1-vote-as").textContent).toMatch(
      /Arbitrum One votes delegated to 0x0000\.\.\.00a1 \(this address\)/i
    );
    const steps = [
      ...screen.getByTestId("l1-vote-steps").querySelectorAll("li"),
    ].map((li) => [li.getAttribute("data-kind"), li.textContent]);
    expect(steps).toEqual([
      [
        "sign",
        expect.stringMatching(
          /Sign a message pairing this address with the same address on Arbitrum One.*Free/
        ),
      ],
      ["proofs", expect.stringMatching(/voting power proof.*1 transaction/)],
      [
        "claim",
        expect.stringMatching(
          /Pair this address with the same address on Arbitrum One.*one time/
        ),
      ],
      ["vote", expect.stringMatching(/Cast your vote1 transaction$/)],
    ]);
    expect(screen.getByTestId("l1-vote-count").textContent).toBe(
      "1 signature and 3 transactions"
    );
    expect(screen.getByTestId("l1-vote-submit").textContent).toBe("Vote For");
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();

    // Only the button names the choice; the step keeps its wording.
    fireEvent.click(screen.getByTestId("l1-vote-support-abstain"));
    expect(screen.getByTestId("l1-vote-submit").textContent).toBe(
      "Vote Abstain"
    );
    expect(
      screen.getByTestId("l1-vote-steps").querySelector('li[data-kind="vote"]')
        ?.textContent
    ).toMatch(/Cast your vote1 transaction$/);
  });

  it("signs, proves, claims and votes the chosen way at the pinned governor", async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-support-against"));
    await voteWhenReady();
    expect((await screen.findByTestId("l1-vote-done")).textContent).toMatch(
      /Your Against vote is recorded/
    );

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
    expect(
      args[0].map(
        (c) =>
          decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
            .functionName
      )
    ).toEqual(["proveVotes", "claimL1AddressBySig"]);
    expect(claim.to).toBe(deployment.l1DelegateMapping);
    expect(sends()).toHaveLength(2);

    const vote = mocks.writeContractAsync.mock.calls[0][0];
    expect(vote).toMatchObject({
      address: deployment.governor,
      functionName: "castVote",
      args: [BigInt(PROPOSAL_ID), 0],
      account: VOTER,
    });
  });

  it("shows no contract-call info unless its feature flag is on", async () => {
    for (const value of [undefined, "false"]) {
      mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = value;
      renderPanel();
      await screen.findByTestId("l1-vote-power");
      expect(
        screen.getByTestId("l1-vote-steps").querySelectorAll("li")
      ).toHaveLength(4);
      expect(screen.queryByTestId("l1-vote-step-calls-proofs")).toBeNull();
      cleanup();
    }
  });

  it("names the contract calls behind each step, the same ones the run sends", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    renderPanel();
    const calls = async (kind: string) => {
      fireEvent.click(await screen.findByTestId(`l1-vote-step-calls-${kind}`));
      const content = await screen.findByTestId(
        `l1-vote-step-calls-${kind}-content`
      );
      return {
        calls: [...content.querySelectorAll("li")].map((li) => li.textContent),
        text: content.textContent,
      };
    };
    const sign = await calls("sign");
    expect(sign.calls).toEqual(["ClaimL1Address (EIP-712, for L2StateMirror)"]);
    expect(sign.text).toMatch(/not a transaction/);
    const proofs = await calls("proofs");
    expect(proofs.text).toMatch(/Multicall3\.aggregate3/);
    expect((await calls("claim")).calls).toEqual(["DelegateMapping.claim"]);
    expect((await calls("vote")).calls).toEqual([
      "L1ArbitrumGovernor.castVote",
    ]);

    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
    const { args } = decodeFunctionData({
      abi: multicall3Abi,
      data: sends()[0].data,
    });
    expect(proofs.calls).toEqual(
      args[0].map(
        (c) =>
          `L2StateMirror.${
            decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
              .functionName
          }`
      )
    );
  });

  it("gives each contract-call popover an accessible name matching its trigger", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    renderPanel();
    const trigger = await screen.findByTestId("l1-vote-step-calls-claim");
    const name = trigger.getAttribute("aria-label");
    expect(name).toMatch(/^Contract calls for step \d+$/);
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: name! });
    expect(dialog.getAttribute("data-testid")).toBe(
      "l1-vote-step-calls-claim-content"
    );
  });

  it("lists a single proof call without a multicall", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    Object.assign(voterState(VOTER), {
      votesProven: true,
      signs: false,
      claimedOnL1: VOTER,
    });
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-step-calls-proofs"));
    const content = await screen.findByTestId(
      "l1-vote-step-calls-proofs-content"
    );
    expect(
      [...content.querySelectorAll("li")].map((li) => li.textContent)
    ).toEqual(["L2StateMirror.proveL1Address"]);
    expect(content.textContent).not.toMatch(/Multicall3/);
  });

  it("only asks for the vote once everything else is on chain", async () => {
    Object.assign(voterState(VOTER), {
      votesProven: true,
      registered: true,
      claimedOnL1: VOTER,
    });
    renderPanel();
    await waitFor(() =>
      expect(screen.getByTestId("l1-vote-count").textContent).toBe(
        "1 transaction"
      )
    );
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });
});

describe("which delegate", () => {
  it("votes for the delegate this address claimed on Ethereum", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    voterState(VOTER).signs = false;
    renderPanel();
    expect((await screen.findByTestId("l1-vote-as")).textContent).toMatch(
      /votes delegated to 0x0000\.\.\.00d1, from 0x0000\.\.\.00a1/i
    );
    // Already linked: no picking or suggestions here, only a way to the registration page.
    expect(
      screen.getByTestId("l1-vote-change-delegate").getAttribute("href")
    ).toBe(`/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`);
    expect(screen.queryByTestId("l1-vote-choose-delegate")).toBeNull();
    expect(screen.queryByTestId("l1-vote-use-own")).toBeNull();
    expect(mocks.registrations).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(DELEGATE));
    expect(screen.queryByTestId("l1-vote-link-broken")).toBeNull();
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: DELEGATE, l1Voter: VOTER })
      )
    );
  });

  it("doesn't guess the delegate when this address's Ethereum claim can't be read", async () => {
    mocks.readContract.mockRejectedValueOnce(new Error("rate limited"));
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-claim-error")).textContent
    ).toMatch(/rate limited/);
    // Not the voter itself: that would offer to re-pair an address that names a Safe.
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
    expect(screen.queryByTestId("l1-vote-as")).toBeNull();

    mocks.readContract.mockResolvedValue(DELEGATE);
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: DELEGATE, l1Voter: VOTER })
      )
    );
  });

  it("votes for a delegate the voter types", async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-choose-delegate"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: DELEGATE, l1Voter: VOTER })
      )
    );
  });

  it("flags a link the delegate no longer names on Arbitrum One, and sends the voter to fix it", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    voterState(VOTER).signs = false;
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-link-broken");
    expect(notice.textContent).toMatch(
      /on Arbitrum One 0x0000\.\.\.00d1 names 0x0000\.\.\.00b2 as its Ethereum address/i
    );
    expect(screen.getByTestId("l1-vote-fix-link").getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(screen.getByTestId("l1-vote-as").getAttribute("data-linked")).toBe(
      "broken"
    );
    expect(screen.queryByTestId("l1-vote-choose-delegate")).toBeNull();
  });

  it("flags a linked delegate that never named this address on Arbitrum One", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    voterState(VOTER).signs = false;
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-link-broken")).textContent
    ).toMatch(/hasn't named this address as its Ethereum address/);
  });

  it("keeps a linked self-delegate and offers no other delegate", async () => {
    mocks.readContract.mockResolvedValue(VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE, l1Address: VOTER },
    ]);
    renderPanel();
    expect((await screen.findByTestId("l1-vote-as")).textContent).toMatch(
      /delegated to 0x0000\.\.\.00a1 \(this address\).*Paired on Ethereum with the same address on Arbitrum One/i
    );
    await screen.findByTestId("l1-vote-submit");
    expect(screen.queryByTestId("l1-vote-suggested")).toBeNull();
    expect(screen.queryByTestId("l1-vote-choose-delegate")).toBeNull();
  });

  it("offers a delegate the indexer suggests, and votes for it once picked", async () => {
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
    expect(screen.getByTestId("l1-vote-suggested").textContent).toMatch(
      new RegExp(
        `^The indexer says ${DELEGATE} named this address as its Ethereum address\\.`
      )
    );
    expect(screen.getByTestId("l1-vote-suggested-note").textContent).toMatch(
      /Anyone on Arbitrum One can name this address/
    );
    // Only a suggestion: nothing is read for it until the voter picks it.
    expect(
      mocks.readLaterVote.mock.calls.every(([, i]) => i.delegate === VOTER)
    ).toBe(true);
    fireEvent.click(offers[0]!);
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: DELEGATE, l1Voter: VOTER })
      )
    );
    expect(screen.queryByTestId("l1-vote-suggested")).toBeNull();

    fireEvent.click(screen.getByTestId("l1-vote-use-own"));
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: VOTER, l1Voter: VOTER })
      )
    );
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
      "Voting power on Arbitrum One: 3K ARB",
      "Voting power on Arbitrum One: 1K ARB",
      "Voting power on Arbitrum One: 0 ARB",
    ]);
    fireEvent.click(screen.getByTestId("l1-vote-suggested-more"));
    expect(
      screen
        .getAllByTestId("l1-vote-use-suggested")
        .map((b) => b.getAttribute("data-delegate"))
    ).toEqual([named[1], named[3], named[0], named[4], named[2]]);
    expect(screen.queryByTestId("l1-vote-suggested-more")).toBeNull();
  });

  it("keeps the indexer's order when voting power can't be read", async () => {
    const named = [0xe1, 0xe2, 0xe3, 0xe4].map(addr);
    mocks.registrations.mockResolvedValue(
      named.map((a) => ({ l2Delegate: a, l1Address: VOTER }))
    );
    renderPanel();
    await screen.findByTestId("l1-vote-suggested-more");
    expect(
      screen
        .getAllByTestId("l1-vote-use-suggested")
        .map((b) => b.getAttribute("data-delegate"))
    ).toEqual(named.slice(0, 3));
    expect(screen.queryByTestId("l1-vote-suggested-power")).toBeNull();
  });

  it("still votes when the indexer can't list registrations", async () => {
    mocks.registrations.mockRejectedValue(new Error("indexer down"));
    renderPanel();
    expect(await screen.findByTestId("l1-vote-submit")).toBeTruthy();
    expect(screen.queryByTestId("l1-vote-suggested")).toBeNull();
  });

  it("says so when a typed delegate isn't a full address", async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-choose-delegate"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: "0x1234" },
    });
    expect(screen.getByTestId("l1-vote-delegate-invalid")).toBeTruthy();
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    expect(screen.queryByTestId("l1-vote-delegate-invalid")).toBeNull();
  });

  it("starts over for a new account: its own delegate, no old vote", async () => {
    const view = renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    mocks.readLaterVote.mockClear();
    connect(OTHER_ACCOUNT);
    view.rerenderPanel();

    await waitFor(() => expect(mocks.readLaterVote).toHaveBeenCalled());
    for (const [, input] of mocks.readLaterVote.mock.calls) {
      expect(input.l1Voter).toBe(OTHER_ACCOUNT);
      expect(input.delegate).toBe(OTHER_ACCOUNT);
    }
    expect(screen.queryByTestId("l1-vote-done")).toBeNull();
  });
});

describe("when voting can't go ahead", () => {
  it.each([
    [{ code: "NOT_LOCKED" }, /Waiting for the first vote/, /cast by script/],
    [{ code: "CLOSED", state: "Defeated" }, /Voting has closed/, /defeated/],
    [
      { code: "NO_VOTING_POWER", l2Block: BigInt(5000) },
      /No voting power/,
      /block 5,000/,
    ],
    [
      { code: "OTHER_L1_ADDRESS", registered: OTHER_ACCOUNT },
      /Paired with another Ethereum address/,
      /0x0000\.\.\.00b2/,
    ],
  ] as [LaterVoteBlocker, RegExp, RegExp][])(
    "%o: says so, with no vote button",
    async (blocker, title, body) => {
      chain.blocker = blocker;
      renderPanel();
      const shown = await screen.findByTestId("l1-vote-blocked");
      expect(shown.getAttribute("data-code")).toBe(blocker.code);
      expect(shown.textContent).toMatch(title);
      expect(shown.textContent).toMatch(body);
      expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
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
    const shown = await screen.findByTestId("l1-vote-blocked");
    expect(shown.textContent).toContain(body);
  });

  it("sends a voter whose delegate hasn't named it on Arbitrum One to registration", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      delegateIsContract: false,
    };
    renderPanel();
    const link = (await screen.findByText(
      "Finish pairing"
    )) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toMatch(
      /^\/delegates\/l1-registration\?arbitrum=0x[0-9a-fA-F]{40}&ethereum=0x[0-9a-fA-F]{40}$/
    );
    expect(screen.getByTestId("l1-vote-blocked").textContent).toMatch(
      /before the snapshot/
    );
  });

  it("points at the RPC settings when Arbitrum One can't serve the snapshot's block", async () => {
    chain.blocker = {
      code: "L2_UNREADABLE",
      l2Block: BigInt(5000),
      detail: "missing trie node",
    };
    renderPanel();
    fireEvent.click(await screen.findByText("Open RPC settings"));
    expect(mocks.openSettings).toHaveBeenCalledWith("rpc");
    expect(screen.getByTestId("l1-vote-blocked").textContent).toMatch(
      /archive node.*missing trie node/
    );
  });

  it("stops polling once a ready vote has archive proofs to build, but keeps polling a blocker", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPanel();
      await screen.findByTestId("l1-vote-submit");
      const afterFirst = mocks.readLaterVote.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.readLaterVote.mock.calls.length).toBe(afterFirst);

      cleanup();
      mocks.readLaterVote.mockClear();
      chain.blocker = { code: "NOT_LOCKED" };
      renderPanel();
      await screen.findByTestId("l1-vote-blocked");
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.readLaterVote.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads again as soon as the Arbitrum RPC changes", async () => {
    chain.blocker = {
      code: "L2_UNREADABLE",
      l2Block: BigInt(5000),
      detail: "missing trie node",
    };
    const { rerenderPanel } = renderPanel();
    await screen.findByText("Open RPC settings");
    chain.blocker = null;
    mocks.l2Rpc = "https://archive.example";
    rerenderPanel();
    // Well inside the 15 s poll: the new RPC's read replaces the cached failure.
    expect(
      await screen.findByTestId("l1-vote-submit", {}, { timeout: 2_000 })
    ).toBeTruthy();
  });

  it("stops a run the chain blocks partway, and sends nothing more", async () => {
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      const receipt = mine(hash);
      chain.blocker = { code: "CLOSED", state: "Defeated" };
      return receipt;
    });
    renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "This proposal was defeated.",
        expect.anything()
      )
    );
    expect(sends()).toHaveLength(1);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("disables voting on a page whose governor isn't the pinned one", async () => {
    renderPanel({ governorAddress: addr(0xbad) });
    expect((await screen.findByTestId("l1-vote-stopped")).textContent).toMatch(
      /not the L1 voting governor/
    );
    expect(mocks.readLaterVote).not.toHaveBeenCalled();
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
    Object.assign(voterState(VOTER), { votesProven: true, registered: true });
  });

  it("waits again on the same hash after a receipt wait times out", async () => {
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    renderPanel();
    await voteWhenReady();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    const claimHash = [...chain.sent.keys()][0];
    const waited = mocks.waitForTransactionReceipt.mock.calls.map(
      ([args]) => args.hash
    );
    expect(waited.filter((h) => h === claimHash)).toHaveLength(2);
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

    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mocks.waitForTransactionReceipt.mock.calls[1][0].hash).toBe(
      inFlight
    );
  });

  it("reads again when a read predates the block its last step was mined in", async () => {
    // The RPC lags one block behind the claim's receipt, once.
    let lagged = false;
    mocks.readLaterVote.mockImplementation(
      async (
        _deps: unknown,
        input: { delegate: Address; l1Voter: Address }
      ) => {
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
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 5_000 });
    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
  });

  it("never sends a mined step again, even when the RPC stays behind past its retries", async () => {
    // After the L1 claim mines, the next four reads still predate it: more than one fresh()
    // gives up on, so the run sees the claim listed as missing once more.
    let before: LaterVote | null = null;
    let lagging = 4;
    mocks.readLaterVote.mockImplementation(
      async (
        _deps: unknown,
        input: { delegate: Address; l1Voter: Address }
      ) => {
        const vote = readVote(input.delegate, input.l1Voter);
        if (sends().length === 0) before = vote;
        else if (lagging > 0 && before) {
          lagging--;
          return { ...before, head: chain.head - BigInt(1) };
        }
        return vote;
      }
    );
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 15_000 });
    const data = sends().map((s) => s.data);
    expect(new Set(data).size).toBe(data.length);
    expect(sends().map((s) => s.to)).toEqual([deployment.l1DelegateMapping]);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("doesn't call a vote cancelled in the wallet recorded", async () => {
    // The wallet replaces the vote with a 0-value self-send; viem resolves with that receipt.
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
        const cancel = keccak256(toHex("cancel"));
        onReplaced?.({
          reason: "cancelled",
          transactionReceipt: { transactionHash: cancel },
        });
        chain.head += BigInt(1);
        return { status: "success" as const, blockNumber: chain.head };
      }
    );
    renderPanel();
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "The transaction was cancelled in your wallet.",
        expect.anything()
      )
    );
    expect(screen.queryByTestId("l1-vote-done")).toBeNull();
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("follows a vote the wallet sped up to its new hash", async () => {
    const sped = keccak256(toHex("sped up"));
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
        const receipt = mine(hash);
        if (isAddressEqual(chain.sent.get(hash)!.to, deployment.governor))
          onReplaced?.({
            reason: "repriced",
            transactionReceipt: { transactionHash: sped },
          });
        return receipt;
      }
    );
    renderPanel();
    await voteWhenReady();
    const done = await screen.findByTestId("l1-vote-done");
    expect(done.innerHTML).toContain(sped);
  });

  it("goes on when a step fails because another account already did it", async () => {
    Object.assign(voterState(VOTER), { votesProven: false });
    // The proof transaction reverts: someone proved the same votes first.
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      mine(hash);
      return { status: "reverted" as const, blockNumber: chain.head };
    });
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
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
      renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-done");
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
      renderPanel();
      await voteWhenReady();
      await waitFor(() =>
        expect(mocks.toast.error).toHaveBeenCalledWith(
          "The transaction failed on Ethereum.",
          expect.anything()
        )
      );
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
      renderPanel();
      await voteWhenReady();
      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
      expect(sends().map((s) => s.to)).toEqual([deployment.multicall3]);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    });
  });

  it("keeps the page up when the panel fails to render", async () => {
    mocks.readContract.mockResolvedValue("not an address");
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderPanel();
    await screen.findByTestId("l1-vote-panel-error");
  });
});
