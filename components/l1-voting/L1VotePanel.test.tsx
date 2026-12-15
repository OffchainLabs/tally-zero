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
  createPublicClient: () => ({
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
  // A signing link waits for the delegate to tick that the voter is theirs.
  const check = screen.queryByTestId(
    "l1-vote-authorize-confirm"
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
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.readCurrentVotes.mockResolvedValue(
    BigInt(2500) * BigInt(10) ** BigInt(18)
  );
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
  it("says who votes, with what power, and every step of the spec before anything is sent", async () => {
    renderPanel();
    expect((await screen.findByTestId("l1-vote-power")).textContent).toBe(
      "1,000 ARB"
    );
    const route = screen.getByTestId("l1-vote-as-route");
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
      /^Voting walletEthereumConnected walletVoting power fromArbitrum OneConnected wallet·1,000 ARBChangeCounted at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses$/i
    );
    const steps = [
      ...screen.getByTestId("l1-vote-steps").querySelectorAll("li"),
    ].map((li) => [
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

  it("still lists a step someone else already did, as already proven for this proposal", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    voterState(VOTER).votesProven = true;
    renderPanel();
    const votes = await screen.findByText(
      /Prove the voting power delegated to this address/
    );
    const row = votes.closest("li")!;
    expect(row.getAttribute("data-status")).toBe("before");
    expect(row.textContent).toMatch(/Already proven for this proposal/);
    fireEvent.click(screen.getByTestId("l1-vote-step-calls-votes"));
    const info = await screen.findByTestId("l1-vote-step-calls-votes-content");
    expect(info.textContent).toMatch(/L2StateMirror\.proveVotes/);
    expect(info.textContent).toMatch(/AlreadyProven/);
    // The signed claim alone is left for the proofs transaction.
    expect(
      screen
        .getByTestId("l1-vote-steps")
        .querySelector('li[data-kind="address"]')?.textContent
    ).toMatch(/Sign a free message, then 1 transaction/);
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

  it("hides the power line once the vote is sent, even while the RPC still reads it as ready", async () => {
    // An RPC that hasn't seen the vote yet: every read still says ready.
    mocks.readLaterVote.mockImplementation(
      async (
        _deps: unknown,
        input: { delegate: Address; l1Voter: Address }
      ) => {
        const v = voterState(input.l1Voter);
        const voted = v.voted;
        v.voted = false;
        try {
          return readVote(input.delegate, input.l1Voter);
        } finally {
          v.voted = voted;
        }
      }
    );
    renderPanel();
    expect((await screen.findByTestId("l1-vote-power")).textContent).toBe(
      "1,000 ARB"
    );
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.readLaterVote).toHaveLastResolvedWith(
      expect.objectContaining({ status: "ready" })
    );
    expect(screen.queryByTestId("l1-vote-power")).toBeNull();
  });

  it("shows no contract-call info unless its feature flag is on", async () => {
    for (const value of [undefined, "false"]) {
      mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = value;
      renderPanel();
      await screen.findByTestId("l1-vote-power");
      expect(
        screen.getByTestId("l1-vote-steps").querySelectorAll("li")
      ).toHaveLength(4);
      expect(
        screen.queryAllByTestId(
          /^l1-vote-step-calls-(votes|address|claim|vote)$/
        )
      ).toHaveLength(0);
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
    const votes = await calls("votes");
    expect(votes.calls).toEqual(["L2StateMirror.proveVotes"]);
    expect(votes.text).toMatch(/Multicall3\.aggregate3/);
    const address = await calls("address");
    expect(address.calls).toEqual([
      "ClaimL1Address (EIP-712 signature, no transaction)",
      "L2StateMirror.claimL1AddressBySig",
    ]);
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
    expect([...votes.calls, address.calls[1]]).toEqual(
      args[0].map(
        (c) =>
          `L2StateMirror.${
            decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
              .functionName
          }`
      )
    );
  });

  it("names the mapping-root proof the same as the call the run sends", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
    // The delegate's Arbitrum One claim names this address, and the mapping root isn't proven yet.
    Object.assign(voterState(VOTER), { signs: false, claimedOnL1: VOTER });
    mocks.readLaterVote.mockImplementation(
      async (
        _deps: unknown,
        input: { delegate: Address; l1Voter: Address }
      ) => {
        const v = readVote(input.delegate, input.l1Voter);
        if (v.status !== "ready" || v.addressProven) return v;
        const root = {
          kind: "delegateMappingRoot" as const,
          callData: encodeFunctionData({
            abi: L2StateMirrorAbi,
            functionName: "proveDelegateMappingStorageRoot",
            args: [ASSERTION, ["0x04"]],
          }),
        };
        // readLaterVote's order: votes, the mapping root, then the address.
        return {
          ...v,
          proofCalls: [
            ...v.proofCalls.slice(0, -1),
            root,
            ...v.proofCalls.slice(-1),
          ],
        };
      }
    );
    renderPanel();
    const calls = async (kind: string) => {
      fireEvent.click(await screen.findByTestId(`l1-vote-step-calls-${kind}`));
      const content = await screen.findByTestId(
        `l1-vote-step-calls-${kind}-content`
      );
      return [...content.querySelectorAll("li")].map((li) => li.textContent);
    };
    const votes = await calls("votes");
    const address = await calls("address");
    expect(address).toEqual([
      "L2StateMirror.proveDelegateMappingStorageRoot",
      "L2StateMirror.proveL1Address",
    ]);

    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");
    const { args } = decodeFunctionData({
      abi: multicall3Abi,
      data: sends()[0]!.data,
    });
    expect([...votes, ...address]).toEqual(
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
    fireEvent.click(await screen.findByTestId("l1-vote-step-calls-address"));
    const content = await screen.findByTestId(
      "l1-vote-step-calls-address-content"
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
  it("links addresses to Etherscan and Arbiscan on the local chains too", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    renderPanel();
    expect(
      [
        ...(await screen.findByTestId("l1-vote-as-route")).querySelectorAll(
          "a[target=_blank]"
        ),
      ].map((a) => a.getAttribute("href"))
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${VOTER}`,
    ]);
  });

  it("votes for the delegate this address claimed on Ethereum", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(VOTER);
    voterState(VOTER).signs = false;
    renderPanel();
    await screen.findByTestId("l1-vote-power");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereumConnected walletVoting power fromArbitrum One0x00000000000000000000000000000000000000d1·1,000 ARBChange pairingCounted at/i
    );
    // The Ethereum voter links to Etherscan, the Arbitrum One delegate to Arbiscan.
    expect(
      [
        ...screen
          .getByTestId("l1-vote-as-route")
          .querySelectorAll("a[target=_blank]"),
      ].map((a) => a.getAttribute("href"))
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${DELEGATE}`,
    ]);
    // Already linked: no picking or suggestions here, only a way to the registration page.
    expect(screen.queryByTestId("l1-vote-change")).toBeNull();
    expect(
      screen.getByTestId("l1-vote-change-delegate").getAttribute("href")
    ).toBe(`/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`);
    expect(screen.queryByTestId("l1-vote-delegate-input")).toBeNull();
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
    fireEvent.click(await screen.findByTestId("l1-vote-change"));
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
    expect(notice.textContent).toMatch(
      /A new pairing takes about 7 days to count on Ethereum\./
    );
    expect(screen.getByTestId("l1-vote-fix-link").getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(screen.getByTestId("l1-vote-as").getAttribute("data-linked")).toBe(
      "broken"
    );
    expect(screen.queryByTestId("l1-vote-change")).toBeNull();
    // The warning's own link is the only way to the pairing page.
    expect(screen.queryByTestId("l1-vote-change-delegate")).toBeNull();
  });

  it("flags a linked contract delegate that never named this address on Arbitrum One", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Code.mockResolvedValue("0x6080604052");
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
    expect(
      (await screen.findByTestId("l1-vote-as-route")).getAttribute("data-same")
    ).toBe("true");
    await screen.findByTestId("l1-vote-submit");
    expect(screen.queryByTestId("l1-vote-suggested")).toBeNull();
    expect(screen.queryByTestId("l1-vote-change")).toBeNull();
    expect(
      screen.getByTestId("l1-vote-change-delegate").getAttribute("href")
    ).toBe(`/delegates/l1-registration?arbitrum=${VOTER}&ethereum=${VOTER}`);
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

    fireEvent.click(screen.getByTestId("l1-vote-change"));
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
    fireEvent.click(await screen.findByTestId("l1-vote-change"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: "0x1234" },
    });
    expect(screen.getByTestId("l1-vote-delegate-invalid")).toBeTruthy();
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    expect(screen.queryByTestId("l1-vote-delegate-invalid")).toBeNull();
    // Pairing itself starts on Arbitrum One, on the registration page.
    expect(screen.getByTestId("l1-vote-options").textContent).toMatch(
      /Pairing starts on Arbitrum One and takes about 7 days to count on Ethereum\./
    );
    expect(
      screen.getByTestId("l1-vote-start-pairing").getAttribute("href")
    ).toBe("/delegates/l1-registration");
  });

  it.each([
    ["a one-character typo", "0x52908400098527886E0F7030069857D2E4169EE8"],
    ["one letter's case changed", "0x52908400098527886e0F7030069857D2E4169EE7"],
  ])(
    "says a typed address with %s doesn't match its checksum, and holds the vote",
    async (_, typed) => {
      renderPanel();
      const button = (await screen.findByTestId(
        "l1-vote-submit"
      )) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(screen.getByTestId("l1-vote-change"));
      fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
        target: { value: typed },
      });
      expect(screen.getByTestId("l1-vote-delegate-invalid").textContent).toBe(
        "This address doesn't match its checksum. Check it for a typo."
      );
      // The read stays on the connected address, so its own vote must not go out instead.
      expect(
        (screen.getByTestId("l1-vote-submit") as HTMLButtonElement).disabled
      ).toBe(true);
      // With the box closed, the vote is for the votes the header names again.
      fireEvent.click(screen.getByTestId("l1-vote-change"));
      await waitFor(() =>
        expect(
          (screen.getByTestId("l1-vote-submit") as HTMLButtonElement).disabled
        ).toBe(false)
      );
    }
  );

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
      expect(screen.queryByTestId("l1-vote-power")).toBeNull();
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
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l2Code.mockImplementation(async (a: Address) =>
      isAddressEqual(a, DELEGATE) ? CONTRACT_CODE : "0x"
    );
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-change"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    const link = (await screen.findByText(
      "Finish pairing"
    )) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      `/delegates/l1-registration?arbitrum=${DELEGATE}&ethereum=${VOTER}`
    );
    expect(screen.getByTestId("l1-vote-blocked").textContent).toMatch(
      /by this proposal's snapshot counts for it\. A pairing takes about 7 days to count on Ethereum, so one made now applies to later proposals\./
    );
    // The delegate's power stands, but no pairing made now lets any wallet use it here.
    expect(screen.getByTestId("l1-vote-power").textContent).toBe("1,000 ARB");
    expect(screen.getByTestId("l1-vote-power-at").textContent).toMatch(
      /^Voting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. No Ethereum wallet can vote with it on this proposal\.$/
    );
  });

  it("names the wallet a contract delegate named at the snapshot as the only one that can use its power", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: OTHER_ACCOUNT,
      claimedNow: OTHER_ACCOUNT,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l2Code.mockImplementation(async (a: Address) =>
      isAddressEqual(a, DELEGATE) ? CONTRACT_CODE : "0x"
    );
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-change"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    await screen.findByText("Finish pairing");
    expect(screen.getByTestId("l1-vote-power").textContent).toBe("1,000 ARB");
    expect(screen.getByTestId("l1-vote-power-at").textContent).toMatch(
      /^Voting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. Only 0x0000\.\.\.00b2 can vote with it on this proposal\.$/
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

  it.each([
    [{ code: "ALREADY_VOTED" }, false],
    [{ code: "OTHER_L1_ADDRESS", registered: OTHER_ACCOUNT }, false],
    [{ code: "NO_VOTING_POWER", l2Block: BigInt(5000) }, false],
    [
      {
        code: "NEEDS_L2_CLAIM",
        claimed: null,
        claimedNow: null,
        delegateIsContract: true,
        votingPower: POWER,
        l2Block: BigInt(5000),
      },
      false,
    ],
    [
      {
        code: "NEEDS_L2_CLAIM",
        claimed: null,
        claimedNow: null,
        delegateIsContract: false,
        votingPower: POWER,
        l2Block: BigInt(5000),
      },
      true,
    ],
    [{ code: "L2_UNREADABLE", l2Block: BigInt(5000), detail: "timeout" }, true],
    [{ code: "CLOSED", state: "Defeated" }, true],
  ] as [LaterVoteBlocker, boolean][])(
    "%o: polls again only if the chain can still change it (%s)",
    async (blocker, polls) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        chain.blocker = blocker;
        renderPanel();
        await screen.findByTestId("l1-vote-blocked");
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

const CONTRACT_CODE = "0x6080604052" as Hex;

describe("an EOA delegate voting from another Ethereum address", () => {
  it("tells the voter the delegate has to sign, and sends nothing", async () => {
    // Paired on Ethereum with DELEGATE, an EOA that never named VOTER on Arbitrum One.
    mocks.readContract.mockResolvedValue(DELEGATE);
    window.history.replaceState(null, "", "/proposal/7?govId=keep");
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-needs-delegate");
    expect(notice.textContent).toMatch(
      /0x0000\.\.\.00d1 has to sign for this address/i
    );
    expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
    expect(screen.getByTestId("l1-vote-power").textContent).toBe("1,000 ARB");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /Voting power fromArbitrum One0x00000000000000000000000000000000000000d1·1,000 ARB/i
    );
    // The flow, in order, with the voter's step first.
    const steps = [
      ...screen.getByTestId("l1-vote-signing-steps").querySelectorAll("li"),
    ];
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
    expect(
      screen.getByTestId("l1-vote-signing-steps").parentElement!.textContent
    ).toMatch(/That takes about 7 days to count on Ethereum\./);
    // Linked on Ethereum to an EOA that names nobody on Arbitrum One: supported, not broken.
    const signingNotice = (await screen.findByTestId("l1-vote-link-signing"))
      .textContent;
    expect(signingNotice).toMatch(
      /0x0000\.\.\.00d1 signs for this address on each proposal/i
    );
    expect(signingNotice).toMatch(
      /That takes about 7 days to count on Ethereum\./
    );
    expect(screen.queryByTestId("l1-vote-link-broken")).toBeNull();
    // The delegate signs first, from a link the voter sends it.
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    fireEvent.click(screen.getByTestId("l1-vote-copy-sign-link"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const link = new URL(writeText.mock.calls[0]![0] as string);
    expect(link.searchParams.get("l1SignFor")).toBe(VOTER);
    expect(link.searchParams.get("l1Delegate")).toBe(DELEGATE);
    expect(link.searchParams.get("govId")).toBe("keep");
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
  });

  it("keeps reading while it waits for the delegate, and moves on once it has signed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.readContract.mockResolvedValue(DELEGATE);
      renderPanel();
      await screen.findByTestId("l1-vote-needs-delegate");
      // The delegate signs and proves for this address elsewhere.
      Object.assign(voterState(VOTER), { votesProven: true, registered: true });
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() =>
        expect(screen.queryByTestId("l1-vote-needs-delegate")).toBeNull()
      );
      const rows = [
        ...screen.getByTestId("l1-vote-steps").querySelectorAll("li"),
      ].map((li) => li.getAttribute("data-status"));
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
    const notice = await screen.findByTestId("l1-vote-needs-delegate");
    // No promise about the next proposal: a pairing counts only for snapshots after its wait.
    await waitFor(() =>
      expect(
        [...notice.querySelectorAll("p")].map((p) => p.textContent)
      ).toContain(
        "0x0000...00D1 named this address on Arbitrum One too late for this proposal's snapshot, so for this one it signs a free message instead. Here is how:"
      )
    );
    expect(notice.textContent).not.toMatch(/hasn't named this address/);
    expect(notice.textContent).not.toMatch(/To skip this on future proposals/);
    expect(screen.queryByText("Pair on Arbitrum One")).toBeNull();
    // Still the signing link for this proposal.
    expect(screen.getByTestId("l1-vote-copy-sign-link")).toBeTruthy();
  });

  it("says a broken link still works while the EOA delegate signs for this address", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-link-broken")).textContent
    ).toMatch(
      /0x0000\.\.\.00d1 has to sign for this address on each proposal/i
    );
  });

  it("lets the delegate sign and prove for another address, then stops before pairing and voting", async () => {
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
      mine(hash, OTHER_ACCOUNT)
    );
    // VOTER is the EOA delegate here, opening the link OTHER_ACCOUNT sent it.
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
    );
    renderPanel();

    const authorizeAs = await screen.findByTestId("l1-vote-authorize-as");
    await waitFor(() =>
      expect(authorizeAs.textContent).toMatch(
        /Let 0x00000000000000000000000000000000000000b2 vote with your voting power \(1,000 ARB\) on this proposal/
      )
    );
    const signingSteps = [
      ...screen.getByTestId("l1-vote-signing-steps").querySelectorAll("li"),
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
      /Once you have, only 0x00000000000000000000000000000000000000b2 can vote with this voting power on this proposal, and on any other proposal that reads the same Arbitrum One snapshot\. That can't be undone\./
    );
    expect(signingSteps[2]!.textContent).toMatch(
      /^30x0000\.\.\.00b2 opens this proposal from this link, pairs/i
    );
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: VOTER, l1Voter: OTHER_ACCOUNT })
      )
    );
    const submit = await screen.findByTestId("l1-vote-submit");
    await waitFor(() =>
      expect(submit.textContent).toBe("Sign and submit for 0x0000...00b2")
    );
    expect(
      [...screen.getByTestId("l1-vote-steps").querySelectorAll("li")].map(
        (li) => li.getAttribute("data-kind")
      )
    ).toEqual(["votes", "address"]);
    expect(screen.getByTestId("l1-vote-count").textContent).toBe(
      "1 signature and 1 transaction"
    );
    expect(screen.queryByTestId("l1-vote-support-for")).toBeNull();
    // With no header on this screen, this line is the only power figure.
    const power = screen.getByTestId("l1-vote-power");
    expect(power.textContent).toBe("1,000 ARB");
    expect(power.parentElement!.textContent).toBe(
      "Your voting power: 1,000 ARB"
    );
    expect(screen.getByTestId("l1-vote-power-at").textContent).toMatch(
      /^Counted at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses$/
    );

    // Signing waits for the delegate to tick that the voter, printed in full, is theirs.
    expect(screen.getByTestId("l1-vote-authorize-check").textContent).toBe(
      `Only sign if ${OTHER_ACCOUNT} is your own Ethereum wallet, or you confirmed it with its owner yourself. Being sent this link doesn't show who controls it.It's my Ethereum wallet, or I confirmed it with its owner`
    );
    const button = submit as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("l1-vote-authorize-confirm"));
    await waitFor(() => expect(button.disabled).toBe(false));

    await voteWhenReady();
    expect(
      (await screen.findByTestId("l1-vote-authorized")).textContent
    ).toMatch(
      /Done\. 0x0000\.\.\.00b2 can now vote with your voting power \(1,000 ARB\) on this proposal\./
    );
    expect(screen.queryByTestId("l1-vote-authorize-check")).toBeNull();
    // Opened without the link, the voter's panel doesn't know this delegate.
    expect(screen.getByTestId("l1-vote-authorized").textContent).toMatch(
      /Tell 0x0000\.\.\.00b2 to open this proposal from this same signing link: its panel then shows step 3, pairing \(once\) and voting, ready to go\./
    );
    // Step 3 is the voter's: it is due, not done.
    expect(
      [
        ...screen.getByTestId("l1-vote-signing-steps").querySelectorAll("li"),
      ].map((li) => li.getAttribute("data-state"))
    ).toEqual(["done", "done", "now"]);
    expect(screen.queryByTestId("l1-vote-power")).toBeNull();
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
    expect(bySig.args?.[1]).toBe(VOTER);
    expect(bySig.args?.[2]).toBe(OTHER_ACCOUNT);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("shows the delegate's part as done after a reload, from the chain", async () => {
    Object.assign(voterState(OTHER_ACCOUNT), {
      votesProven: true,
      registered: true,
    });
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
    );
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-authorized")).textContent
    ).toMatch(
      /Done\. 0x0000\.\.\.00b2 can now vote with your voting power \(1,000 ARB\) on this proposal\./
    );
    expect(
      [
        ...screen.getByTestId("l1-vote-signing-steps").querySelectorAll("li"),
      ].map((li) => li.getAttribute("data-state"))
    ).toEqual(["done", "done", "now"]);
    expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
    // The done message names the power; the power line above it is gone.
    expect(screen.queryByTestId("l1-vote-power")).toBeNull();
  });

  it("shows every step as behind it once the link's voter has voted", async () => {
    voterState(OTHER_ACCOUNT).voted = true;
    // It names another address now: no warning about signing, since nothing is left to sign.
    mocks.l2Claimed.mockResolvedValue(addr(0xe1));
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
    );
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-blocked")).getAttribute("data-code")
    ).toBe("ALREADY_VOTED");
    await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(VOTER));
    await act(async () => {});
    expect(
      [
        ...screen.getByTestId("l1-vote-signing-steps").querySelectorAll("li"),
      ].map((li) => li.getAttribute("data-state"))
    ).toEqual(["done", "done", "done"]);
    expect(screen.queryByTestId("l1-vote-sign-overrides")).toBeNull();
    expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
  });

  describe("when the delegate names another Ethereum address on Arbitrum One now", () => {
    const NAMED = addr(0xe1);
    const openLink = () =>
      window.history.replaceState(
        null,
        "",
        `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
      );
    // The pairing read has answered once the step list shows the button.
    const settled = async () => {
      await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalledWith(VOTER));
      await screen.findByTestId("l1-vote-authorize-as");
      await act(async () => {});
    };

    it("warns that signing lets the link's address vote, not the one it names", async () => {
      mocks.l2Claimed.mockResolvedValue(NAMED);
      openLink();
      renderPanel();
      const warning = await screen.findByTestId("l1-vote-sign-overrides");
      expect(warning.textContent).toBe(
        "On Arbitrum One you name 0x0000...00e1 as your Ethereum address now. Signing lets 0x00000000000000000000000000000000000000b2 vote instead of 0x0000...00e1 on this proposal, and on any other proposal that reads the same Arbitrum One snapshot."
      );
      expect(
        [...warning.querySelectorAll("a")].map((a) => a.getAttribute("title"))
      ).toEqual([NAMED, OTHER_ACCOUNT, NAMED]);
      // With step 2, where the cost of signing is stated.
      expect(warning.closest("li")?.getAttribute("data-state")).toBe("now");
    });

    it.each([
      ["names nobody", zeroAddress],
      ["names the link's address", OTHER_ACCOUNT],
    ])("says nothing when it %s", async (_, named) => {
      mocks.l2Claimed.mockResolvedValue(named);
      openLink();
      renderPanel();
      await settled();
      expect(screen.queryByTestId("l1-vote-sign-overrides")).toBeNull();
    });

    it("says nothing while today's pairing can't be read", async () => {
      mocks.l2Claimed.mockRejectedValue(new Error("rpc down"));
      openLink();
      renderPanel();
      await settled();
      expect(screen.queryByTestId("l1-vote-sign-overrides")).toBeNull();
    });

    it("drops it once the delegate's part is done", async () => {
      mocks.l2Claimed.mockResolvedValue(NAMED);
      Object.assign(voterState(OTHER_ACCOUNT), {
        votesProven: true,
        registered: true,
      });
      openLink();
      renderPanel();
      await screen.findByTestId("l1-vote-authorized");
      await settled();
      expect(screen.queryByTestId("l1-vote-sign-overrides")).toBeNull();
    });
  });

  it("signs for its own Arbitrum One votes even when paired on Ethereum with another delegate", async () => {
    mocks.readContract.mockResolvedValue(DELEGATE);
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
    );
    renderPanel();
    await screen.findByTestId("l1-vote-authorize-as");
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: VOTER, l1Voter: OTHER_ACCOUNT })
      )
    );
    expect(
      mocks.readLaterVote.mock.calls.every(([, i]) => i.delegate === VOTER)
    ).toBe(true);
  });

  it("keeps the link's delegate for a voter that opens its own link before pairing on Ethereum", async () => {
    // The delegate has signed and proven for VOTER; VOTER names nobody on Ethereum yet.
    Object.assign(voterState(VOTER), { votesProven: true, registered: true });
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${VOTER}&l1Delegate=${DELEGATE}`
    );
    renderPanel();
    // The connected wallet votes, with the link's delegate's voting power.
    const route = within(await screen.findByTestId("l1-vote-as")).getByTestId(
      "l1-vote-as-route"
    );
    expect(route.textContent).toMatch(
      /^Voting walletEthereumConnected walletVoting power fromArbitrum One0x00000000000000000000000000000000000000d1(·.+ ARB( now)?)?Change/i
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
        [...screen.getByTestId("l1-vote-steps").querySelectorAll("li")].map(
          (li) => li.getAttribute("data-status")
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
    fireEvent.click(screen.getByTestId("l1-vote-change"));
    fireEvent.click(screen.getByTestId("l1-vote-use-own"));
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: VOTER, l1Voter: VOTER })
      )
    );
  });

  it("says whose signing link it is when another wallet opens it", async () => {
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${DELEGATE}`
    );
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-sign-link-other")).textContent
    ).toMatch(/Connect 0x0000\.\.\.00d1 to sign/i);
    expect(screen.queryByTestId("l1-vote-authorize-as")).toBeNull();
    // Its own vote is unaffected.
    expect(await screen.findByTestId("l1-vote-submit")).toBeTruthy();
  });

  it("cancels signing for another address and votes as itself", async () => {
    window.history.replaceState(
      null,
      "",
      `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
    );
    renderPanel();
    fireEvent.click(await screen.findByTestId("l1-vote-authorize-cancel"));
    expect(screen.queryByTestId("l1-vote-authorize-as")).toBeNull();
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: VOTER, l1Voter: VOTER })
      )
    );
  });
});

