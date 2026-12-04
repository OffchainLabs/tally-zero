/**
 * Checks the indexer's lifecycle stages against the chain.
 *
 * The Lifecycle tab draws from the indexer's `/stages` response. These
 * functions compare that response with what the governor, its timelock and
 * (for Arbitrum One proposals) gov-tracker's RPC trace say, and list every
 * field where the two disagree. A disagreement means the indexer or the RPC
 * is wrong, and the page shows ERROR so someone investigates.
 *
 * Only facts that both sides know are compared: a read that has not arrived,
 * or a field an indexer stage leaves null, is skipped rather than reported.
 * Vote counts are not compared: they move with every ballot, and the Voters
 * tab already reads them.
 */

import {
  decodeEventLog,
  encodeAbiParameters,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Hex,
  type Log,
} from "viem";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { addressesEqual } from "@/lib/address-utils";
import { normalizeProposalStateName } from "@/lib/state-utils";
import type {
  IndexerProposalStages,
  IndexerStageStatus,
  IndexerStageType,
} from "@/lib/tally-data/types";
import type { ProposalStateName } from "@/types/proposal";
import type { ProposalStage, StageStatus } from "@/types/proposal-stage";

export interface StageMismatch {
  stage: IndexerStageType;
  field: string;
  indexer: string;
  chain: string;
}

/**
 * What the L1 voting governor and its timelock say about one proposal. A field
 * left undefined has not been read, and its comparisons are skipped.
 */
export interface L1ChainFacts {
  /**
   * The timelock operation the proposal queues, derived from the creation
   * transaction's `ProposalCreated` log. Null when that transaction holds no
   * such log for this proposal.
   */
  creation?: { operationId: Hex } | null;
  state?: ProposalStateName;
  quorum?: bigint;
  snapshotBlock?: bigint;
  deadlineBlock?: bigint;
  snapshotLocked?: boolean;
  /** The timelock's `getTimestamp` for `creation.operationId` */
  timelockTimestamp?: bigint;
}

const ZERO_BYTES32: Hex = `0x${"0".repeat(64)}`;

/**
 * The timelock operation a `ProposalCreated` log queues. The L1 voting governor
 * runs OpenZeppelin 4.7's `GovernorTimelockControl`, whose `queue()` schedules
 * the proposal's own calls with a zero predecessor and the description hash as
 * the salt. Null when no log from `governor` creates `proposalId`.
 */
