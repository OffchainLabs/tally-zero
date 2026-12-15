import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DeploymentCheckError, loadDeployment } from "./trust";

const mocks = vi.hoisted(() => ({
  local: false,
  deployment: vi.fn(),
  pinDeployment: vi.fn(),
  knownDeployment: vi.fn(),
  checkDeployment: vi.fn(),
}));
vi.mock("@/config/chains", () => ({
  isLocalChainsEnabled: () => mocks.local,
  LOCAL_L2_CHAIN_ID: 412346,
}));
vi.mock("@/env", () => ({ env: {} }));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { deployment: mocks.deployment },
}));
vi.mock("@/lib/l1-voting/deployment", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/deployment")>()),
  knownDeployment: mocks.knownDeployment,
  pinDeployment: mocks.pinDeployment,
  checkDeployment: mocks.checkDeployment,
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
    mocks.checkDeployment.mockResolvedValue([]);
    await expect(loadDeployment({} as never, 1)).resolves.toBe(deployment);
    expect(mocks.checkDeployment).toHaveBeenCalledWith({}, deployment);
    expect(mocks.deployment).not.toHaveBeenCalled();
  });

  it("refuses a pinned deployment the chain disagrees with", async () => {
    mocks.knownDeployment.mockReturnValue(deployment);
    mocks.checkDeployment.mockResolvedValue(["rollup: pinned A, chain says B"]);
    const load = loadDeployment({} as never, 1);
    await expect(load).rejects.toBeInstanceOf(DeploymentCheckError);
    await expect(load).rejects.toMatchObject({
      problems: ["rollup: pinned A, chain says B"],
    });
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
    // Read from the chain, so there's no pin to compare it with.
    expect(mocks.checkDeployment).not.toHaveBeenCalled();
    expect(mocks.pinDeployment).toHaveBeenCalledWith(
      {},
      deployment.governor,
      expect.objectContaining({ l2ChainId: 412346 })
    );
  });
});