describe("before the snapshot locks", () => {
  it.each([
    [
      "an EOA voting from itself",
      "0x",
      null,
      "ok",
      /signs a free message when you vote/,
    ],
    [
      "a contract that names this address",
      CONTRACT_CODE,
      VOTER,
      "ok",
      /^On Arbitrum One, 0x0000\.\.\.00d1 names this address as its Ethereum address now\. This proposal's snapshot decides: a pairing takes about 7 days to count on Ethereum, so a newer one applies to later proposals\.$/i,
    ],
    [
      "a contract that hasn't named it",
      CONTRACT_CODE,
      null,
      "warn",
      /is a contract, so it can't sign.*A pairing takes about 7 days to count on Ethereum \(up to 14 if confirmation is delayed\)\. Pair within 3 days of this proposal's creation/,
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
        fireEvent.click(await screen.findByTestId("l1-vote-change"));
        fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
          target: { value: DELEGATE },
        });
      }
      const readiness = await screen.findByTestId("l1-vote-readiness");
      expect(readiness.getAttribute("data-tone")).toBe(tone);
      expect(readiness.textContent).toMatch(text);
      expect(!!screen.queryByText("Pair on Arbitrum One")).toBe(
        tone === "warn"
      );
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
      const preview = await screen.findByTestId("l1-vote-power-now");
      expect(preview.textContent).toBe("2,500 ARB now");
      expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
        /Voting power fromArbitrum OneConnected wallet·2,500 ARB now/i
      );
      expect(screen.getByTestId("l1-vote-power-now-note").textContent).toMatch(
        /This number can change before you vote\. This proposal counts voting power at an Arbitrum One block from about 7 days before its snapshot\. The first vote fixes that block, and this panel then shows the power that counts\./
      );
      expect(mocks.readCurrentVotes).toHaveBeenCalledWith(
        expect.objectContaining({ deployment }),
        VOTER
      );
      expect(screen.queryByTestId("l1-vote-power")).toBeNull();
    }
  );

  it("previews the power of the delegate the voter picked", async () => {
    chain.blocker = { code: "NOT_LOCKED" };
    renderPanel();
    await screen.findByTestId("l1-vote-power-now");
    fireEvent.click(screen.getByTestId("l1-vote-change"));
    fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
      target: { value: DELEGATE },
    });
    await waitFor(() =>
      expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
        /Arbitrum One0x00000000000000000000000000000000000000d1·2,500 ARB now/i
      )
    );
    expect(mocks.readCurrentVotes).toHaveBeenLastCalledWith(
      expect.anything(),
      DELEGATE
    );
  });

  it("reads the preview again while the panel stays open, and stops once the snapshot's power shows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      chain.blocker = { code: "NOT_LOCKED" };
      renderPanel();
      expect((await screen.findByTestId("l1-vote-power-now")).textContent).toBe(
        "2,500 ARB now"
      );
      mocks.readCurrentVotes.mockResolvedValue(
        BigInt(500) * BigInt(10) ** BigInt(18)
      );
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByTestId("l1-vote-power-now").textContent).toBe(
        "500 ARB now"
      );

      // The first vote fixes the snapshot: the counted power replaces the preview, which stops.
      chain.blocker = null;
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      await screen.findByTestId("l1-vote-power");
      const reads = mocks.readCurrentVotes.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
      expect(mocks.readCurrentVotes.mock.calls.length).toBe(reads);
      expect(screen.queryByTestId("l1-vote-power-now")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the preview out when Arbitrum One can't be read, and keeps the rest", async () => {
    chain.blocker = { code: "NOT_LOCKED" };
    mocks.readCurrentVotes.mockRejectedValue(new Error("rate limited"));
    renderPanel();
    await screen.findByTestId("l1-vote-readiness");
    await waitFor(
      () => expect(mocks.readCurrentVotes).toHaveBeenCalledTimes(2),
      { timeout: 3_000 }
    );
    expect(screen.queryByTestId("l1-vote-power-now")).toBeNull();
    expect(screen.getByTestId("l1-vote-blocked").textContent).toMatch(
      /Waiting for the first vote/
    );
  });

  it("says nothing about readiness once voting has closed", async () => {
    chain.blocker = { code: "CLOSED", state: "Defeated" };
    mocks.l2Code.mockResolvedValue(CONTRACT_CODE);
    renderPanel();
    await screen.findByTestId("l1-vote-blocked");
    expect(screen.queryByTestId("l1-vote-readiness")).toBeNull();
  });
});

