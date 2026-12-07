// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { TransactionReceiptNotFoundError } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  IndexerProposalStage,
  IndexerProposalStages,
} from "@/lib/tally-data/types";

import { useStagesChainCheck } from "./use-stages-chain-check";

const GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const CORE_GOVERNOR = "0xf07DeD9dC292157749B6Fd268E37DF6EA38395B9";
const CREATION_TX = `0x${"ab".repeat(32)}`;

const mocks = vi.hoisted(() => ({
  useIndexerProposalStages: vi.fn(),
  refetchIndexer: vi.fn(),
  useProposalStages: vi.fn(),
  useReadContracts: vi.fn(),
  useReadContract: vi.fn(),
  useTransactionReceipt: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useReadContracts: mocks.useReadContracts,
  useReadContract: mocks.useReadContract,
  useTransactionReceipt: mocks.useTransactionReceipt,
}));
vi.mock("@/hooks/use-indexer-proposal-stages", () => ({
  useIndexerProposalStages: mocks.useIndexerProposalStages,
}));
vi.mock("@/hooks/use-proposal-stages", () => ({
  useProposalStages: mocks.useProposalStages,
}));
vi.mock("@/hooks/use-tracking", () => ({
  useTracking: () => ({ trackEvent: mocks.trackEvent }),
}));

function voting(
  status: IndexerProposalStage["status"],
  result: string
): IndexerProposalStage {
  return {
    type: "VOTING_ACTIVE",
    status,
    chain: "ethereum",
    startedAt: null,
    completedAt: null,
    etaAt: null,
    txHash: null,
    detail: { result, forVotes: "300", endBlock: "400" },
  };
}

function l1Response(stages: IndexerProposalStage[]): IndexerProposalStages {
  return {
    proposalId: "42",
    governorAddress: GOVERNOR.toLowerCase(),
    governorType: "L1_VOTING",
    executionPhase: null,
    executionCancelled: false,
    stages,
  };
}

const ACTIVE = l1Response([voting("PENDING", "ACTIVE")]);

/** The indexer's response, fetched at `updatedAt` (now by default) */
function indexerSays(data: IndexerProposalStages, updatedAt = Date.now()) {
  mocks.useIndexerProposalStages.mockReturnValue({
    data,
    refetch: mocks.refetchIndexer,
    updatedAt,
  });
}

const ok = (result: unknown) => ({ status: "success", result });

/** The governor's answers, in the hook's read order */
function governorSays({
  state = 1, // Active
  deadline = BigInt(400),
  failed = false,
}: { state?: number; deadline?: bigint; failed?: boolean } = {}) {
  mocks.useReadContracts.mockReturnValue({
    data: failed
      ? undefined
      : [
          ok(state),
          ok(BigInt(150)),
          ok(deadline),
          ok(true),
          ok("0x0000000000000000000000000000000000000Ae1"),
        ],
    isError: failed,
    isSuccess: !failed,
  });
}

function trace(overrides: Record<string, unknown> = {}) {
  return {
    stages: [],
    isComplete: false,
    error: null,
    ...overrides,
  };
}

function renderL1(enabled = true) {
  return renderHook(() =>
    useStagesChainCheck({
      proposalId: "42",
      governorAddress: GOVERNOR,
      governorType: "l1",
      chainId: 1337,
      enabled,
    })
  );
}

