// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { getAddress } from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ProposalNotFoundError } from "@/lib/l1-voting/proposal";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

import { useVerifiedProposal } from "./use-l1-voting-trust";

const mocks = vi.hoisted(() => ({
  verifyProposal: vi.fn(),
  settings: { l1ChunkSize: 1_000, isHydrated: true },
  l1: {},
}));
vi.mock("wagmi", () => ({ usePublicClient: () => mocks.l1 }));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => mocks.settings,
}));
vi.mock("@/lib/l1-voting/proposal", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/proposal")>()),
  verifyProposal: mocks.verifyProposal,
}));

const deployment = {
  governor: getAddress(`0x${"1".padStart(40, "0")}`),
  governorDeployBlock: BigInt(0),
} as PinnedDeployment;

type Props = { h: number | null | undefined; id?: string };

function mount(hint: number | null | undefined) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const initialProps: Props = { h: hint };
  return renderHook(
    ({ h, id = "42" }: Props) => useVerifiedProposal(id, deployment, h),
    {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = { l1ChunkSize: 1_000, isHydrated: true };
  mocks.verifyProposal.mockResolvedValue({
    targets: [],
    values: [],
    calldatas: [],
  });
});
afterEach(cleanup);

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
  });
});

it("waits for the stored RPC settings before reading", async () => {
  mocks.settings.isHydrated = false;
  mount(70_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mocks.verifyProposal).not.toHaveBeenCalled();
});

it("drops a hint that isn't a block number", async () => {
  const { result } = mount(-1);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(mocks.verifyProposal.mock.calls[0][3].createdBlockHint).toBeNull();
});

it("does not retry a scan that found no event", async () => {
  mocks.verifyProposal.mockRejectedValue(
    new ProposalNotFoundError(BigInt(42), deployment.governor)
  );
  const { result } = mount(null);
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.error).toBeInstanceOf(ProposalNotFoundError);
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
