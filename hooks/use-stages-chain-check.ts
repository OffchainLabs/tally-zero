"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BaseError, parseAbi, TransactionReceiptNotFoundError } from "viem";
import {
  useReadContract,
  useReadContracts,
  useTransactionReceipt,
} from "wagmi";

import {
  getGovernorByAddress,
  getL1VotingGovernor,
  type GovernorType,
} from "@/config/governors";
import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { useIndexerProposalStages } from "@/hooks/use-indexer-proposal-stages";
import { useProposalStages } from "@/hooks/use-proposal-stages";
import { useTracking } from "@/hooks/use-tracking";
import {
  compareL1Stages,
  compareWithTrace,
  l1OperationFromCreation,
  lastingMismatches,
  mismatchKey,
  nextIndexerReadAt,
  type L1ChainFacts,
  type StageMismatch,
} from "@/lib/stages-chain-check";
import { getStateName, normalizeProposalStateName } from "@/lib/state-utils";
import type { IndexerProposalStages } from "@/lib/tally-data/types";

/** How often the L1 governor and timelock are re-read */
const CHAIN_REFRESH_MS = 30_000;

const TIMELOCK_ABI = parseAbi([
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);

/** The governor reads per proposal, in the order the facts unpack them */
const GOVERNOR_READS = [
  "state",
  "proposalSnapshot",
  "proposalDeadline",
  "proposalSnapshotLocked",
] as const;

export type StagesChainCheckStatus =
  | "checking"
  | "match"
  | "mismatch"
  | "unavailable"
  /** The check does not cover this proposal (an election, or no trace handle) */
  | "unsupported";

export interface StagesChainCheck {
  status: StagesChainCheckStatus;
  /** Disagreements that have lasted past the grace period */
  mismatches: StageMismatch[];
  /** What the indexer was compared with */
  source: "l1-rpc" | "gov-tracker";
}

export interface UseStagesChainCheckOptions {
  proposalId: string;
  governorAddress: string;
  governorType: GovernorType;
  /**
   * The L1 voting governor's chain; unused for the Arbitrum One governors.
   * Left out, it is the chain the governor was registered with.
   */
  chainId?: number;
  /** For an Arbitrum One proposal, which gov-tracker needs to trace it */
  creationTxHash?: string;
  enabled?: boolean;
}

/** A multicall result's value, or undefined when the call failed or has not run */
function readValue<T>(
  read: { status: string; result?: unknown } | undefined
): T | undefined {
  return read?.status === "success" ? (read.result as T) : undefined;
}

function parseProposalId(proposalId: string): bigint | null {
  try {
    return BigInt(proposalId);
  } catch {
    return null;
  }
}

/** Whether a receipt read failed because the chain has no such transaction */
function isReceiptNotFound(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((cause) => cause instanceof TransactionReceiptNotFoundError) !==
      null
  );
}

/** A read that is off, or has answered (with data or an error) */
function settled(read: { isPending?: boolean }, enabled: boolean): boolean {
  return !enabled || !read.isPending;
}

