// @vitest-environment jsdom
import {
  claimTypedData,
  delegateMappingAbi,
  l1ArbitrumGovernorAbi,
  l2StateMirrorAbi,
  multicall3Abi,
  type PinnedDeployment,
  type PlanStep,
  type VotePlan,
} from "@offchainlabs/l1-voting-proving";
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
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  toHex,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { L1VotePanel } from "./L1VotePanel";

/**
 * The vote panel runs the plan with the library's runner against mocked wagmi hooks and a small
 * fake chain: the indexer's plan lists what the chain still needs, and a mined step drops out of
 * the next plan. Plans go through the real plan source and the real checkPlan.
 */

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
const OTHER_ACCOUNT = addr(0xb2);
const DELEGATE = addr(0xd1);
const ASSERTION = keccak256(toHex("assertion")) as Hex;
const PROPOSAL_ID = "7";

const deployment = {
  governor: addr(1),
  stateMirror: addr(3),
  l1DelegateMapping: addr(4),
  multicall3: addr(5),
  excludeAddress: addr(6),
  l1ChainId: 1,
  l2ChainId: 42161,
} as PinnedDeployment;

const mocks = vi.hoisted(() => ({
  account: { address: undefined as string | undefined, isConnected: false },
  sendTransactionAsync: vi.fn(),
  signTypedDataAsync: vi.fn(),
  writeContractAsync: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
  getBlockNumber: vi.fn(),
  votePlan: vi.fn(),
  registrations: vi.fn(),
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({ ensure: async () => {} }),
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: {
    votePlan: mocks.votePlan,
    registrations: mocks.registrations,
  },
}));
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => ({
    waitForTransactionReceipt: mocks.waitForTransactionReceipt,
    getBlockNumber: mocks.getBlockNumber,
  }),
  useSendTransaction: () => ({
    sendTransactionAsync: mocks.sendTransactionAsync,
  }),
  useSignTypedData: () => ({ signTypedDataAsync: mocks.signTypedDataAsync }),
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
}));

// ---- Plans ----

function claimStep(delegate: Address = DELEGATE): PlanStep {
  return {
    kind: "l1Claim",
    label: `Claim ${delegate}`,
    signer: "l1Voter",
    chainId: 1,
    to: deployment.l1DelegateMapping,
    data: encodeFunctionData({
      abi: delegateMappingAbi,
      functionName: "claim",
      args: [delegate],
    }),
  };
}

function checkpointStep(): PlanStep {
  return {
    kind: "checkpoint",
    label: "Checkpoint the assertion",
    signer: "any",
    chainId: 1,
    to: deployment.stateMirror,
    data: encodeFunctionData({
      abi: l2StateMirrorAbi,
      functionName: "checkpointAssertion",
    }),
  };
}

function signatureStep(voter: Address = VOTER): PlanStep {
  return {
    kind: "signature",
    label: "Sign your L1 voting address (no gas)",
    signer: "l2Delegate",
    chainId: 1,
    typedData: claimTypedData(1, deployment.stateMirror, ASSERTION, voter),
  };
}

function lockBundleStep(
  opts: { allowFailure?: boolean; waitForBlock?: string } = {}
): PlanStep {
  return {
    kind: "bundle",
    label: "Lock the snapshot",
    signer: "any",
    chainId: 1,
    to: deployment.multicall3,
    waitForBlock: opts.waitForBlock,
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [
        [
          {
            target: deployment.governor,
            allowFailure: opts.allowFailure ?? false,
            callData: encodeFunctionData({
              abi: l1ArbitrumGovernorAbi,
              functionName: "lockProposalSnapshot",
              args: [BigInt(PROPOSAL_ID), BigInt(90)],
            }),
          },
        ],
      ],
    }),
  };
}

function makePlan(
  delegate: Address,
  l1Voter: Address,
  steps: PlanStep[],
  extra: Partial<VotePlan> = {}
): VotePlan {
  return {
    proposalId: PROPOSAL_ID,
    governor: deployment.governor,
    chainId: 1,
    delegate,
    l1Voter,
    state: "ACTIVE",
    snapshotLocked: false,
    snapshotBlock: "80",
    checkpointBlock: "90",
    assertionHash: ASSERTION,
    provenVotingPower: "5000000000000000000000000",
    blockers: [],
    steps,
    vote: { to: deployment.governor, chainId: 1 },
    head: String(chain.head),
    ...extra,
  };
}

// ---- A fake chain ----

const chain = {
  head: 100,
  /** What the chain still needs, per voter: the steps of the next plan. */
  pending: new Map<string, PlanStep[]>(),
  /** Calldata of every transaction sent, by hash. */
  sent: new Map<Hex, Hex>(),
  nonce: 0,
};

function needs(voter: Address, steps: PlanStep[]) {
  chain.pending.set(voter.toLowerCase(), steps);
}

function planFor(delegate: Address, l1Voter: Address): VotePlan {
  return makePlan(
    delegate,
    l1Voter,
    chain.pending.get(l1Voter.toLowerCase()) ?? []
  );
}

