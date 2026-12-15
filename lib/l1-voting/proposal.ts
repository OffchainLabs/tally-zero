// What an L1 proposal actually does, from the chain alone. The governor's ProposalCreated event
// carries the targets, values, calldatas and description; the proposal id is OpenZeppelin's
// hashProposal over them (L1ArbitrumGovernor.propose calls super.propose; thresholdBlock is not
// hashed), so recomputing it proves the content is the proposal's and not an indexer's story.
// Ported from the indexer repo's l1-voting-tooling (src/proposal.ts, src/contracts/logs.ts) so
// this app builds without it.

import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeAbiParameters,
  type Hex,
  keccak256,
  parseAbi,
  type PublicClient,
  toBytes,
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
 * window, oldest first; the scan stops at the first window with any.
 */
export async function scanBack<T>(
  range: { head: bigint; floor: bigint },
  chunk: bigint,
  query: (fromBlock: bigint, toBlock: bigint) => Promise<readonly T[]>
): Promise<T | undefined> {
  const zero = BigInt(0);
  const one = BigInt(1);
  const span = chunk < one ? one : chunk;
  const floor = range.floor < zero ? zero : range.floor;
  for (let to = range.head; to >= floor; ) {
    const from = to - (span - one) > floor ? to - (span - one) : floor;
    const found = (await query(from, to)).at(-1);
    if (found !== undefined) return found;
    if (from === floor) return undefined;
    to = from - one;
  }
  return undefined;
}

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

/** OpenZeppelin Governor.hashProposal. */
export function hashProposal(
  targets: readonly Address[],
  values: readonly bigint[],
  calldatas: readonly Hex[],
  description: string
): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [
          { type: "address[]" },
          { type: "uint256[]" },
          { type: "bytes[]" },
          { type: "bytes32" },
        ],
        [targets, values, calldatas, keccak256(toBytes(description))]
      )
    )
  );
}

/**
 * Whether the governor has a proposal with this id: its state(id) reverts for an unknown one.
 * Any other failure of the read (transport, RPC) is thrown, not taken as an answer.
 */
async function governorHasProposal(
  l1: PublicClient,
  governor: Address,
  proposalId: bigint
): Promise<boolean> {
  try {
    await l1.readContract({
      address: governor,
      abi: L1ArbitrumGovernorAbi,
      functionName: "state",
      args: [proposalId],
    });
    return true;
  } catch (error) {
    if (
      error instanceof BaseError &&
      error.walk((e) => e instanceof ContractFunctionRevertedError)
    )
      return false;
    throw error;
  }
}

/**
 * The proposal's content from its ProposalCreated event. Looks in `createdBlockHint` first (the
 * indexer's record of the block), then scans back from the head to the governor's deploy block in
 * windows of `chunk` blocks. The hint needs no trust: a wrong one only misses. A hint above the
 * head makes it read the head once more, uncached; if the hint is still above it, the attempt
 * ends there when `willRetry` (the caller tries again), and otherwise the scan runs without it.
 * Before scanning it reads the governor's state(id), and a revert (no such proposal) ends the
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
  const log =
    hinted ??
    (await scanBack(
      { head, floor: deployment.governorDeployBlock },
      scan.chunk,
      created
    ));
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
  const recomputed = hashProposal(targets, values, calldatas, description);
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
