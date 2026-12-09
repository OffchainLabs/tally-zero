import type { PinnedDeployment } from "@offchainlabs/l1-voting-proving";
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadDeployment } from "./trust";

const mocks = vi.hoisted(() => ({
  local: false,
  deployment: vi.fn(),
  pinDeployment: vi.fn(),
  knownDeployment: vi.fn(),
}));
vi.mock("@/config/chains", () => ({
  isLocalChainsEnabled: () => mocks.local,
  LOCAL_L2_CHAIN_ID: 412346,
}));
vi.mock("@/env", () => ({ env: {} }));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { deployment: mocks.deployment },
}));
vi.mock("@offchainlabs/l1-voting-proving", async (importActual) => ({
  ...(await importActual<typeof import("@offchainlabs/l1-voting-proving")>()),
  knownDeployment: mocks.knownDeployment,
  pinDeployment: mocks.pinDeployment,
}));

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const deployment = {
  governor: addr(1),
  stateMirror: addr(3),
  l1DelegateMapping: addr(4),
  multicall3: addr(5),
  excludeAddress: addr(6),
  l1ChainId: 1,
} as PinnedDeployment;
describe("loadDeployment", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses the pinned deployment and never asks the indexer", async () => {
    mocks.knownDeployment.mockReturnValue(deployment);
    await expect(loadDeployment({} as never, 1)).resolves.toBe(deployment);
    expect(mocks.deployment).not.toHaveBeenCalled();
  });

  it("has no deployment where L1 voting isn't deployed", async () => {
    mocks.knownDeployment.mockReturnValue(undefined);
    mocks.local = false;
    await expect(loadDeployment({} as never, 1)).resolves.toBeNull();
    expect(mocks.deployment).not.toHaveBeenCalled();
  });

  it("on the local testnode, reads the deployment from the chain, from the governor", async () => {
    mocks.knownDeployment.mockReturnValue(undefined);
    mocks.local = true;
    mocks.deployment.mockResolvedValue({
      governor: deployment.governor,
      l2ChainId: 412346,
      multicall3: deployment.multicall3,
    });
    mocks.pinDeployment.mockResolvedValue(deployment);
    await expect(loadDeployment({} as never, 1337)).resolves.toBe(deployment);
    expect(mocks.pinDeployment).toHaveBeenCalledWith(
      {},
      deployment.governor,
      expect.objectContaining({ l2ChainId: 412346 })
    );
  });
});