function mine(hash: Hex) {
  const data = chain.sent.get(hash);
  chain.head += 1;
  for (const [voter, steps] of chain.pending)
    chain.pending.set(
      voter,
      steps.filter((s) => s.data !== data)
    );
  return { status: "success" as const, blockNumber: BigInt(chain.head) };
}

function nextHash(data: Hex): Hex {
  const hash = keccak256(toHex(`tx-${chain.nonce++}`));
  chain.sent.set(hash, data);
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

function stepSends() {
  return mocks.sendTransactionAsync.mock.calls.map(([args]) => args.data);
}

beforeEach(() => {
  vi.clearAllMocks();
  const entries = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key),
    },
  });
  chain.head = 100;
  chain.pending.clear();
  chain.sent.clear();
  connect(VOTER);
  mocks.registrations.mockResolvedValue([]);
  mocks.votePlan.mockImplementation(
    async (_id: string, delegate: Address, l1Voter: Address) =>
      planFor(delegate, l1Voter)
  );
  mocks.sendTransactionAsync.mockImplementation(async ({ data }) =>
    nextHash(data)
  );
  mocks.writeContractAsync.mockImplementation(async (args) =>
    nextHash(
      encodeFunctionData({
        abi: l1ArbitrumGovernorAbi,
        functionName: "castVote",
        args: args.args,
      })
    )
  );
  mocks.signTypedDataAsync.mockImplementation(async () => {
    // The signature goes into the next plan's bundle; the fake chain drops the step.
    for (const [voter, steps] of chain.pending)
      chain.pending.set(
        voter,
        steps.filter((s) => s.kind !== "signature")
      );
    return `0x${"11".repeat(65)}`;
  });
  mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) =>
    mine(hash)
  );
  mocks.getBlockNumber.mockImplementation(async () => BigInt(chain.head));
});

afterEach(cleanup);

describe("L1VotePanel", () => {
  it("runs a plan: sends each step, then votes at the pinned governor", async () => {
    needs(VOTER, [claimStep(VOTER), checkpointStep()]);
    renderPanel();
    await voteWhenReady();

    await screen.findByTestId("l1-vote-done");
    expect(stepSends()).toEqual([claimStep(VOTER).data, checkpointStep().data]);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync.mock.calls[0][0]).toMatchObject({
      address: deployment.governor,
      functionName: "castVote",
      args: [BigInt(PROPOSAL_ID), 1],
    });
    expect(
      mocks.votePlan.mock.calls.every(
        ([, delegate, voter]) =>
          isAddressEqual(delegate, VOTER) && isAddressEqual(voter, VOTER)
      )
    ).toBe(true);
  });
});

describe("account changes", () => {
  it("starts over for the new account: its own delegate, no old vote", async () => {
    mocks.registrations.mockResolvedValue([
      { l1Address: VOTER, l2Delegate: DELEGATE },
    ]);
    needs(VOTER, [claimStep(DELEGATE)]);
    const view = renderPanel();
    const select = (await screen.findByTestId(
      "l1-vote-delegate"
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: DELEGATE } });
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    mocks.votePlan.mockClear();
    connect(OTHER_ACCOUNT);
    view.rerenderPanel();

    await waitFor(() => expect(mocks.votePlan).toHaveBeenCalled());
    for (const [, delegate, voter] of mocks.votePlan.mock.calls) {
      expect(isAddressEqual(voter, OTHER_ACCOUNT)).toBe(true);
      expect(isAddressEqual(delegate, OTHER_ACCOUNT)).toBe(true);
    }
    expect(screen.queryByTestId("l1-vote-done")).toBeNull();
  });

  it("names the account the plan was checked for on every wallet call", async () => {
    needs(VOTER, [claimStep(VOTER), signatureStep(VOTER)]);
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    expect(mocks.sendTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mocks.sendTransactionAsync.mock.calls[0][0].account).toBe(VOTER);
    expect(mocks.signTypedDataAsync).toHaveBeenCalledTimes(1);
    expect(mocks.signTypedDataAsync.mock.calls[0][0].account).toBe(VOTER);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync.mock.calls[0][0].account).toBe(VOTER);
  });
});

describe("a signature only the delegate can give", () => {
  beforeEach(() => {
    mocks.registrations.mockResolvedValue([
      { l1Address: VOTER, l2Delegate: DELEGATE },
    ]);
  });

  async function pickDelegate() {
    const select = (await screen.findByTestId(
      "l1-vote-delegate"
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: DELEGATE } });
  }

  it("sends and signs nothing when another delegate's signature is needed", async () => {
    needs(VOTER, [claimStep(DELEGATE), signatureStep(VOTER)]);
    renderPanel();
    await pickDelegate();

    const blocker = await screen.findByText(/delegate's own account/);
    expect(blocker.closest("li")?.getAttribute("data-code")).toBe(
      "DELEGATE_MUST_SIGN"
    );
    const button = screen.getByTestId("l1-vote-submit") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
  });

  it("stops a run whose next plan needs another delegate's signature", async () => {
    needs(VOTER, [claimStep(DELEGATE)]);
    // Once the claim is mined, the next plan asks for the delegate's signature.
    mocks.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      const receipt = mine(hash);
      needs(VOTER, [signatureStep(VOTER)]);
      return receipt;
    });
    renderPanel();
    await pickDelegate();
    await voteWhenReady();

    await screen.findByText(/delegate's own account/);
    expect(stepSends()).toEqual([claimStep(DELEGATE).data]);
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });
});