describe("an address that is a contract (a Safe) on Arbitrum One", () => {
  beforeEach(() => {
    mocks.l2Code.mockImplementation(async (a: Address) =>
      isAddressEqual(a, VOTER) ? CONTRACT_CODE : "0x"
    );
  });

  it("doesn't offer its own votes: the wallet it names votes for it", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: OTHER_ACCOUNT,
      claimedNow: OTHER_ACCOUNT,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
    // The same rows as any voter: the wallet it names votes, with the Safe's votes and power.
    await screen.findByTestId("l1-vote-power");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereum0x00000000000000000000000000000000000000b2Voting power fromArbitrum OneConnected wallet·1,000 ARBChange pairingCounted at Arbitrum One block 5,000/i
    );
    expect(notice.textContent).toMatch(
      /Connect 0x0000\.\.\.00b2 to voteA contract wallet like a Safe exists only on Arbitrum One, so its votes are cast from the Ethereum wallet it names\. A change takes about 7 days to count\.$/i
    );
    expect(
      screen.getByTestId("l1-vote-arbitrum-contract-pair").textContent
    ).toBe("Change pairing");
    expect(
      screen.getByTestId("l1-vote-arbitrum-contract-pair").getAttribute("href")
    ).toBe("/delegates/l1-registration");
    // No own-votes header with its Change, and no blocker saying the same thing again.
    expect(screen.queryByTestId("l1-vote-as")).toBeNull();
    expect(screen.queryByTestId("l1-vote-change")).toBeNull();
    expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
  });

  it("points a contract that names nobody at pairing on Arbitrum One", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet/
    );
    expect(notice.textContent).toMatch(
      /No Ethereum wallet was paired in time for this proposal's snapshotA contract wallet like a Safe exists only on Arbitrum One, so it votes through an Ethereum wallet it names there\. A pairing takes about 7 days to count on Ethereum, so one made now applies to later proposals\.Pair on Arbitrum One$/
    );
    expect(
      screen.getByTestId("l1-vote-arbitrum-contract-pair").textContent
    ).toBe("Pair on Arbitrum One");
  });

  it("names no voting wallet for a locked proposal when the Safe paired only after its snapshot", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: OTHER_ACCOUNT,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
    await screen.findByTestId("l1-vote-power");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereumNone in time for this proposal's snapshotVoting power fromArbitrum OneConnected wallet·1,000 ARBChange pairingVoting power at Arbitrum One block 5,000( \(.+\))?, the block this proposal's snapshot uses\. No Ethereum wallet can vote with it on this proposal\.$/i
    );
    expect(notice.textContent).toMatch(
      /No Ethereum wallet was paired in time for this proposal's snapshotA contract wallet like a Safe exists only on Arbitrum One, so it votes through an Ethereum wallet it names there\.It names 0x0000\.\.\.00b2 now\. That pairing came too late for this proposal's snapshot, so it applies to later proposals, not this one\.$/
    );
    expect(notice.textContent).not.toMatch(/Connect 0x.* to vote/);
    expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
  });

  it("names the wallet paired at a locked proposal's snapshot, and the one paired since", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: DELEGATE,
      claimedNow: OTHER_ACCOUNT,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
    await screen.findByTestId("l1-vote-power");
    const route = screen.getByTestId("l1-vote-as-route");
    expect(route.textContent).toMatch(
      /^Voting walletEthereum0x00000000000000000000000000000000000000d1Voting power fromArbitrum OneConnected wallet·1,000 ARBChange pairingCounted at Arbitrum One block 5,000/i
    );
    expect(route.querySelector("a[target=_blank]")!.getAttribute("href")).toBe(
      `https://etherscan.io/address/${DELEGATE}`
    );
    expect(notice.textContent).toMatch(
      /Connect 0x0000\.\.\.00d1 to voteA contract wallet like a Safe exists only on Arbitrum One, so its votes are cast from the Ethereum wallet it names\. A change takes about 7 days to count\.It names 0x0000\.\.\.00b2 now\. That pairing came too late for this proposal's snapshot, so it applies to later proposals, not this one\.$/i
    );
  });

  it("names the wallet that proved its pairing for a locked proposal, not the one named since", async () => {
    // The wallet paired at the snapshot has proven it: the read is OTHER_L1_ADDRESS from then on.
    chain.blocker = { code: "OTHER_L1_ADDRESS", registered: DELEGATE };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
    await screen.findByTestId("l1-vote-blocked");
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereum0x00000000000000000000000000000000000000d1Voting power fromArbitrum One/i
    );
    expect(notice.textContent).toMatch(/Connect 0x0000\.\.\.00d1 to vote/i);
    expect(notice.textContent).not.toMatch(/Connect 0x0000\.\.\.00b2/i);
    expect(
      screen.getByTestId("l1-vote-arbitrum-contract-since").textContent
    ).toMatch(/^It names 0x0000\.\.\.00b2 now\./);
    expect(screen.getByTestId("l1-vote-blocked").textContent).toMatch(
      /votes from 0x0000\.\.\.00D1/
    );
  });

  it.each([
    ["has closed", { code: "CLOSED", state: "Defeated" }, /Voting has closed/],
    [
      "had no voting power at the snapshot",
      { code: "NO_VOTING_POWER", l2Block: BigInt(5000) },
      /No voting power for this proposal/,
    ],
  ] as const)(
    "asks no wallet to connect when the proposal %s",
    async (_, blocker, shown) => {
      chain.blocker = blocker;
      mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
      renderPanel();
      const notice = await screen.findByTestId("l1-vote-arbitrum-contract");
      expect(
        (await screen.findByTestId("l1-vote-blocked")).textContent
      ).toMatch(shown);
      expect(notice.textContent).not.toMatch(/to vote/);
    }
  );

  it("before the snapshot, previews the Safe's power and says nothing about pairing this address", async () => {
    chain.blocker = { code: "NOT_LOCKED" };
    mocks.l2Claimed.mockResolvedValue(OTHER_ACCOUNT);
    renderPanel();
    await screen.findByTestId("l1-vote-arbitrum-contract");
    await screen.findByTestId("l1-vote-blocked");
    expect(screen.queryByTestId("l1-vote-readiness")).toBeNull();
    expect((await screen.findByTestId("l1-vote-power-now")).textContent).toBe(
      "2,500 ARB now"
    );
    expect(mocks.readCurrentVotes).toHaveBeenCalledWith(
      expect.anything(),
      VOTER
    );
    expect(screen.queryByTestId("l1-vote-as")).toBeNull();
    // No snapshot yet: the wallet it names now is the one that votes.
    expect(screen.getByTestId("l1-vote-as-route").textContent).toMatch(
      /^Voting walletEthereum0x00000000000000000000000000000000000000b2Voting power fromArbitrum One/i
    );
    expect(screen.getByTestId("l1-vote-arbitrum-contract").textContent).toMatch(
      /Connect 0x0000\.\.\.00b2 to vote/
    );
    expect(screen.queryByTestId("l1-vote-arbitrum-contract-since")).toBeNull();
  });

  it("gives a contract on both chains the usual header, Change and the indexer's suggestions", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE, l1Address: VOTER },
    ]);
    renderPanel();
    const offers = await screen.findAllByTestId("l1-vote-use-suggested");
    expect(offers.map((b) => b.getAttribute("data-delegate"))).toEqual([
      DELEGATE,
    ]);
    expect(screen.getByTestId("l1-vote-as")).toBeTruthy();
    expect(screen.getByTestId("l1-vote-change")).toBeTruthy();
    expect(screen.queryByTestId("l1-vote-arbitrum-contract")).toBeNull();
    const panel = screen.getByTestId("l1-vote-panel").textContent;
    expect(panel).not.toMatch(/exists only on Arbitrum One/);
    expect(panel).not.toMatch(/owners/);

    fireEvent.click(offers[0]!);
    await waitFor(() =>
      expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ delegate: DELEGATE, l1Voter: VOTER })
      )
    );
  });

  it("keeps the notice, without suggestions, for a contract only on Arbitrum One", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.registrations.mockResolvedValue([
      { l2Delegate: DELEGATE, l1Address: VOTER },
    ]);
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-arbitrum-contract")).textContent
    ).toMatch(/A contract wallet like a Safe exists only on Arbitrum One/);
    await waitFor(() => expect(mocks.registrations).toHaveBeenCalled());
    expect(screen.queryByTestId("l1-vote-as")).toBeNull();
    expect(screen.queryByTestId("l1-vote-use-suggested")).toBeNull();
  });

  it("says nothing about where the contract exists until the Ethereum code read settles", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    let settle: (code: Hex) => void = () => {};
    mocks.l1Code.mockReturnValue(new Promise<Hex>((r) => (settle = r)));
    renderPanel();
    await waitFor(() =>
      expect(
        screen.getByTestId("l1-vote-panel").getAttribute("data-state")
      ).toBe("blocked")
    );
    await waitFor(() =>
      expect(screen.queryByTestId("l1-vote-pairing-loading")).toBeNull()
    );
    expect(screen.queryByTestId("l1-vote-arbitrum-contract")).toBeNull();
    expect(screen.queryByTestId("l1-vote-as")).toBeNull();
    // Nor that it should name itself: on Ethereum it may have no code.
    expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
    expect(screen.getByTestId("l1-vote-panel").textContent).not.toMatch(
      /exists only on Arbitrum One|has to name this address/
    );

    await act(async () => settle("0x"));
    expect(
      (await screen.findByTestId("l1-vote-arbitrum-contract")).textContent
    ).toMatch(/exists only on Arbitrum One/);
  });

  it("says so when the Ethereum code read fails, and tries again, without asking it to name itself", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: null,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    mocks.l1Code.mockRejectedValueOnce(new Error("rate limited"));
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-code-error")).textContent
    ).toMatch(
      /Couldn't read whether this address is a contract on Ethereum: rate limited/
    );
    expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
    expect(screen.queryByText("Finish pairing")).toBeNull();
    expect(screen.getByTestId("l1-vote-panel").textContent).not.toMatch(
      /has to name this address/
    );

    fireEvent.click(screen.getByText("Try again"));
    await screen.findByTestId("l1-vote-arbitrum-contract");
    expect(screen.queryByTestId("l1-vote-code-error")).toBeNull();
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
        expect(
          screen.getByTestId("l1-vote-panel").getAttribute("data-state")
        ).toBe("blocked")
      );
      await waitFor(() => expect(mocks.l2Claimed).toHaveBeenCalled());
      await act(async () => {});
      if (failed) await screen.findByTestId("l1-vote-code-error");
      expect(screen.queryByTestId("l1-vote-readiness")).toBeNull();
      expect(screen.getByTestId("l1-vote-panel").textContent).not.toMatch(
        /has to name this address/
      );
    }
  );

  it("keeps the usual header for a contract that names its own address (on both chains)", async () => {
    mocks.l2Claimed.mockResolvedValue(VOTER);
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-as-route")).getAttribute("data-same")
    ).toBe("true");
    expect(screen.queryByTestId("l1-vote-arbitrum-contract")).toBeNull();
  });

  describe("while its pairing on Arbitrum One isn't read", () => {
    const pairThis = `/delegates/l1-registration?arbitrum=${VOTER}&ethereum=${VOTER}`;
    const pairLinks = () =>
      [...document.querySelectorAll("a")].filter(
        (a) => a.getAttribute("href") === pairThis
      );
    beforeEach(() => {
      chain.blocker = {
        code: "NEEDS_L2_CLAIM",
        claimed: null,
        claimedNow: null,
        delegateIsContract: true,
        votingPower: POWER,
        l2Block: BigInt(5000),
      };
    });

    it("waits for the read instead of asking it to name itself", async () => {
      let answer!: (named: Address) => void;
      mocks.l2Claimed.mockReturnValue(
        new Promise<Address>((r) => (answer = r))
      );
      renderPanel();
      expect(
        (await screen.findByTestId("l1-vote-pairing-loading")).textContent
      ).toMatch(/Checking this address on Arbitrum One/);
      expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
      expect(pairLinks()).toEqual([]);
      await act(async () => answer(zeroAddress));
      await screen.findByTestId("l1-vote-arbitrum-contract");
      expect(screen.queryByTestId("l1-vote-pairing-loading")).toBeNull();
      expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
    });

    it("says so when the read fails, and tries again", async () => {
      mocks.l2Claimed.mockRejectedValueOnce(new Error("rate limited"));
      renderPanel();
      expect(
        (await screen.findByTestId("l1-vote-pairing-error")).textContent
      ).toMatch(
        /Couldn't read this address's pairing on Arbitrum One: rate limited/
      );
      expect(screen.queryByTestId("l1-vote-blocked")).toBeNull();
      expect(pairLinks()).toEqual([]);
      fireEvent.click(screen.getByText("Try again"));
      await screen.findByTestId("l1-vote-arbitrum-contract");
      expect(screen.queryByTestId("l1-vote-pairing-error")).toBeNull();
    });

    it("never links an Arbitrum One-only contract to a pair with itself on both sides", async () => {
      // The pairing read is newer than the vote read: it names this address, the snapshot didn't.
      mocks.l2Claimed.mockResolvedValue(VOTER);
      renderPanel();
      const blocked = await screen.findByTestId("l1-vote-blocked");
      expect(blocked.textContent).toMatch(/is a contract/);
      await waitFor(() => expect(mocks.l1Code).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.getByText("Finish pairing").getAttribute("href")).toBe(
        "/delegates/l1-registration"
      );
      expect(pairLinks()).toEqual([]);
    });

    it("keeps the pair with itself for a contract on both chains", async () => {
      // A Safe at the same address on Ethereum can pair with itself.
      mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
      mocks.l2Claimed.mockResolvedValue(VOTER);
      renderPanel();
      await screen.findByTestId("l1-vote-blocked");
      await waitFor(() =>
        expect(screen.getByText("Finish pairing").getAttribute("href")).toBe(
          pairThis
        )
      );
    });
  });
});

