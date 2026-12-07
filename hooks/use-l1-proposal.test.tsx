// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TallyProposalIndexEntry,
  TallyProposalVoteSummary,
} from "@/lib/tally-data/types";

import { useL1Proposal } from "./use-l1-proposal";

const mocks = vi.hoisted(() => ({
  useReadContracts: vi.fn(),
  useBlockNumber: vi.fn(),
  getProposalIndexEntry: vi.fn(),
  getProposalVoteSummary: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useReadContracts: mocks.useReadContracts,
  useBlockNumber: mocks.useBlockNumber,
}));
vi.mock("@/lib/tally-data/client", () => ({
  getTallyDataClient: () => ({
    getProposalIndexEntry: mocks.getProposalIndexEntry,
    getProposalVoteSummary: mocks.getProposalVoteSummary,
  }),
}));

const GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const PROPOSAL_ID = "42";
const CHAIN_ID = 1337;

const ENTRY: TallyProposalIndexEntry = {
  proposalId: PROPOSAL_ID,
  governorAddress: GOVERNOR.toLowerCase(),
  governorType: "L1_VOTING",
  chainId: CHAIN_ID,
  snapshotLocked: true,
  executionPhase: null,
  executionCancelled: false,
  quorum: "1000",
  snapshotBlock: 120,
  state: "Active",
  proposer: null,
  description: "# A proposal",
};

const SUMMARY: TallyProposalVoteSummary = {
  for: { voterCount: 2, weight: "3000" },
  against: { voterCount: 1, weight: "1000" },
  abstain: { voterCount: 0, weight: "0" },
  totalCount: 3,
};

const success = <T,>(result: T) => ({ status: "success" as const, result });
const failure = () => ({
  status: "failure" as const,
  error: new Error("execution reverted"),
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderL1Proposal(proposalId = PROPOSAL_ID) {
  return renderHook(
    () =>
      useL1Proposal({
        proposalId,
        governorAddress: GOVERNOR,
        chainId: CHAIN_ID,
      }),
    { wrapper }
  );
}

describe("useL1Proposal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProposalIndexEntry.mockResolvedValue(ENTRY);
    mocks.getProposalVoteSummary.mockResolvedValue(SUMMARY);
    mocks.useReadContracts.mockReturnValue({
      data: [
        success(1),
        success(BigInt(150)),
        success(BigInt(400)),
        success(true),
      ],
    });
    mocks.useBlockNumber.mockReturnValue({ data: BigInt(300) });
  });

  afterEach(() => {
    cleanup();
  });

  it("reads the governor's state, snapshot, deadline and lock on its own chain", () => {
    renderL1Proposal();

    const { contracts, query } = mocks.useReadContracts.mock.calls[0][0];
    expect(
      contracts.map((c: { functionName: string }) => c.functionName)
    ).toEqual([
      "state",
      "proposalSnapshot",
      "proposalDeadline",
      "proposalSnapshotLocked",
    ]);
    for (const contract of contracts) {
      expect(contract).toMatchObject({
        address: GOVERNOR,
        chainId: CHAIN_ID,
        args: [BigInt(PROPOSAL_ID)],
      });
    }
    expect(query.enabled).toBe(true);
    expect(mocks.useBlockNumber).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: CHAIN_ID })
    );
  });

  it("maps the governor reads and the L1 head to numbers", () => {
    const { result } = renderL1Proposal();

    expect(result.current.onChain).toEqual({
      state: 1,
      snapshotBlock: 150,
      deadlineBlock: 400,
      snapshotLocked: true,
    });
    expect(result.current.currentBlock).toBe(300);
  });

  it("leaves out each governor read that failed, and the head until it arrives", () => {
    mocks.useReadContracts.mockReturnValue({
      data: [failure(), success(BigInt(150)), failure(), failure()],
    });
    mocks.useBlockNumber.mockReturnValue({ data: undefined });

    const { result } = renderL1Proposal();

    expect(result.current.onChain).toEqual({
      state: undefined,
      snapshotBlock: 150,
      deadlineBlock: undefined,
      snapshotLocked: undefined,
    });
    expect(result.current.currentBlock).toBeNull();
  });

  it("has no governor reads before they arrive", () => {
    mocks.useReadContracts.mockReturnValue({ data: undefined });

    const { result } = renderL1Proposal();

    expect(result.current.onChain).toEqual({
      state: undefined,
      snapshotBlock: undefined,
      deadlineBlock: undefined,
      snapshotLocked: undefined,
    });
  });

  it("does not read the governor for a proposal id that is not a number", () => {
    renderL1Proposal("not-a-number");

    const { query } = mocks.useReadContracts.mock.calls[0][0];
    expect(query.enabled).toBe(false);
  });

  it("is loading until the indexer entry arrives, then returns it with the tallies", async () => {
    const { result } = renderL1Proposal();

    expect(result.current.isLoading).toBe(true);
    expect(result.current.entry).toBeNull();

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await waitFor(() => expect(result.current.voteSummary).toEqual(SUMMARY));
    expect(result.current.entry).toEqual(ENTRY);
    expect(result.current.error).toBeNull();
    expect(mocks.getProposalIndexEntry).toHaveBeenCalledWith(
      PROPOSAL_ID,
      GOVERNOR
    );
    expect(mocks.getProposalVoteSummary).toHaveBeenCalledWith(
      PROPOSAL_ID,
      GOVERNOR
    );
  });

  it("reports a failed entry read as an error and stops loading", async () => {
    mocks.getProposalIndexEntry.mockRejectedValue(
      new Error("Governance indexer request failed: 502")
    );

    const { result } = renderL1Proposal();

    await waitFor(() =>
      expect(result.current.error).toBe(
        "Governance indexer request failed: 502"
      )
    );
    expect(result.current.isLoading).toBe(false);
    expect(result.current.entry).toBeNull();
  });

  it("returns a null entry, without an error, for a proposal the indexer does not know", async () => {
    mocks.getProposalIndexEntry.mockResolvedValue(null);

    const { result } = renderL1Proposal();

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.entry).toBeNull();
    expect(result.current.error).toBeNull();
  });
});
