// The L1 voting addresses this app sends transactions to, pinned in reviewed code: never taken
// from the indexer. Production reads `DEPLOYMENTS`; local and test chains pin a deployment read
// from the chain, starting at its governor (`pinDeployment`). Ported from the indexer repo's
// l1-voting-tooling (src/deployment.ts, src/deployments.ts) so this app builds without it.

import { type Address, getAddress, parseAbi, type PublicClient } from "viem";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";

/** Multicall3, at the same address on every chain that has it. */
export const MULTICALL3 = getAddress(
  "0xcA11bde05977b3631167028862bE2a173976CA11"
);

const votingTokenMirrorAbi = parseAbi([
  "function stateMirror() view returns (address)",
  "function l1DelegateMapping() view returns (address)",
]);

/** L1 voting system addresses, resolved on chain from the governor. */
export interface Deployment {
  governor: Address;
  votingTokenMirror: Address;
  stateMirror: Address;
  l1DelegateMapping: Address;
  /** The DelegateMapping on L2, read from the mirror's immutables. */
  l2DelegateMapping: Address;
}

export interface PinnedDeployment extends Deployment {
  l1ChainId: number;
  l2ChainId: number;
  rollup: Address;
  multicall3: Address;
  /** Votes delegated here don't count towards quorum (L2ArbitrumGovernor.EXCLUDE_ADDRESS). */
  excludeAddress: Address;
  /** The governor's deploy block on L1: where ProposalCreated scans start. */
  governorDeployBlock: bigint;
}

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

export async function resolveDeployment(
  l1: PublicClient,
  governor: Address
): Promise<Deployment> {
  const votingTokenMirror = await l1.readContract({
    address: governor,
    abi: L1ArbitrumGovernorAbi,
    functionName: "token",
  });
  const [stateMirror, l1DelegateMapping] = await Promise.all([
    l1.readContract({
      address: votingTokenMirror,
      abi: votingTokenMirrorAbi,
      functionName: "stateMirror",
    }),
    l1.readContract({
      address: votingTokenMirror,
      abi: votingTokenMirrorAbi,
      functionName: "l1DelegateMapping",
    }),
  ]);
  const l2DelegateMapping = await l1.readContract({
    address: stateMirror,
    abi: L2StateMirrorAbi,
    functionName: "l2DelegateMappingAddress",
  });
  return {
    governor,
    votingTokenMirror,
    stateMirror,
    l1DelegateMapping,
    l2DelegateMapping,
  };
}

/**
 * Read a deployment from the chain, starting at the governor, to pin it for a local or test
 * chain. Production uses `knownDeployment` instead: the chain is not the trust root.
 */
export async function pinDeployment(
  l1: PublicClient,
  governor: Address,
  extra: {
    l2ChainId: number;
    governorDeployBlock: bigint;
    multicall3?: Address;
  }
): Promise<PinnedDeployment> {
  const base = await resolveDeployment(l1, governor);
  const [rollup, excludeAddress, l1ChainId] = await Promise.all([
    l1.readContract({
      address: base.stateMirror,
      abi: L2StateMirrorAbi,
      functionName: "rollup",
    }),
    l1.readContract({
      address: governor,
      abi: L1ArbitrumGovernorAbi,
      functionName: "EXCLUDE_ADDRESS",
    }),
    l1.getChainId(),
  ]);
  return {
    ...base,
    l1ChainId,
    l2ChainId: extra.l2ChainId,
    rollup,
    multicall3: extra.multicall3 ?? MULTICALL3,
    excludeAddress,
    governorDeployBlock: extra.governorDeployBlock,
  };
}