/** The governor, its timelock and the creation log, as `L1ChainFacts` */
function useL1ChainFacts({
  enabled,
  proposalId,
  governorAddress,
  chainId,
  response,
}: {
  enabled: boolean;
  proposalId: string;
  governorAddress: string;
  chainId: number | undefined;
  response: IndexerProposalStages | null;
}): { facts: L1ChainFacts; failed: boolean; loaded: boolean } {
  const id = parseProposalId(proposalId);
  const governor = governorAddress as `0x${string}`;
  const isEnabled = enabled && id !== null && chainId !== undefined;
  const args = [id ?? BigInt(0)] as const;

  const governorReads = useReadContracts({
    allowFailure: true,
    contracts: [
      ...GOVERNOR_READS.map((functionName) => ({
        address: governor,
        abi: L1ArbitrumGovernorAbi,
        functionName,
        args,
        chainId,
      })),
      {
        address: governor,
        abi: L1ArbitrumGovernorAbi,
        functionName: "timelock",
        chainId,
      },
    ],
    query: { enabled: isEnabled, refetchInterval: CHAIN_REFRESH_MS },
  });

  const creationTxHash = response?.stages.find(
    (stage) => stage.type === "PROPOSAL_CREATED"
  )?.txHash as `0x${string}` | null | undefined;
  const receiptEnabled = isEnabled && Boolean(creationTxHash);
  const receipt = useTransactionReceipt({
    hash: creationTxHash ?? undefined,
    chainId,
    query: { enabled: receiptEnabled },
  });
  // A creation transaction the chain does not have is a wrong indexer answer,
  // reported like one without this proposal's log. Any other failure leaves
  // the creation unknown and the check unavailable.
  const receiptNotFound = isReceiptNotFound(receipt.error);

  const creation = useMemo(() => {
    if (receipt.data) {
      return l1OperationFromCreation(
        receipt.data.logs,
        governorAddress,
        proposalId
      );
    }
    return receiptNotFound ? null : undefined;
  }, [receipt.data, receiptNotFound, governorAddress, proposalId]);

  const [state, snapshot, deadline, locked, timelock] =
    governorReads.data ?? [];
  const stateValue = readValue<number>(state);
  const snapshotBlock = readValue<bigint>(snapshot);
  const timelockAddress = readValue<`0x${string}`>(timelock);
  // quorum() reads past supply, so it needs a snapshot block already mined.
  const quorumReadable =
    stateValue !== undefined &&
    normalizeProposalStateName(getStateName(stateValue)) !== "Pending" &&
    snapshotBlock !== undefined;

  const quorumEnabled = isEnabled && quorumReadable;
  const quorum = useReadContract({
    address: governor,
    abi: L1ArbitrumGovernorAbi,
    functionName: "quorum",
    args: [snapshotBlock ?? BigInt(0)],
    chainId,
    query: { enabled: quorumEnabled },
  });
  const operationId = creation?.operationId;
  const timestampEnabled = isEnabled && Boolean(timelockAddress && operationId);
  const timestamp = useReadContract({
    address: timelockAddress,
    abi: TIMELOCK_ABI,
    functionName: "getTimestamp",
    args: operationId ? [operationId] : undefined,
    chainId,
    query: {
      enabled: timestampEnabled,
      refetchInterval: CHAIN_REFRESH_MS,
    },
  });

  const facts = useMemo<L1ChainFacts>(
    () => ({
      creation,
      state:
        stateValue === undefined
          ? undefined
          : normalizeProposalStateName(getStateName(stateValue)),
      quorum: quorumReadable ? quorum.data : undefined,
      snapshotBlock,
      deadlineBlock: readValue<bigint>(deadline),
      snapshotLocked: readValue<boolean>(locked),
      timelockTimestamp: operationId ? timestamp.data : undefined,
    }),
    [
      creation,
      stateValue,
      quorumReadable,
      quorum.data,
      snapshotBlock,
      deadline,
      locked,
      operationId,
      timestamp.data,
    ]
  );

  return {
    facts,
    // Any read that failed leaves its comparisons skipped, so the check as a
    // whole could not be done.
    failed:
      governorReads.isError ||
      state?.status === "failure" ||
      timelock?.status === "failure" ||
      (Boolean(receipt.isError) && !receiptNotFound) ||
      Boolean(quorum.isError) ||
      Boolean(timestamp.isError),
    // Compare only once every read the check depends on has answered, so a
    // match is never reported for checks that have not run yet.
    loaded:
      governorReads.isSuccess &&
      settled(receipt, receiptEnabled) &&
      settled(quorum, quorumEnabled) &&
      settled(timestamp, timestampEnabled),
  };
}

/**
 * Compare the indexer's lifecycle stages for one proposal with the chain. An L1
 * voting proposal is checked against its governor and timelock on L1. An
 * Arbitrum One proposal is checked against gov-tracker's RPC trace. A
 * disagreement only counts once it has lasted `MISMATCH_GRACE_MS` and still
 * holds after the indexer is re-read, so the indexer trailing the chain never
 * shows as an error.
 */
