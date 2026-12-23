// @vitest-environment jsdom
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { encodeAbiParameters, getAddress, parseAbiParameters } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashProposal, ProposalNotFoundError } from "@/lib/l1-voting/proposal";
import {
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";

import {
  useL1VotingDeployment,
  useVerifiedProposal,
} from "./use-l1-voting-trust";

const mocks = vi.hoisted(() => ({
  verifyProposal: vi.fn(),
  loadDeployment: vi.fn(),
  settings: { l1ChunkSize: 1_000, isHydrated: true },
  l1: {} as object | undefined,
}));
vi.mock("wagmi", () => ({ usePublicClient: () => mocks.l1 }));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => mocks.settings,
}));
vi.mock("@/lib/l1-voting/proposal", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/proposal")>()),
  verifyProposal: mocks.verifyProposal,
}));
vi.mock("@/lib/l1-voting/trust", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/trust")>()),
  loadDeployment: mocks.loadDeployment,
}));

const deployment = {
  governor: getAddress(`0x${"1".padStart(40, "0")}`),
  governorDeployBlock: BigInt(0),
} as PinnedDeployment;

type Props = { h: number | null | undefined; id?: string };

function mount(
  hint: number | null | undefined,
  id?: string,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
) {
  const initialProps: Props = { h: hint, id };
  // The data of every render, also of one that a later render replaces before a test can look.
  const renders: unknown[] = [];
  return {
    renders,
    ...renderHook(
      ({ h, id = "42" }: Props) => {
        const check = useVerifiedProposal(id, deployment, h);
        renders.push(check.data);
        return check;
      },
      {
        initialProps,
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      }
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.l1 = {};
  mocks.settings = { l1ChunkSize: 1_000, isHydrated: true };
  mocks.verifyProposal.mockResolvedValue({
    targets: [],
    values: [],
    calldatas: [],
  });
});
afterEach(cleanup);

describe("useL1VotingDeployment", () => {
  const mountDeployment = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    return renderHook(() => useL1VotingDeployment(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
  };

  it("says at once that the chain disagrees with the pin, without retrying", async () => {
    mocks.loadDeployment.mockRejectedValue(
      new DeploymentCheckError(["rollup: pinned A, chain says B"])
    );
    const { result } = mountDeployment();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(DeploymentCheckError);
    expect(mocks.loadDeployment).toHaveBeenCalledTimes(1);
  });

  it("retries a read that failed three times", async () => {
    mocks.loadDeployment.mockRejectedValue(new Error("fetch failed"));
    const { result } = mountDeployment();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mocks.loadDeployment).toHaveBeenCalledTimes(4);
  });

  it("waits for an L1 client", async () => {
    mocks.l1 = undefined;
    mocks.loadDeployment.mockResolvedValue(null);
    const { result } = mountDeployment();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.loadDeployment).not.toHaveBeenCalled();
    expect(result.current.isPending).toBe(true);
  });
});

it("passes the indexer's creation block and the L1 block range to the check", async () => {
  mocks.settings.l1ChunkSize = 2_000;
  const { result } = mount(70_000);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(mocks.verifyProposal).toHaveBeenCalledWith(
    mocks.l1,
    deployment,
    BigInt(42),
    {
      chunk: BigInt(2_000),
      createdBlockHint: BigInt(70_000),
      signal: expect.any(AbortSignal),
      willRetry: true,
    }
  );
});

it("waits for the indexer entry, then checks without a hint when it has none", async () => {
  const { result, rerender } = mount(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mocks.verifyProposal).not.toHaveBeenCalled();

  rerender({ h: null });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(1);
  expect(mocks.verifyProposal.mock.calls[0][3]).toEqual({
    chunk: BigInt(1_000),
    createdBlockHint: null,
    signal: expect.any(AbortSignal),
    willRetry: true,
  });
});

it("waits for the stored RPC settings before reading", async () => {
  mocks.settings.isHydrated = false;
  mount(70_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mocks.verifyProposal).not.toHaveBeenCalled();
});

it("drops a hint that isn't a block number", async () => {
  for (const bad of [-1, 0, 1.5, "70000" as unknown as number]) {
    mocks.verifyProposal.mockClear();
    const { result, unmount } = mount(bad);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.verifyProposal.mock.calls[0][3].createdBlockHint).toBeNull();
    unmount();
  }
});

