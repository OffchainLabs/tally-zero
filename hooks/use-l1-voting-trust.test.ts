// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PinnedDeployment } from "@/lib/l1-voting/trust";

import { useL1VotingTimelock } from "./use-l1-voting-trust";

const mocks = vi.hoisted(() => ({
  useReadContract: vi.fn(),
}));

vi.mock("wagmi", () => ({
  usePublicClient: () => undefined,
  useReadContract: mocks.useReadContract,
}));

const GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const TIMELOCK = "0x0000000000000000000000000000000000000Ae1";
const deployment = {
  governor: GOVERNOR,
  l1ChainId: 1337,
} as unknown as PinnedDeployment;

describe("useL1VotingTimelock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads timelock() from the pinned governor on its L1 chain", () => {
    mocks.useReadContract.mockReturnValue({ data: TIMELOCK });
    const { result } = renderHook(() => useL1VotingTimelock(deployment));

    expect(result.current).toEqual({ address: TIMELOCK, chainId: 1337 });
    expect(mocks.useReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: GOVERNOR,
        functionName: "timelock",
        chainId: 1337,
        query: expect.objectContaining({ enabled: true }),
      })
    );
  });

  it("reads nothing and knows no timelock without a pinned deployment", () => {
    mocks.useReadContract.mockReturnValue({ data: undefined });
    for (const none of [null, undefined]) {
      const { result } = renderHook(() => useL1VotingTimelock(none));
      expect(result.current).toBeUndefined();
    }
    expect(mocks.useReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ enabled: false }),
      })
    );
  });

  it("knows no timelock until the read returns", () => {
    mocks.useReadContract.mockReturnValue({ data: undefined });
    const { result } = renderHook(() => useL1VotingTimelock(deployment));
    expect(result.current).toBeUndefined();
  });
});