describe("run lifetime and repeated sends", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("waits again on the same hash after a receipt wait times out", async () => {
    needs(VOTER, [claimStep(VOTER)]);
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    });
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    expect(stepSends()).toEqual([claimStep(VOTER).data]);
    const waited = mocks.waitForTransactionReceipt.mock.calls.map(
      ([args]) => args.hash
    );
    const claimHash = [...chain.sent].find(
      ([, data]) => data === claimStep(VOTER).data
    )![0];
    expect(waited.filter((h) => h === claimHash)).toHaveLength(2);
  });

  it("sends nothing more once the panel has unmounted", async () => {
    needs(VOTER, [claimStep(VOTER), checkpointStep()]);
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
    expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("a remounted panel waits on the transaction the old one sent", async () => {
    needs(VOTER, [claimStep(VOTER)]);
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

  it("asks again when a plan predates the block its last step was mined in", async () => {
    needs(VOTER, [claimStep(VOTER)]);
    // The plan source lags one block behind the claim's receipt, once.
    let lagged = false;
    mocks.votePlan.mockImplementation(
      async (_id: string, delegate: Address, l1Voter: Address) => {
        const sent = mocks.sendTransactionAsync.mock.calls.length > 0;
        if (sent && !lagged) {
          lagged = true;
          return makePlan(delegate, l1Voter, [claimStep(VOTER)], {
            head: String(chain.head - 1),
          });
        }
        return planFor(delegate, l1Voter);
      }
    );
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done", {}, { timeout: 5_000 });

    expect(stepSends()).toEqual([claimStep(VOTER).data]);
  });
});

describe("plan fields the library's check does not read", () => {
  it.each([
    ["no blockers list", { blockers: undefined }],
    ["a power that is not a whole number", { provenVotingPower: "1e21" }],
  ])("shows a failed request for a plan with %s", async (_, change) => {
    mocks.votePlan.mockImplementation(
      async (_id: string, delegate: Address, l1Voter: Address) =>
        ({ ...planFor(delegate, l1Voter), ...change }) as unknown as VotePlan
    );
    renderPanel();

    // The plan query retries once, a second apart, before it reports the error.
    const error = await screen.findByTestId(
      "l1-vote-error",
      {},
      { timeout: 5_000 }
    );
    expect(error.textContent).toMatch(/malformed/);
    expect(screen.queryByTestId("l1-vote-power")).toBeNull();
    const button = screen.getByTestId("l1-vote-submit") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("signs the claim it builds itself, whatever types the plan sends", async () => {
    const step = signatureStep(VOTER);
    const rewritten = {
      ...step,
      typedData: {
        ...step.typedData!,
        types: {
          ClaimL1Address: [
            { name: "assertionHash", type: "bytes32" },
            { name: "l1Address", type: "address" },
            { name: "extra", type: "uint256" },
          ],
        },
      },
    } as unknown as PlanStep;
    needs(VOTER, [rewritten]);
    renderPanel();
    await voteWhenReady();
    await screen.findByTestId("l1-vote-done");

    const signed = mocks.signTypedDataAsync.mock.calls[0][0];
    const canonical = claimTypedData(
      1,
      deployment.stateMirror,
      ASSERTION,
      VOTER
    );
    expect(signed.types).toEqual(canonical.types);
    expect(signed.domain).toEqual(canonical.domain);
    expect(signed.message).toEqual(canonical.message);
    expect(signed.primaryType).toBe("ClaimL1Address");
  });

  it("stops waiting for a block that does not come, and sends nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      needs(VOTER, [lockBundleStep({ waitForBlock: "91" })]);
      // The chain never reaches the block the lock waits for.
      mocks.getBlockNumber.mockResolvedValue(BigInt(10));
      renderPanel();
      await voteWhenReady();
      await waitFor(() => expect(mocks.getBlockNumber).toHaveBeenCalled());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6 * 60_000);
      });

      await waitFor(() =>
        expect(mocks.toast.error).toHaveBeenCalledWith(
          expect.stringMatching(/block 91/),
          expect.anything()
        )
      );
      expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the page up when the panel fails to render", async () => {
    mocks.registrations.mockResolvedValue([
      { l1Address: "not an address", l2Delegate: DELEGATE },
    ]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderPanel();

    await screen.findByTestId("l1-vote-panel-error");
  });
});