it("reads in windows of at least one whole block", async () => {
  for (const [stored, chunk] of [
    [0, 1],
    [2.7, 2],
  ]) {
    mocks.verifyProposal.mockClear();
    mocks.settings = { l1ChunkSize: stored, isHydrated: true };
    const { result, unmount } = mount(null);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.verifyProposal.mock.calls[0][3].chunk).toBe(BigInt(chunk));
    unmount();
  }
});

it("checks again with the new L1 block range after a failed check", async () => {
  mocks.verifyProposal.mockRejectedValueOnce(
    new ProposalNotFoundError(BigInt(42), deployment.governor)
  );
  const { result, rerender } = mount(null);
  await waitFor(() => expect(result.current.isError).toBe(true));

  mocks.settings = { l1ChunkSize: 500, isHydrated: true };
  rerender({ h: null });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(2);
  expect(mocks.verifyProposal.mock.calls[1][3].chunk).toBe(BigInt(500));
});

it("checks again at the indexer's creation block after a failed check", async () => {
  mocks.verifyProposal.mockRejectedValueOnce(
    new ProposalNotFoundError(BigInt(42), deployment.governor)
  );
  const { result, rerender } = mount(null);
  await waitFor(() => expect(result.current.isError).toBe(true));

  rerender({ h: 70_000 });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(2);
  expect(mocks.verifyProposal.mock.calls[1][3].createdBlockHint).toBe(
    BigInt(70_000)
  );
});

it("does not check again when the window regains focus after a failed check", async () => {
  mocks.verifyProposal.mockRejectedValue(
    new ProposalNotFoundError(BigInt(42), deployment.governor)
  );
  const { result } = mount(null);
  await waitFor(() => expect(result.current.isError).toBe(true));
  try {
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    focusManager.setFocused(undefined);
  }
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(1);
});

it("retries a read that failed", async () => {
  mocks.verifyProposal.mockRejectedValue(new Error("rate limited"));
  const { result, unmount } = mount(null);
  await waitFor(() => expect(result.current.failureCount).toBe(1));
  // Waiting out the retry delay, not settled as an error
  expect(result.current.isPending).toBe(true);
  expect(result.current.isError).toBe(false);
  unmount();
});

it("tells each attempt whether another follows it", async () => {
  mocks.verifyProposal.mockRejectedValue(
    new ProposalNotFoundError(BigInt(42), deployment.governor, true)
  );
  const { result } = mount(
    70_000,
    undefined,
    new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  );
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(
    mocks.verifyProposal.mock.calls.map((call) => call[3].willRetry)
  ).toEqual([true, true, false]);
});

it("aborts the check when the page goes away", async () => {
  mocks.verifyProposal.mockReturnValue(new Promise(() => {}));
  const { unmount } = mount(null);
  await waitFor(() => expect(mocks.verifyProposal).toHaveBeenCalledTimes(1));
  const { signal } = mocks.verifyProposal.mock.calls[0][3];
  expect(signal.aborted).toBe(false);
  unmount();
  expect(signal.aborted).toBe(true);
});

it("keeps a verified result when the indexer's creation block arrives later", async () => {
  const { result, rerender } = mount(null);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  const verified = result.current.data;

  rerender({ h: 70_000 });
  expect(result.current.data).toBe(verified);
  expect(result.current.isSuccess).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(result.current.data).toBe(verified);
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(1);
});

it("keeps a verified result in every render when the indexer stops returning the entry it had", async () => {
  const { result, rerender, renders } = mount(undefined);
  rerender({ h: 70_000 });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  const verified = result.current.data;

  renders.length = 0;
  rerender({ h: null });
  expect(renders).not.toHaveLength(0);
  for (const data of renders) expect(data).toBe(verified);
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(1);
});

it("keeps a verified result in every render when the entry goes away and the check without it never finished", async () => {
  mocks.verifyProposal.mockReturnValueOnce(new Promise(() => {}));
  const { result, rerender, renders } = mount(null);
  await waitFor(() => expect(mocks.verifyProposal).toHaveBeenCalledTimes(1));
  rerender({ h: 70_000 });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  const verified = result.current.data;

  renders.length = 0;
  rerender({ h: null });
  expect(renders).not.toHaveLength(0);
  for (const data of renders) expect(data).toBe(verified);
  expect(mocks.verifyProposal).toHaveBeenCalledTimes(2);
});

