// What an L1 proposal actually does, from the chain alone. The governor's ProposalCreated event
// carries the targets, values, calldatas and description; the proposal id is OpenZeppelin's
// hashProposal over them (L1ArbitrumGovernor.propose calls super.propose; thresholdBlock is not
// hashed), so recomputing it proves the content is the proposal's and not an indexer's story.
// Ported from the indexer repo's l1-voting-tooling (src/proposal.ts, src/contracts/logs.ts) so
// this app builds without it.

import {
  type Address,
  type ByteArray,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  type Hex,
  hexToBytes,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type PublicClient,
  stringToBytes,
} from "viem";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";

export interface VerifiedProposal {
  proposalId: bigint;
  proposer: Address;
  targets: readonly Address[];
  values: readonly bigint[];
  calldatas: readonly Hex[];
  description: string;
  startBlock: bigint;
  endBlock: bigint;
  /** The L1 block and tx of the ProposalCreated event. */
  createdBlock: bigint;
  createdTx: Hex;
}

/**
 * The newest match, scanning back from `head` to `floor` in windows of `chunk` blocks (the RPC's
 * eth_getLogs range cap, from the L1 block range setting). `query` returns the matches in one
 * window, oldest first; the scan stops at the first window with any. `read` hears the first block
 * of each window read with no match, newest first, so every block from there to `head` was read.
 */
export async function scanBack<T>(
  range: { head: bigint; floor: bigint },
  chunk: bigint,
  query: (fromBlock: bigint, toBlock: bigint) => Promise<readonly T[]>,
  read?: (fromBlock: bigint) => void
): Promise<T | undefined> {
  const zero = BigInt(0);
  const one = BigInt(1);
  const span = chunk < one ? one : chunk;
  const floor = range.floor < zero ? zero : range.floor;
  // Limit concurrent eth_getLogs requests and always prefer the newest window.
  // A failure in an older speculative window must not hide a newer match.
  let to = range.head;
  while (to >= floor) {
    const batch: Promise<readonly T[]>[] = [];
    const froms: bigint[] = [];
    while (to >= floor && batch.length < 2) {
      const from = to - (span - one) > floor ? to - (span - one) : floor;
      batch.push(query(from, to));
      froms.push(from);
      to = from - one;
    }
    for (const [i, result] of (await Promise.allSettled(batch)).entries()) {
      if (result.status === "rejected") throw result.reason;
      const found = result.value.at(-1);
      if (found !== undefined) return found;
      read?.(froms[i]!);
    }
  }
  return undefined;
}

/**
 * Settled blocks an attempt's scan read with no match before a read failed, per client and
 * proposal, so the next attempt can resume below them.
 */
const scanned = new WeakMap<
  PublicClient,
  Map<string, { from: bigint; to: bigint }>
>();
/** Blocks this close to the head can still change, or be missing from an RPC's log index. */
const SETTLED_DEPTH = BigInt(64);

/**
 * No ProposalCreated event for the id between the governor's deploy block and the head. Reading
 * the same range again finds nothing new, so callers should not retry it, unless
 * `hintAboveHead`: the hinted block was above the head that was read, so a later read, once the
 * RPC has caught up, can still find the event there.
 */
export class ProposalNotFoundError extends Error {
  constructor(
    proposalId: bigint,
    governor: Address,
    readonly hintAboveHead = false
  ) {
    super(`no ProposalCreated event for proposal ${proposalId} on ${governor}`);
    this.name = "ProposalNotFoundError";
  }
}

/**
 * OpenZeppelin Governor.hashProposal. A string description is hashed as its UTF-8 bytes, also
 * when it looks like hex; bytes are hashed as given.
 */
export function hashProposal(
  targets: readonly Address[],
  values: readonly bigint[],
  calldatas: readonly Hex[],
  description: string | ByteArray
): bigint {
  const descriptionBytes =
    typeof description === "string" ? stringToBytes(description) : description;
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [
          { type: "address[]" },
          { type: "uint256[]" },
          { type: "bytes[]" },
          { type: "bytes32" },
        ],
        [targets, values, calldatas, keccak256(descriptionBytes)]
      )
    )
  );
}

// ProposalCreated's data (no field is indexed) with the description read as bytes. The governor
// hashes the description's bytes, and viem's string decode replaces bytes that are not UTF-8 and
// drops leading zero bytes.
const PROPOSAL_CREATED_DATA = parseAbiParameters(
  "uint256, address, address[], uint256[], string[], bytes[], uint256, uint256, bytes"
);

