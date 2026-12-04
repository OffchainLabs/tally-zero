// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IndexerProposalStages } from "@/lib/tally-data/types";

import { useStagesChainCheck } from "./use-stages-chain-check";

const GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const CORE_GOVERNOR = "0xf07DeD9dC292157749B6Fd268E37DF6EA38395B9";

const mocks = vi.hoisted(() => ({
  useIndexerProposalStages: vi.fn(),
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

const RESPONSE: IndexerProposalStages = {
  proposalId: "42",
  governorAddress: GOVERNOR.toLowerCase(),
  governorType: "L1_VOTING",
  executionPhase: null,
  executionCancelled: false,
  stages: [
    {
      type: "VOTING_ACTIVE",
      status: "PENDING",
      chain: "ethereum",
      startedAt: null,
      completedAt: null,
      etaAt: null,
      txHash: null,
      detail: { result: "ACTIVE", forVotes: "300" },
    },
  ],
};

const ok = (result: unknown) => ({ status: "success", result });

/** The governor's answers, in the hook's read order */
function governorSays({
  forVotes = BigInt(300),
  failed = false,
}: { forVotes?: bigint; failed?: boolean } = {}) {
  mocks.useReadContracts.mockReturnValue({
    data: failed
      ? undefined
      : [
          ok(1), // Active
          ok([BigInt(0), forVotes, BigInt(0)]),
          ok(BigInt(150)),
          ok(BigInt(400)),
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

function renderL1() {
  return renderHook(() =>
    useStagesChainCheck({
      proposalId: "42",
      governorAddress: GOVERNOR,
      governorType: "l1",
      chainId: 1337,
    })
  );
}

describe("useStagesChainCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.useIndexerProposalStages.mockReturnValue({ data: RESPONSE });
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

  it("reports a disagreement as ERROR only once it has lasted a minute", () => {
    governorSays({ forVotes: BigInt(301) });
    const { result } = renderL1();
    expect(result.current.status).toBe("checking");
    expect(mocks.trackEvent).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(result.current.status).toBe("mismatch");
    expect(result.current.mismatches).toEqual([
      {
        stage: "VOTING_ACTIVE",
        field: "forVotes",
        indexer: "300",
        chain: "301",
      },
    ]);
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith("stages_chain_mismatch", {
      stage: "VOTING_ACTIVE",
      field: "forVotes",
    });
  });

  it("drops a disagreement the indexer catches up on within the minute", () => {
    governorSays({ forVotes: BigInt(301) });
    const { result, rerender } = renderL1();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    governorSays();
    rerender();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.status).toBe("match");
    expect(mocks.trackEvent).not.toHaveBeenCalled();
  });

  it("says the chain could not be read, rather than ERROR", () => {
    governorSays({ failed: true });
    expect(renderL1().result.current.status).toBe("unavailable");
  });

  describe("an Arbitrum One proposal", () => {
    const creationTxHash = `0x${"cd".repeat(32)}`;
    const coreResponse: IndexerProposalStages = {
      ...RESPONSE,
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

    function renderCore(txHash?: string) {
      return renderHook(() =>
        useStagesChainCheck({
          proposalId: "42",
          governorAddress: CORE_GOVERNOR,
          governorType: "core",
          creationTxHash: txHash,
        })
      );
    }

    beforeEach(() => {
      mocks.useIndexerProposalStages.mockReturnValue({ data: coreResponse });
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
      const { result } = renderCore(creationTxHash);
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
      expect(result.current).toMatchObject({
        status: "mismatch",
        source: "gov-tracker",
        mismatches: [{ stage: "L2_TIMELOCK", field: "status" }],
      });
    });

    it("cannot check without a creation transaction to trace", () => {
      expect(renderCore().result.current.status).toBe("unavailable");
    });
  });
});