it("never shows one proposal's verified result under another proposal's id", async () => {
  const { result, rerender } = mount(null);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  mocks.verifyProposal.mockReturnValue(new Promise(() => {}));
  rerender({ h: null, id: "43" });
  expect(result.current.data).toBeUndefined();
  expect(result.current.isPending).toBe(true);
  await waitFor(() => expect(mocks.verifyProposal).toHaveBeenCalledTimes(2));
  expect(mocks.verifyProposal.mock.calls[1][2]).toBe(BigInt(43));
  expect(result.current.data).toBeUndefined();
});

describe("with the real check against an RPC that lags the indexer", () => {
  const CREATED = 100;
  const content = {
    targets: [] as `0x${string}`[],
    values: [] as bigint[],
    calldatas: [] as `0x${string}`[],
    description: "# L1-AIP: a proposal",
  };
  const id = hashProposal(
    content.targets,
    content.values,
    content.calldatas,
    content.description
  );
  // The event's fields, none indexed, as a log's data
  const data = encodeAbiParameters(
    parseAbiParameters(
      "uint256, address, address[], uint256[], string[], bytes[], uint256, uint256, string"
    ),
    [
      id,
      deployment.governor,
      content.targets,
      content.values,
      [],
      content.calldatas,
      BigInt(1),
      BigInt(2),
      content.description,
    ]
  );

  /** Reports `heads` in turn (the last repeated) and serves one ProposalCreated log at CREATED. */
  function lagging(heads: number[]) {
    let reads = 0;
    const ranges: [bigint, bigint][] = [];
    return {
      ranges,
      getBlockNumber: async () =>
        BigInt(heads[Math.min(reads++, heads.length - 1)]!),
      // The governor's proposalSnapshot(id): it knows every id here
      readContract: async () => 1,
      getContractEvents: async ({
        fromBlock,
        toBlock,
      }: {
        fromBlock: bigint;
        toBlock: bigint;
      }) => {
        ranges.push([fromBlock, toBlock]);
        const at = BigInt(CREATED);
        return fromBlock <= at && at <= toBlock
          ? [
              {
                args: {
                  proposalId: id,
                  proposer: deployment.governor,
                  ...content,
                  signatures: [],
                  startBlock: BigInt(1),
                  endBlock: BigInt(2),
                },
                data,
                blockNumber: at,
                transactionHash: `0x${"11".repeat(32)}`,
              },
            ]
          : [];
      },
    };
  }

  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import("@/lib/l1-voting/proposal")
    >("@/lib/l1-voting/proposal");
    mocks.verifyProposal.mockImplementation(actual.verifyProposal);
  });

  it("does not scan below a head that is behind the hint before the last attempt", async () => {
    const quickRetries = () =>
      new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });

    // The RPC catches up on the second attempt: one log read in all
    const catchingUp = lagging([CREATED - 1, CREATED - 1, CREATED]);
    mocks.l1 = catchingUp;
    const first = mount(CREATED, id.toString(), quickRetries());
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(mocks.verifyProposal).toHaveBeenCalledTimes(2);
    expect(first.result.current.data?.proposal.createdBlock).toBe(
      BigInt(CREATED)
    );
    expect(catchingUp.ranges).toEqual([[BigInt(CREATED), BigInt(CREATED)]]);
    first.unmount();

    // It never catches up: only the last of three attempts scans
    mocks.verifyProposal.mockClear();
    const behind = lagging([CREATED - 1]);
    mocks.l1 = behind;
    const second = mount(CREATED, id.toString(), quickRetries());
    await waitFor(() => expect(second.result.current.isError).toBe(true));
    expect(mocks.verifyProposal).toHaveBeenCalledTimes(3);
    expect(behind.ranges).toEqual([[BigInt(0), BigInt(CREATED - 1)]]);
  });

  it("does not retry a miss whose range covered the hint, or one with no hint", async () => {
    for (const hint of [null, CREATED]) {
      mocks.verifyProposal.mockClear();
      mocks.l1 = lagging([CREATED + 10]);
      // An id with no event
      const { result, unmount } = mount(hint, (id + BigInt(1)).toString());
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toBeInstanceOf(ProposalNotFoundError);
      expect(mocks.verifyProposal).toHaveBeenCalledTimes(1);
      unmount();
    }
  });
});