/**
 * Whether the governor has a proposal with this id: its snapshot block is 0 for an unknown one.
 * Not state(id), which also reverts for a known proposal whose quorum inputs were never proven.
 * A failed read (transport, RPC) is thrown, not taken as an answer.
 */
async function governorHasProposal(
  l1: PublicClient,
  governor: Address,
  proposalId: bigint
): Promise<boolean> {
  const snapshot = await l1.readContract({
    address: governor,
    abi: L1ArbitrumGovernorAbi,
    functionName: "proposalSnapshot",
    args: [proposalId],
  });
  return snapshot !== BigInt(0);
}

/**
 * The proposal's content from its ProposalCreated event. Looks in `createdBlockHint` first (the
 * indexer's record of the block), then scans back from the head to the governor's deploy block in
 * windows of `chunk` blocks. The hint needs no trust: a wrong one only misses. A hint above the
 * head makes it read the head once more, uncached; if the hint is still above it, the attempt
 * ends there when `willRetry` (the caller tries again), and otherwise the scan runs without it.
 * Before scanning it reads the governor's proposalSnapshot(id), and 0 (no such proposal) ends the
 * check without the scan. Throws ProposalNotFoundError if no event matches (with `hintAboveHead`
 * set when the hint was above the range read), and a plain Error if the event's content does not
 * hash to the proposal id (an RPC returning logs that are not the chain's). Only the targets,
 * values, calldatas and description are proven that way; the proposer, startBlock and endBlock
 * are the log's, unchecked. An aborted `signal` stops the scan before its next log read.
 */
export async function verifyProposal(
  l1: PublicClient,
  deployment: Pick<PinnedDeployment, "governor" | "governorDeployBlock">,
  proposalId: bigint,
  scan: {
    chunk: bigint;
    createdBlockHint?: bigint | null;
    signal?: AbortSignal;
    willRetry?: boolean;
  }
): Promise<VerifiedProposal> {
  const hint = scan.createdBlockHint;
  let head = await l1.getBlockNumber();
  // The indexer's node can be a block ahead of this RPC, or the head can come from viem's cache.
  // Read it once more, uncached, before giving up on the hint.
  if (hint != null && hint > head)
    head = await l1.getBlockNumber({ cacheTime: 0 });
  const hintAboveHead = hint != null && hint > head;
  // A later attempt can read the hinted block once the RPC catches up. Only the last one scans
  // below the head, for a hint that is wrong.
  if (hintAboveHead && scan.willRetry)
    throw new ProposalNotFoundError(proposalId, deployment.governor, true);
  const created = async (fromBlock: bigint, toBlock: bigint) => {
    scan.signal?.throwIfAborted();
    return (
      await l1.getContractEvents({
        address: deployment.governor,
        abi: L1ArbitrumGovernorAbi,
        eventName: "ProposalCreated",
        fromBlock,
        toBlock,
        strict: true,
      })
    ).filter((l) => l.args.proposalId === proposalId);
  };
  const hinted =
    hint != null && hint >= deployment.governorDeployBlock && hint <= head
      ? (await created(hint, hint)).at(-1)
      : undefined;
  // A mistyped link would otherwise cost a scan of the governor's whole history.
  if (
    !hinted &&
    !(await governorHasProposal(l1, deployment.governor, proposalId))
  )
    throw new ProposalNotFoundError(
      proposalId,
      deployment.governor,
      hintAboveHead
    );
  // If the indexer had no usable hint, the governor's original voting schedule
  // often gives the exact creation block. Settings or deadlines may have
  // changed, so a miss still falls back to the bounded log scan.
  let derived;
  if (!hinted) {
    const governor = {
      address: deployment.governor,
      abi: L1ArbitrumGovernorAbi,
    } as const;
    const estimate = await Promise.all([
      l1.readContract({
        ...governor,
        functionName: "proposalDeadline",
        args: [proposalId],
      }),
      l1.readContract({ ...governor, functionName: "votingPeriod" }),
      l1.readContract({ ...governor, functionName: "votingDelay" }),
    ])
      .then(([deadline, period, delay]) => deadline - period - delay)
      .catch(() => null);
    if (
      estimate !== null &&
      estimate !== hint &&
      estimate >= deployment.governorDeployBlock &&
      estimate <= head
    ) {
      derived = (await created(estimate, estimate)).at(-1);
    }
  }
  // After a failed read, the next attempt reads the blocks above the settled ones the failed
  // attempt read with no match, then goes on below them. A finished scan leaves nothing behind.
  let progress = scanned.get(l1);
  if (!progress) scanned.set(l1, (progress = new Map()));
  const key = `${deployment.governor}:${proposalId}`;
  const scanRest = async () => {
    const floor = deployment.governorDeployBlock;
    const settled = head - SETTLED_DEPTH;
    const earlier = progress.get(key);
    const record = (to: bigint) => (from: bigint) => {
      if (from <= to) progress.set(key, { from, to });
    };
    if (!earlier || earlier.to > settled)
      return scanBack({ head, floor }, scan.chunk, created, record(settled));
    return (
      (await scanBack(
        { head, floor: earlier.to + BigInt(1) },
        scan.chunk,
        created
      )) ??
      (await scanBack(
        { head: earlier.from - BigInt(1), floor },
        scan.chunk,
        created,
        record(earlier.to)
      ))
    );
  };
  const log = hinted ?? derived ?? (await scanRest());
  progress.delete(key);
  if (!log)
    throw new ProposalNotFoundError(
      proposalId,
      deployment.governor,
      hintAboveHead
    );
  const {
    proposer,
    targets,
    values,
    calldatas,
    description,
    startBlock,
    endBlock,
  } = log.args;
  const descriptionBytes = decodeAbiParameters(
    PROPOSAL_CREATED_DATA,
    log.data
  )[8];
  const recomputed = hashProposal(
    targets,
    values,
    calldatas,
    hexToBytes(descriptionBytes)
  );
  if (recomputed !== proposalId)
    throw new Error(
      `ProposalCreated for ${proposalId} hashes to ${recomputed}: the RPC's log is not genuine`
    );
  return {
    proposalId,
    proposer,
    targets,
    values,
    calldatas,
    description,
    startBlock,
    endBlock,
    createdBlock: log.blockNumber,
    createdTx: log.transactionHash,
  };
}