export function l1OperationFromCreation(
  logs: readonly Pick<Log, "address" | "data" | "topics">[],
  governor: string,
  proposalId: string
): { operationId: Hex } | null {
  for (const log of logs) {
    if (!addressesEqual(log.address, governor)) continue;
    let decoded;
    try {
      decoded = decodeEventLog({
        abi: L1ArbitrumGovernorAbi,
        eventName: "ProposalCreated",
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
    } catch {
      continue;
    }
    const { args } = decoded;
    if (args.proposalId.toString() !== proposalId) continue;
    const descriptionHash = keccak256(toBytes(args.description));
    return {
      operationId: keccak256(
        encodeAbiParameters(
          parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
          [
            args.targets,
            args.values,
            args.calldatas,
            ZERO_BYTES32,
            descriptionHash,
          ]
        )
      ),
    };
  }
  return null;
}

/** The voting stage statuses the indexer may report for a governor state */
function votingStatusesFor(state: ProposalStateName): IndexerStageStatus[] {
  switch (state) {
    case "Pending":
      return ["NOT_STARTED"];
    case "Active":
      return ["PENDING"];
    // A proposal canceled after it was queued keeps a completed vote.
    case "Canceled":
      return ["CANCELED", "COMPLETED"];
    default:
      return ["COMPLETED"];
  }
}

/** The timelock stage statuses that fit what `getTimestamp` returned */
function timelockStatusesFor(timestamp: bigint): IndexerStageStatus[] {
  if (timestamp === BigInt(0)) return ["NOT_STARTED", "CANCELED"];
  if (timestamp === BigInt(1)) return ["COMPLETED"];
  return ["PENDING"];
}

function describeTimestamp(timestamp: bigint): string {
  if (timestamp === BigInt(0)) return "not scheduled";
  if (timestamp === BigInt(1)) return "done";
  return `scheduled, ready at ${timestamp}`;
}

/** Compare an L1 voting proposal's stages with the governor and its timelock */
export function compareL1Stages(
  response: IndexerProposalStages,
  chain: L1ChainFacts
): StageMismatch[] {
  const mismatches: StageMismatch[] = [];
  const add = (
    stage: IndexerStageType,
    field: string,
    indexer: unknown,
    onChain: unknown
  ) =>
    mismatches.push({
      stage,
      field,
      indexer: String(indexer),
      chain: String(onChain),
    });
  const stages = new Map(response.stages.map((stage) => [stage.type, stage]));

  const created = stages.get("PROPOSAL_CREATED");
  if (created && chain.creation === null) {
    add(
      "PROPOSAL_CREATED",
      "txHash",
      created.txHash,
      "no ProposalCreated for this proposal in that transaction"
    );
  }

  const voting = stages.get("VOTING_ACTIVE");
  if (voting && chain.state) {
    const expected = votingStatusesFor(chain.state);
    if (!expected.includes(voting.status)) {
      add("VOTING_ACTIVE", "status", voting.status, chain.state);
    }
    const indexedState = voting.detail?.result;
    if (
      indexedState &&
      normalizeProposalStateName(indexedState) !== chain.state
    ) {
      add("VOTING_ACTIVE", "state", indexedState, chain.state);
    }
  }
  const detail = voting?.detail;
  if (detail) {
    const fields: [string, unknown, unknown][] = [
      ["quorum", detail.quorum, chain.quorum],
      ["startBlock", detail.startBlock, chain.snapshotBlock],
      ["endBlock", detail.endBlock, chain.deadlineBlock],
      ["snapshotLocked", detail.snapshotLocked, chain.snapshotLocked],
    ];
    for (const [field, indexed, onChain] of fields) {
      if (indexed === null || indexed === undefined || onChain === undefined) {
        continue;
      }
      if (String(indexed) !== String(onChain)) {
        add("VOTING_ACTIVE", field, indexed, onChain);
      }
    }
  }

  const queued = stages.get("PROPOSAL_QUEUED");
  if (queued && chain.state && chain.state !== "Canceled") {
    const queuedOnChain =
      chain.state === "Queued" || chain.state === "Executed";
    if ((queued.status === "COMPLETED") !== queuedOnChain) {
      add("PROPOSAL_QUEUED", "status", queued.status, chain.state);
    }
  }

  const timelock = stages.get("L1_TIMELOCK");
  const operationId = chain.creation?.operationId;
  const indexedOperation = timelock?.detail?.operationId;
  if (
    operationId &&
    indexedOperation &&
    indexedOperation.toLowerCase() !== operationId.toLowerCase()
  ) {
    add("L1_TIMELOCK", "operationId", indexedOperation, operationId);
  }
  const timestamp = chain.timelockTimestamp;
  if (timestamp !== undefined) {
    if (!timelock) {
      if (timestamp !== BigInt(0)) {
        add("L1_TIMELOCK", "stage", "missing", describeTimestamp(timestamp));
      }
    } else {
      if (!timelockStatusesFor(timestamp).includes(timelock.status)) {
        add(
          "L1_TIMELOCK",
          "status",
          timelock.status,
          describeTimestamp(timestamp)
        );
      }
      if (
        timestamp > BigInt(1) &&
        timelock.etaAt !== null &&
        BigInt(timelock.etaAt) !== timestamp
      ) {
        add("L1_TIMELOCK", "etaAt", timelock.etaAt, timestamp);
      }
    }
  }

  return mismatches;
}

/**
 * A traced stage's status in the indexer's terms. READY is PENDING past its
 * ETA, which each side works out at its own moment. gov-tracker marks a
 * Defeated or Expired vote FAILED, where the indexer completes the voting
 * stage and keeps the outcome in `detail.result`.
 */
function settledStatus(stage: ProposalStage): StageStatus {
  if (stage.status === "READY") return "PENDING";
  if (stage.status === "FAILED" && stage.type === "VOTING_ACTIVE") {
    return "COMPLETED";
  }
  return stage.status;
}

/**
 * Compare the indexer's stages for an Arbitrum One proposal with gov-tracker's
 * RPC trace of the same proposal: per stage type, the status, and for a stage
 * both call completed, the indexer's completing transaction among the trace's.
 */
export function compareWithTrace(
  response: IndexerProposalStages,
  traced: readonly ProposalStage[]
): StageMismatch[] {
  const mismatches: StageMismatch[] = [];
  const tracedByType = new Map(traced.map((stage) => [stage.type, stage]));

  for (const stage of response.stages) {
    // Retryable tickets are not checked yet: gov-tracker fails an expired
    // ticket where the indexer leaves the stage pending.
    if (stage.type === "RETRYABLE_EXECUTED") continue;
    const other = tracedByType.get(stage.type);
    if (!other) continue;
    const tracedStatus = settledStatus(other);
    if (stage.status !== tracedStatus) {
      mismatches.push({
        stage: stage.type,
        field: "status",
        indexer: stage.status,
        chain: other.status,
      });
      continue;
    }
    if (stage.status === "COMPLETED" && stage.txHash) {
      const hashes = other.transactions.map((tx) => tx.hash.toLowerCase());
      if (hashes.length > 0 && !hashes.includes(stage.txHash.toLowerCase())) {
        mismatches.push({
          stage: stage.type,
          field: "txHash",
          indexer: stage.txHash,
          chain: hashes.join(", "),
        });
      }
    }
  }
  return mismatches;
}

export function mismatchKey(mismatch: StageMismatch): string {
  return `${mismatch.stage}:${mismatch.field}`;
}

/** How long a disagreement must last before it counts, so indexer lag does not */
export const MISMATCH_GRACE_MS = 60_000;

/**
 * The mismatches that have lasted at least `graceMs` and still hold against
 * an indexer response read at least `graceMs` after they appeared, so a stale
 * response the page never re-read cannot turn into an error.
 * `indexerReadAt` is when the compared response was fetched. `firstSeen`
 * remembers when each mismatch appeared; one that goes away is forgotten, so
 * it must last the full grace period again if it comes back.
 */
export function lastingMismatches(
  current: readonly StageMismatch[],
  firstSeen: Map<string, number>,
  now: number,
  indexerReadAt: number,
  graceMs = MISMATCH_GRACE_MS
): StageMismatch[] {
  const keys = new Set(current.map(mismatchKey));
  for (const key of firstSeen.keys()) {
    if (!keys.has(key)) firstSeen.delete(key);
  }
  return current.filter((mismatch) => {
    const key = mismatchKey(mismatch);
    const seen = firstSeen.get(key);
    if (seen === undefined) {
      firstSeen.set(key, now);
      return graceMs <= 0;
    }
    return now - seen >= graceMs && indexerReadAt - seen >= graceMs;
  });
}

/**
 * When the indexer should be re-read so the oldest mismatch still inside its
 * grace period can be confirmed or cleared, or null when none is waiting. The
 * indexer query stops polling once no stage is pending, so without this read
 * a lifecycle step the indexer has not caught up on yet would never resolve.
 */
export function nextIndexerReadAt(
  current: readonly StageMismatch[],
  lasting: readonly StageMismatch[],
  firstSeen: ReadonlyMap<string, number>,
  graceMs = MISMATCH_GRACE_MS
): number | null {
  const confirmed = new Set(lasting.map(mismatchKey));
  let due: number | null = null;
  for (const mismatch of current) {
    const key = mismatchKey(mismatch);
    const seen = firstSeen.get(key);
    if (confirmed.has(key) || seen === undefined) continue;
    due = due === null ? seen + graceMs : Math.min(due, seen + graceMs);
  }
  return due;
}