describe("useStagesChainCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    indexerSays(ACTIVE);
    mocks.useProposalStages.mockReturnValue(trace());
    mocks.useReadContract.mockReturnValue({ data: undefined });
    mocks.useTransactionReceipt.mockReturnValue({ data: undefined });
    governorSays();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("matches when the L1 governor agrees with the indexer", () => {
    const { result } = renderL1();
    expect(result.current).toEqual({
      status: "match",
      mismatches: [],
      source: "l1-rpc",
    });
    expect(mocks.useProposalStages).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false })
    );
  });

  it("does not read the vote counts", () => {
    renderL1();
    const { contracts } = mocks.useReadContracts.mock.calls[0][0];
    expect(
      contracts.map((c: { functionName: string }) => c.functionName)
    ).not.toContain("proposalVotes");
  });

  it("reports ERROR once a disagreement survives a re-read of the indexer", () => {
    governorSays({ deadline: BigInt(450) });
    const { result, rerender } = renderL1();
    expect(result.current.status).toBe("checking");

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(mocks.refetchIndexer).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("checking");

    // The re-read comes back with the same answer.
    indexerSays(ACTIVE);
    rerender();

    expect(result.current.status).toBe("mismatch");
    expect(result.current.mismatches).toEqual([
      {
        stage: "VOTING_ACTIVE",
        field: "endBlock",
        indexer: "400",
        chain: "450",
      },
    ]);
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith("stages_chain_mismatch", {
      stage: "VOTING_ACTIVE",
      field: "endBlock",
      source: "l1-rpc",
      governorAddress: GOVERNOR.toLowerCase(),
      proposalId: "42",
    });
  });

  it("clears a vote that opened before the indexer, without polling it", () => {
    // Pending proposal: no indexer stage is PENDING, so its query is idle.
    indexerSays(l1Response([voting("NOT_STARTED", "PENDING")]));
    const { result, rerender } = renderL1();
    expect(result.current.status).toBe("checking");

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(mocks.refetchIndexer).toHaveBeenCalledTimes(1);

    indexerSays(ACTIVE);
    rerender();

    expect(result.current.status).toBe("match");
    expect(mocks.trackEvent).not.toHaveBeenCalled();
  });

  it("never confirms against an indexer response that was not re-read", () => {
    indexerSays(l1Response([voting("NOT_STARTED", "PENDING")]));
    const { result } = renderL1();
    act(() => {
      vi.advanceTimersByTime(300_000);
    });
    expect(result.current.status).toBe("checking");
    expect(mocks.trackEvent).not.toHaveBeenCalled();
  });

  it("says the chain could not be read, rather than ERROR", () => {
    governorSays({ failed: true });
    expect(renderL1().result.current.status).toBe("unavailable");
  });

  describe("the creation transaction", () => {
    const withCreation = l1Response([
      {
        type: "PROPOSAL_CREATED",
        status: "COMPLETED",
        chain: "ethereum",
        startedAt: null,
        completedAt: null,
        etaAt: null,
        txHash: CREATION_TX,
        detail: null,
      },
      voting("PENDING", "ACTIVE"),
    ]);

    beforeEach(() => {
      indexerSays(withCreation);
    });

    it("waits for the receipt before reporting a match", () => {
      mocks.useTransactionReceipt.mockReturnValue({
        data: undefined,
        isPending: true,
      });
      expect(renderL1().result.current.status).toBe("checking");
    });

    it("cannot check when the receipt read fails", () => {
      mocks.useTransactionReceipt.mockReturnValue({
        data: undefined,
        isPending: false,
        isError: true,
        error: new Error("rpc down"),
      });
      expect(renderL1().result.current.status).toBe("unavailable");
    });

    it("flags a creation transaction the chain does not have", () => {
      mocks.useTransactionReceipt.mockReturnValue({
        data: undefined,
        isPending: false,
        isError: true,
        error: new TransactionReceiptNotFoundError({
          hash: CREATION_TX as `0x${string}`,
        }),
      });
      const { result, rerender } = renderL1();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      indexerSays(withCreation);
      rerender();
      expect(result.current).toMatchObject({
        status: "mismatch",
        mismatches: [{ stage: "PROPOSAL_CREATED", field: "txHash" }],
      });
    });
  });

  it("compares nothing when disabled, even with cached data", () => {
    governorSays({ deadline: BigInt(450) });
    const { result, rerender } = renderL1(false);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    indexerSays(ACTIVE);
    rerender();
    expect(result.current.status).toBe("checking");
    expect(mocks.refetchIndexer).not.toHaveBeenCalled();
    expect(mocks.trackEvent).not.toHaveBeenCalled();
  });

  describe("an Arbitrum One proposal", () => {
    const creationTxHash = `0x${"cd".repeat(32)}`;
    const coreResponse: IndexerProposalStages = {
      ...ACTIVE,
      governorType: "CONSTITUTIONAL",
      stages: [
        {
          type: "L2_TIMELOCK",
          status: "PENDING",
          chain: "arb1",
          startedAt: null,
          completedAt: null,
          etaAt: null,
          txHash: null,
          detail: null,
        },
      ],
    };

    function renderCore(txHash?: string, governorAddress = CORE_GOVERNOR) {
      return renderHook(() =>
        useStagesChainCheck({
          proposalId: "42",
          governorAddress,
          governorType: "core",
          creationTxHash: txHash,
        })
      );
    }

    beforeEach(() => {
      indexerSays(coreResponse);
    });

    it("compares with gov-tracker's trace", () => {
      mocks.useProposalStages.mockReturnValue(
        trace({
          isComplete: true,
          stages: [
            {
              type: "L2_TIMELOCK",
              status: "COMPLETED",
              chain: "arb1",
              chainId: 42161,
              transactions: [],
            },
          ],
        })
      );
      const { result, rerender } = renderCore(creationTxHash);
      expect(mocks.useProposalStages).toHaveBeenCalledWith(
        expect.objectContaining({ creationTxHash, enabled: true })
      );
      expect(mocks.useReadContracts).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ enabled: false }),
        })
      );

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      indexerSays(coreResponse);
      rerender();
      expect(result.current).toMatchObject({
        status: "mismatch",
        source: "gov-tracker",
        mismatches: [{ stage: "L2_TIMELOCK", field: "status" }],
      });
    });

    it("does not cover a proposal without a creation transaction", () => {
      expect(renderCore().result.current.status).toBe("unsupported");
    });

    it("does not cover a governor gov-tracker does not know", () => {
      // An election governor, served by an indexer too old to say so.
      const unknown = "0x0000000000000000000000000000000000000E1e";
      expect(renderCore(creationTxHash, unknown).result.current.status).toBe(
        "unsupported"
      );
      expect(mocks.useProposalStages).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false })
      );
    });
  });
});