// Calls an Arbitrum governance proposal is made of: a retryable to L2, run by an UpgradeExecutor,
// usually upgrading a proxy or running an action contract.
const ACTION_ABI = parseAbi([
  "function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
  "function unsafeCreateRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
  "function execute(address upgrade, bytes upgradeCallData) payable",
  "function executeCall(address target, bytes targetCallData) payable",
  "function upgrade(address proxy, address implementation)",
  "function upgradeAndCall(address proxy, address implementation, bytes data) payable",
  "function perform()",
]);

export interface DecodedCall {
  target: Address;
  value: bigint;
  data: Hex;
  /** Set when the calldata matched a known function. */
  functionName?: string;
  args?: readonly unknown[];
  /** The call this one carries (a retryable's L2 call, an executor's target call). */
  inner?: DecodedCall;
}

/** Best-effort, recursive decode of a proposal's actions; unknown calldata stays raw. */
export function decodeActions(
  p: Pick<VerifiedProposal, "targets" | "values" | "calldatas">
): DecodedCall[] {
  return p.targets.map((target, i) =>
    decodeCall(target, p.values[i] ?? BigInt(0), p.calldatas[i]!)
  );
}

function decodeCall(
  target: Address,
  value: bigint,
  data: Hex,
  depth = 0
): DecodedCall {
  const call: DecodedCall = { target, value, data };
  if (depth > 4) return call;
  let decoded: ReturnType<typeof decodeFunctionData<typeof ACTION_ABI>>;
  try {
    decoded = decodeFunctionData({ abi: ACTION_ABI, data });
  } catch {
    return call;
  }
  call.functionName = decoded.functionName;
  call.args = decoded.args;
  const a = decoded.args as readonly unknown[];
  switch (decoded.functionName) {
    case "createRetryableTicket":
    case "unsafeCreateRetryableTicket":
      call.inner = decodeCall(
        a[0] as Address,
        a[1] as bigint,
        a[7] as Hex,
        depth + 1
      );
      break;
    case "execute":
    case "executeCall":
      call.inner = decodeCall(
        a[0] as Address,
        BigInt(0),
        a[1] as Hex,
        depth + 1
      );
      break;
  }
  return call;
}
