// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useL1VotingDeployment } from "./use-l1-voting-deployment";

const mocks = vi.hoisted(() => ({ deployment: vi.fn() }));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { deployment: mocks.deployment },
}));

const deployment = {
  l1ChainId: 1,
  l2ChainId: 42161,
  l1DelegateMapping: "0x00000000000000000000000000000000000d0e11",
  l2DelegateMapping: "0x00000000000000000000000000000000000d0e12",
};

function mount() {
  const client = new QueryClient();
  return renderHook(() => useL1VotingDeployment(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

describe("useL1VotingDeployment", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("is pending until the indexer answers, then returns its deployment", async () => {
    let answer: (value: unknown) => void = () => {};
    mocks.deployment.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const { result } = mount();
    expect(result.current).toEqual({ deployment: null, isPending: true });

    answer(deployment);
    await waitFor(() =>
      expect(result.current).toEqual({ deployment, isPending: false })
    );
  });

  it("returns null once the request fails, without retrying", async () => {
    mocks.deployment.mockRejectedValue(
      new Error("Indexer request failed: 404")
    );
    const { result } = mount();
    await waitFor(() =>
      expect(result.current).toEqual({ deployment: null, isPending: false })
    );
    expect(mocks.deployment).toHaveBeenCalledTimes(1);
  });
});
