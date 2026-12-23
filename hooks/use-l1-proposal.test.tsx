// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  multicall3Abi,
  numberToHex,
} from "viem";
import { mainnet } from "viem/chains";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConfig, WagmiProvider } from "wagmi";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import type { TallyProposalIndexEntry } from "@/lib/tally-data/types";

import { useL1Proposal } from "./use-l1-proposal";

const GOVERNOR = "0x00000000000000000000000000000000000e11e1";
const REFRESH_MS = 30_000;
const ENTRY = {
  proposalId: "42",
  governorAddress: GOVERNOR,
  snapshotBlock: 120,
  state: "Active",
} as TallyProposalIndexEntry;
const SUMMARY = {
  for: { voterCount: 2, weight: "3" },
  against: { voterCount: 1, weight: "1" },
  abstain: { voterCount: 0, weight: "0" },
  totalCount: 3,
};

const mocks = vi.hoisted(() => ({ entry: vi.fn(), summary: vi.fn() }));
vi.mock("@/lib/tally-data/client", () => ({
  getTallyDataClient: () => ({
    getProposalIndexEntry: mocks.entry,
    getProposalVoteSummary: mocks.summary,
  }),
}));

/** What the governor answers, a read without an answer reverts. Null while it can't be read. */
let governor: Record<string, unknown> | null;
/** The L1 chain's head, which answers also while the governor can't be read. */
let head: number;
async function rpc({ method, params }: { method: string; params?: unknown }) {
  if (method === "eth_chainId") return numberToHex(mainnet.id);
  if (method === "eth_blockNumber") return numberToHex(head);
  if (!governor) throw new Error("HTTP request failed. Status 429");
  // The hook's four reads arrive as one multicall.
  const [{ data }] = params as [{ data: Hex }];
  const { args } = decodeFunctionData({ abi: multicall3Abi, data });
  const calls = args![0] as readonly { callData: Hex }[];
  return encodeFunctionResult({
    abi: multicall3Abi,
    functionName: "aggregate3",
    result: calls.map(({ callData }) => {
      const { functionName } = decodeFunctionData({
        abi: L1ArbitrumGovernorAbi,
        data: callData,
      });
      if (!(functionName in governor!))
        return { success: false, returnData: "0x" as Hex };
      return {
        success: true,
        returnData: encodeFunctionResult({
          abi: L1ArbitrumGovernorAbi,
          functionName: functionName as never,
          result: governor![functionName] as never,
        }),
      };
    }),
  });
}