export function useStagesChainCheck({
  proposalId,
  governorAddress,
  governorType,
  chainId,
  creationTxHash,
  enabled = true,
}: UseStagesChainCheckOptions): StagesChainCheck {
  const isL1 = governorType === "l1";
  const {
    data,
    refetch: refetchIndexer,
    updatedAt: indexerUpdatedAt,
  } = useIndexerProposalStages({
    proposalId,
    governorAddress,
    enabled,
  });

  const l1 = useL1ChainFacts({
    enabled: enabled && isL1 && data !== null,
    proposalId,
    governorAddress,
    chainId: chainId ?? getL1VotingGovernor(governorAddress)?.chainId,
    response: data,
  });

  // gov-tracker traces the Core and Treasury lifecycles, not elections, and
  // only for a governor it knows.
  const traceable =
    Boolean(creationTxHash) &&
    data?.proposalType !== "election" &&
    getGovernorByAddress(governorAddress) !== undefined;
  const canTrace = enabled && !isL1 && traceable;
  const trace = useProposalStages({
    proposalId,
    creationTxHash: creationTxHash ?? "",
    governorAddress,
    enabled: canTrace && data !== null,
  });

  const l1Facts = l1.facts;
  const current = useMemo<StageMismatch[] | null>(() => {
    // A disabled check can still see data other instances cached; it must not
    // compare it, or it would report the same disagreement twice.
    if (!enabled || !data) return null;
    if (isL1) return l1.loaded ? compareL1Stages(data, l1Facts) : null;
    if (!canTrace || !trace.isComplete || trace.error) return null;
    return compareWithTrace(data, trace.stages);
  }, [
    enabled,
    data,
    isL1,
    l1.loaded,
    l1Facts,
    canTrace,
    trace.isComplete,
    trace.error,
    trace.stages,
  ]);

  const firstSeen = useRef(new Map<string, number>());
  const [lasting, setLasting] = useState<StageMismatch[]>([]);
  useEffect(() => {
    const found = current ?? [];
    const now = Date.now();
    const result = lastingMismatches(
      found,
      firstSeen.current,
      now,
      indexerUpdatedAt
    );
    const sameAsBefore = (prev: StageMismatch[]) =>
      prev.length === result.length &&
      prev.every((m, i) => mismatchKey(m) === mismatchKey(result[i]));
    setLasting((prev) => (sameAsBefore(prev) ? prev : result));
    // The indexer query stops polling once no stage is pending, so a
    // disagreement still inside its grace period re-reads the indexer when
    // the period ends. The fresh response confirms or clears it.
    const due = nextIndexerReadAt(found, result, firstSeen.current);
    if (due !== null) {
      const timer = setTimeout(refetchIndexer, Math.max(due - now, 0));
      return () => clearTimeout(timer);
    }
  }, [current, indexerUpdatedAt, refetchIndexer]);

  const mismatches = useMemo(() => {
    // Report the latest values of each lasting disagreement.
    const keys = new Set(lasting.map(mismatchKey));
    return (current ?? []).filter((m) => keys.has(mismatchKey(m)));
  }, [current, lasting]);

  const source = isL1 ? "l1-rpc" : "gov-tracker";
  const { trackEvent } = useTracking();
  const reported = useRef(new Set<string>());
  useEffect(() => {
    for (const mismatch of mismatches) {
      const key = `${governorAddress}:${proposalId}:${mismatchKey(mismatch)}`;
      if (reported.current.has(key)) continue;
      reported.current.add(key);
      trackEvent("stages_chain_mismatch", {
        stage: mismatch.stage,
        field: mismatch.field,
        source,
        governorAddress: governorAddress.toLowerCase(),
        proposalId,
      });
    }
  }, [mismatches, governorAddress, proposalId, source, trackEvent]);

  const unsupported = !isL1 && !traceable;
  const unavailable = isL1 ? l1.failed : Boolean(trace.error);
  // A disagreement still inside its grace period is neither an error nor a match.
  const status: StagesChainCheckStatus = unsupported
    ? "unsupported"
    : mismatches.length > 0
      ? "mismatch"
      : unavailable
        ? "unavailable"
        : current === null || current.length > 0
          ? "checking"
          : "match";

  return { status, mismatches, source };
}