describe("a pairing made after the snapshot", () => {
  it("says it counts from the next proposal, with no pairing link", async () => {
    chain.blocker = {
      code: "NEEDS_L2_CLAIM",
      claimed: null,
      claimedNow: VOTER,
      delegateIsContract: true,
      votingPower: POWER,
      l2Block: BigInt(5000),
    };
    renderPanel();
    const shown = await screen.findByTestId("l1-vote-blocked");
    expect(shown.textContent).toMatch(/Paired after this proposal's snapshot/);
    expect(shown.textContent).toMatch(/counts from the next proposal/);
    expect(screen.queryByText("Finish pairing")).toBeNull();
  });
});

describe("a contract wallet (Safe) on Ethereum", () => {
  beforeEach(() => {
    mocks.l1Code.mockResolvedValue(CONTRACT_CODE);
  });

  it("sends one step per click, waits on the chain instead of a receipt, and goes on from what ran", async () => {
    Object.assign(voterState(VOTER), { signs: false });
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-queued");
    expect(sends()).toHaveLength(1);
    expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();
    const rows = () =>
      Object.fromEntries(
        [...screen.getByTestId("l1-vote-steps").querySelectorAll("li")].map(
          (li) => [li.getAttribute("data-kind"), li.getAttribute("data-status")]
        )
      );
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });
    expect(screen.getByTestId("l1-vote-submit").textContent).toBe("Continue");

    // Continue before the owners execute it: nothing is sent again.
    await voteWhenReady();
    await waitFor(() =>
      expect(mocks.toast.info).toHaveBeenCalledWith(
        expect.stringMatching(/hasn't run yet/),
        expect.anything()
      )
    );
    expect(sends()).toHaveLength(1);
    expect(rows()).toMatchObject({ votes: "queued", address: "queued" });

    // The Safe's owners execute the proofs; the next click sends the pairing.
    const [proofs] = [...chain.sent.keys()];
    mine(proofs!);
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
    await waitFor(() =>
      expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1)
    );
    expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(2);

    // A changed choice doesn't queue a second vote.
    mocks.toast.info.mockClear();
    fireEvent.click(screen.getByTestId("l1-vote-support-against"));
    await voteWhenReady();
    await waitFor(() => expect(mocks.toast.info).toHaveBeenCalled());
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });

  it("sends a queued step again only from Send again, and stops offering it once the step ran", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      Object.assign(voterState(VOTER), { signs: false });
      renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");
      // The owners rejected it in the Safe: the same step goes to the queue again.
      fireEvent.click(await screen.findByTestId("l1-vote-send-again"));
      await waitFor(() => expect(sends()).toHaveLength(2));
      expect(sends()[1]).toEqual(sends()[0]);
      expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();

      mine([...chain.sent.keys()][1]!);
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() =>
        expect(screen.queryByTestId("l1-vote-send-again")).toBeNull()
      );
      expect(sends()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the calls that were queued while they wait, not a newer read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO = "true";
      Object.assign(voterState(VOTER), { signs: false, claimedOnL1: VOTER });
      let rootProven = false;
      mocks.readLaterVote.mockImplementation(
        async (
          _deps: unknown,
          input: { delegate: Address; l1Voter: Address }
        ) => {
          const v = readVote(input.delegate, input.l1Voter);
          if (v.status !== "ready" || v.addressProven || rootProven) return v;
          const root = {
            kind: "delegateMappingRoot" as const,
            callData: encodeFunctionData({
              abi: L2StateMirrorAbi,
              functionName: "proveDelegateMappingStorageRoot",
              args: [ASSERTION, ["0x04"]],
            }),
          };
          return {
            ...v,
            proofCalls: [
              ...v.proofCalls.slice(0, -1),
              root,
              ...v.proofCalls.slice(-1),
            ],
          };
        }
      );
      renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");
      // Another voter proves the shared mapping root while this step waits in the Safe.
      rootProven = true;
      const reads = mocks.readLaterVote.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      await waitFor(() =>
        expect(mocks.readLaterVote.mock.calls.length).toBeGreaterThan(reads)
      );
      fireEvent.click(screen.getByTestId("l1-vote-step-calls-address"));
      const content = await screen.findByTestId(
        "l1-vote-step-calls-address-content"
      );
      expect(
        [...content.querySelectorAll("li")].map((li) => li.textContent)
      ).toEqual([
        "L2StateMirror.proveDelegateMappingStorageRoot",
        "L2StateMirror.proveL1Address",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves a queued step to done once the Safe runs it, without another click", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      Object.assign(voterState(VOTER), { signs: false });
      renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");
      const status = (kind: string) =>
        screen
          .getByTestId("l1-vote-steps")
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
    Object.assign(voterState(VOTER), { signs: false });
    let settle!: (code: Hex) => void;
    mocks.l1Code.mockReturnValue(new Promise<Hex>((r) => (settle = r)));
    renderPanel();
    await screen.findByTestId("l1-vote-count");
    const button = screen.getByTestId("l1-vote-submit") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    settle(CONTRACT_CODE);
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("says so when the code read fails, and goes the Safe's way once it reads", async () => {
    Object.assign(voterState(VOTER), { signs: false });
    mocks.l1Code.mockRejectedValueOnce(new Error("rpc down"));
    renderPanel();
    expect(
      (await screen.findByTestId("l1-vote-code-error")).textContent
    ).toMatch(
      /Couldn't read whether this address is a contract on Ethereum: rpc down/
    );
    expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
    fireEvent.click(screen.getByText("Try again"));
    await voteWhenReady();
    await screen.findByTestId("l1-vote-queued");
    expect(mocks.waitForTransactionReceipt).not.toHaveBeenCalled();
  });

  it("can't sign for itself, so it's sent to pair on Arbitrum One", async () => {
    renderPanel();
    const notice = await screen.findByTestId("l1-vote-contract-cant-sign");
    expect(notice.textContent).toMatch(/contract on Ethereum/);
    expect(screen.getByTestId("l1-vote-power").textContent).toBe("1,000 ARB");
    expect(notice.textContent).toMatch(
      /A pairing takes about 7 days to count on Ethereum, so it applies to later proposals, not this one\./
    );
    expect(screen.queryByTestId("l1-vote-submit")).toBeNull();
  });

  describe("a step queued for one delegate and voter, then another pair", () => {
    const D2 = addr(0xd2);
    const status = () =>
      Object.fromEntries(
        [...screen.getByTestId("l1-vote-steps").querySelectorAll("li")].map(
          (li) => [li.getAttribute("data-kind"), li.getAttribute("data-status")]
        )
      );
    const proofsFor = (i: number) =>
      decodeFunctionData({ abi: multicall3Abi, data: sends()[i]!.data })
        .args[0].map((c) =>
          decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
        )
        .map((c) => c.args?.[1]);

    it("starts the new delegate's steps afresh, and the vote button sends its proofs", async () => {
      Object.assign(voterState(VOTER), { signs: false });
      renderPanel();
      fireEvent.click(await screen.findByTestId("l1-vote-change"));
      fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
        target: { value: DELEGATE },
      });
      await waitFor(() =>
        expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ delegate: DELEGATE })
        )
      );
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");
      expect(proofsFor(0)).toEqual([DELEGATE, DELEGATE]);

      // Nothing was sent for D2: its steps are still to do, and the button votes.
      fireEvent.change(screen.getByTestId("l1-vote-delegate-input"), {
        target: { value: D2 },
      });
      await waitFor(() =>
        expect(screen.getByTestId("l1-vote-steps").textContent).toMatch(
          /0x0000\.\.\.00d2/i
        )
      );
      expect(status()).toEqual({
        votes: "todo",
        address: "todo",
        claim: "todo",
        vote: "todo",
      });
      expect(screen.queryByTestId("l1-vote-queued")).toBeNull();
      expect(screen.queryByTestId("l1-vote-send-again")).toBeNull();
      expect(screen.getByTestId("l1-vote-submit").textContent).toBe("Vote For");

      await voteWhenReady();
      await waitFor(() => expect(sends()).toHaveLength(2));
      expect(proofsFor(1)).toEqual([D2, D2]);
      expect(mocks.toast.info).not.toHaveBeenCalled();
    });

    it("starts over when a delegate cancels a signing link it queued proofs for", async () => {
      // VOTER is a Safe on Ethereum, and the delegate in OTHER_ACCOUNT's link.
      Object.assign(voterState(OTHER_ACCOUNT), { signs: false });
      Object.assign(voterState(VOTER), { signs: false });
      window.history.replaceState(
        null,
        "",
        `/proposal/7?l1SignFor=${OTHER_ACCOUNT}&l1Delegate=${VOTER}`
      );
      renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");
      expect(sends()).toHaveLength(1);

      fireEvent.click(screen.getByTestId("l1-vote-authorize-cancel"));
      await waitFor(() =>
        expect(mocks.readLaterVote).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ delegate: VOTER, l1Voter: VOTER })
        )
      );
      await waitFor(() =>
        expect(screen.getByTestId("l1-vote-submit").textContent).toBe(
          "Vote For"
        )
      );
      expect(status()).toMatchObject({ votes: "todo", address: "todo" });
      expect(screen.queryByTestId("l1-vote-queued")).toBeNull();
      expect(screen.queryByTestId("l1-vote-send-again")).toBeNull();
    });

    it("starts over for another connected wallet", async () => {
      Object.assign(voterState(VOTER), { signs: false });
      const view = renderPanel();
      await voteWhenReady();
      await screen.findByTestId("l1-vote-queued");

      mocks.l1Code.mockResolvedValue("0x");
      connect(OTHER_ACCOUNT);
      view.rerenderPanel();
      await waitFor(() =>
        expect(screen.getByTestId("l1-vote-submit").textContent).toBe(
          "Vote For"
        )
      );
      expect(screen.queryByTestId("l1-vote-queued")).toBeNull();
    });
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