const GOVERNOR_ANSWERS = {
  state: 1,
  proposalSnapshot: BigInt(150),
  proposalDeadline: BigInt(400),
  proposalSnapshotLocked: true,
};
beforeEach(() => {
  vi.clearAllMocks();
  governor = GOVERNOR_ANSWERS;
  head = 300;
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A request that stays open until the test answers it. */
function open<T>() {
  let answer!: (value: T) => void;
  const request = new Promise<T>((resolve) => (answer = resolve));
  return { request, answer };
}

function mount(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
) {
  const config = createConfig({
    chains: [mainnet],
    storage: null,
    transports: {
      [mainnet.id]: custom({ request: rpc }, { retryCount: 0 }),
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
  return {
    queryClient,
    ...renderHook(
      ({ proposalId }) =>
        useL1Proposal({
          proposalId,
          governorAddress: GOVERNOR,
          chainId: mainnet.id,
        }),
      { wrapper, initialProps: { proposalId: "42" } }
    ),
  };
}

const down = new Error("Governance indexer request failed: 502");

it("keeps the indexer's failure while it asks again, until the indexer answers", async () => {
  mocks.entry.mockRejectedValue(down);
  mocks.summary.mockRejectedValue(down);
  const { result } = mount();
  expect(result.current).toMatchObject({ isLoading: true, error: null });
  await waitFor(() => expect(result.current.error).toBe(down.message));
  expect(result.current.isLoading).toBe(false);

  const entry = open<TallyProposalIndexEntry>();
  const summary = open<typeof SUMMARY>();
  mocks.entry.mockReturnValue(entry.request);
  mocks.summary.mockReturnValue(summary.request);
  await pass(REFRESH_MS);
  expect(mocks.entry).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({
    isLoading: false,
    error: down.message,
  });

  entry.answer(ENTRY);
  summary.answer(SUMMARY);
  await waitFor(() =>
    expect(result.current).toMatchObject({
      entry: ENTRY,
      voteSummary: SUMMARY,
      isLoading: false,
      error: null,
    })
  );
});

it("is loading, not empty, when the page is opened again while the indexer is still down", async () => {
  mocks.entry.mockRejectedValue(down);
  mocks.summary.mockRejectedValue(down);
  const first = mount();
  await waitFor(() => expect(first.result.current.error).toBe(down.message));
  first.unmount();

  // The failed request is still in the cache, and this page does not hold its failure.
  mocks.entry.mockReturnValue(open().request);
  mocks.summary.mockReturnValue(open().request);
  const { result } = mount(first.queryClient);
  await pass(0);
  expect(result.current).toMatchObject({ isLoading: true, error: null });
});

it("keeps the governor's last answers when a whole read of them fails", async () => {
  mocks.entry.mockResolvedValue(null);
  mocks.summary.mockResolvedValue(SUMMARY);
  const { result, queryClient } = mount();
  const read = {
    state: 1,
    snapshotBlock: 150,
    deadlineBlock: 400,
    snapshotLocked: true,
  };
  await waitFor(() => expect(result.current.onChain).toEqual(read));

  // The read is a query of wagmi's. Its counter says when the failed one has been taken in.
  const taken = () =>
    queryClient
      .getQueryCache()
      .getAll()
      .find(({ queryKey }) => queryKey[0] === "readContracts")!.state
      .dataUpdateCount;
  governor = null;
  await pass(REFRESH_MS);
  await waitFor(() => expect(taken()).toBe(2));
  await pass(0);
  expect(result.current.onChain).toEqual(read);

  governor = { ...GOVERNOR_ANSWERS, state: 3 };
  await pass(REFRESH_MS);
  await waitFor(() =>
    expect(result.current.onChain).toEqual({ ...read, state: 3 })
  );

  // A read that fails on its own is not covered by an old answer.
  governor = { proposalSnapshot: BigInt(150), proposalDeadline: BigInt(400) };
  await pass(REFRESH_MS);
  await waitFor(() =>
    expect(result.current.onChain).toEqual({
      snapshotBlock: 150,
      deadlineBlock: 400,
    })
  );
});

it.each([
  ["nothing without a lock", false, {}],
  ["only the lock", true, { snapshotBlock: 150, snapshotLocked: true }],
])(
  "keeps %s from an open vote's answers once the head is past their deadline",
  async (_, proposalSnapshotLocked, kept) => {
    mocks.entry.mockResolvedValue(null);
    mocks.summary.mockResolvedValue(SUMMARY);
    governor = { ...GOVERNOR_ANSWERS, proposalSnapshotLocked };
    const { result } = mount();
    const read = {
      state: 1,
      snapshotBlock: 150,
      deadlineBlock: 400,
      snapshotLocked: proposalSnapshotLocked,
    };
    await waitFor(() => expect(result.current.onChain).toEqual(read));

    // Voting is open through the deadline block itself.
    governor = null;
    head = 400;
    await pass(REFRESH_MS);
    await waitFor(() => expect(result.current.currentBlock).toBe(400));
    expect(result.current.onChain).toEqual(read);

    head = 450;
    await pass(REFRESH_MS);
    await waitFor(() => expect(result.current.currentBlock).toBe(450));
    expect(result.current.onChain).toEqual(kept);

    // Late quorum had moved the deadline.
    governor = { ...GOVERNOR_ANSWERS, proposalDeadline: BigInt(700) };
    await pass(REFRESH_MS);
    await waitFor(() =>
      expect(result.current.onChain).toEqual({
        ...read,
        deadlineBlock: 700,
        snapshotLocked: true,
      })
    );
  }
);
