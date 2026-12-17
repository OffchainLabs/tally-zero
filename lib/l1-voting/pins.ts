import type { PinnedDeployment } from "./deployment";

/**
 * Known deployments by L1 chain id. Mainnet goes here once ArbitrumFoundation/governance #383
 * deploys; local and test chains are pinned by the caller (see `pinDeployment`).
 */
export const DEPLOYMENTS: Readonly<Record<number, PinnedDeployment>> = {};

export function knownDeployment(
  l1ChainId: number
): PinnedDeployment | undefined {
  return DEPLOYMENTS[l1ChainId];
}
