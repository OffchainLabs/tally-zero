// The L1 voting addresses this app sends transactions to, pinned in reviewed code: never taken
// from the indexer. Production reads `DEPLOYMENTS`; local and test chains pin a deployment read
// from the chain, starting at its governor (`pinDeployment`). Ported from the indexer repo's
// l1-voting-tooling (src/deployment.ts, src/deployments.ts) so this app builds without it.

import {
  type Address,
  ContractFunctionExecutionError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  getAddress,
  parseAbi,
  type PublicClient,
} from "viem";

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
  /** The ARB token on L2, as the state mirror names it (`l2TokenAddress`). */
  l2Token: Address;
}

export { DEPLOYMENTS, knownDeployment } from "./pins";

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
  const [rollup, l2Token, excludeAddress, l1ChainId] = await Promise.all([
    l1.readContract({
      address: base.stateMirror,
      abi: L2StateMirrorAbi,
      functionName: "rollup",
    }),
    l1.readContract({
      address: base.stateMirror,
      abi: L2StateMirrorAbi,
      functionName: "l2TokenAddress",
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
    l2Token,
  };
}

/**
 * A read the chain ran that reverted or returned nothing, as one on a pin that names some other
 * contract does. A read that failed (transport, RPC error) is not one.
 */
function reverted(error: unknown): error is ContractFunctionExecutionError {
  return (
    error instanceof ContractFunctionExecutionError &&
    !!error.walk(
      (e) =>
        e instanceof ExecutionRevertedError ||
        e instanceof ContractFunctionZeroDataError
    )
  );
}

/**
 * Where a pin and the chain disagree, one line each; empty when they agree. The pin stays the
 * trust root: this only catches a pin typed wrong (or an RPC that answers wrong), so the app can
 * stop instead of sending to it. A pinned contract that reverts a read is a disagreement too.
 * Ported from the indexer repo's l1-voting-tooling (src/deployments.ts), with the L2 token added.
 */
export async function checkDeployment(
  l1: PublicClient,
  pinned: PinnedDeployment
): Promise<string[]> {
  const problems: string[] = [];
  const same = (label: string, want: Address, got: Address) => {
    if (getAddress(want) !== getAddress(got))
      problems.push(`${label}: pinned ${want}, chain says ${got}`);
  };
  const chainId = await l1.getChainId();
  if (chainId !== pinned.l1ChainId)
    problems.push(`chain id: pinned ${pinned.l1ChainId}, RPC is ${chainId}`);
  if (pinned.governorDeployBlock < BigInt(0))
    problems.push("governorDeployBlock cannot be negative");
  else if (pinned.governorDeployBlock > BigInt(0)) {
    const prior = await l1.getCode({
      address: pinned.governor,
      blockNumber: pinned.governorDeployBlock - BigInt(1),
    });
    if (prior && prior !== "0x")
      problems.push("governor already deployed before governorDeployBlock");
  }
  if (pinned.multicall3.toLowerCase() !== MULTICALL3.toLowerCase())
    problems.push("multicall3 differs from the canonical deployment");
  // A call to an address without code succeeds and does nothing, so check for code first.
  const contracts = {
    governor: pinned.governor,
    votingTokenMirror: pinned.votingTokenMirror,
    stateMirror: pinned.stateMirror,
    l1DelegateMapping: pinned.l1DelegateMapping,
    multicall3: pinned.multicall3,
  };
  const codes = await Promise.all(
    Object.values(contracts).map((address) => l1.getCode({ address }))
  );
  Object.entries(contracts).forEach(([label, address], i) => {
    const code = codes[i];
    if (!code || code === "0x")
      problems.push(`${label}: no code at ${address}`);
  });
  if (problems.length) return problems;
  try {
    const base = await resolveDeployment(l1, pinned.governor);
    same("governor.token", pinned.votingTokenMirror, base.votingTokenMirror);
    same("stateMirror", pinned.stateMirror, base.stateMirror);
    same("l1DelegateMapping", pinned.l1DelegateMapping, base.l1DelegateMapping);
    same("l2DelegateMapping", pinned.l2DelegateMapping, base.l2DelegateMapping);
    const [rollup, l2Token, excludeAddress] = await Promise.all([
      l1.readContract({
        address: base.stateMirror,
        abi: L2StateMirrorAbi,
        functionName: "rollup",
      }),
      l1.readContract({
        address: base.stateMirror,
        abi: L2StateMirrorAbi,
        functionName: "l2TokenAddress",
      }),
      l1.readContract({
        address: pinned.governor,
        abi: L1ArbitrumGovernorAbi,
        functionName: "EXCLUDE_ADDRESS",
      }),
    ]);
    same("rollup", pinned.rollup, rollup);
    same("l2Token", pinned.l2Token, l2Token);
    same("EXCLUDE_ADDRESS", pinned.excludeAddress, excludeAddress);
  } catch (error) {
    if (!reverted(error)) throw error;
    problems.push(
      `${error.functionName}() reverted at ${error.contractAddress}`
    );
  }
  return problems;
}
