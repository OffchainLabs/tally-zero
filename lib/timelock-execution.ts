/**
 * Executing a ready timelock operation from its scheduled calls: which entry
 * point produced its id (`execute` or `executeBatch`), the calldata, and the
 * ETH the execution needs.
 */

import {
  ADDRESSES,
  decodeRetryableTicket,
  hashOperation,
  hashOperationBatch,
  prepareTimelockBatchCalldata,
  prepareTimelockExecuteCalldata,
} from "@gzeoneth/gov-tracker";
import { BigNumber } from "ethers";
import { type Address, type Hex, parseAbi, size } from "viem";
import { mainnet } from "viem/chains";

import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import { addressesEqual } from "@/lib/address-utils";

export interface TimelockCall {
  target: string;
  /** Decimal string */
  value: string;
  data: string;
}

/** One scheduled timelock operation, as the execute button takes it */
export interface TimelockExecution {
  operationId: string;
  timelockAddress: string;
  calls: TimelockCall[];
  predecessor: string;
  /** Known salt; checked against the operation id before it is used */
  salt?: string | null;
  /** The timelock's chain; the wallet is switched to it before sending */
  chainId?: number;
}

export type TimelockEntryPoint = "execute" | "executeBatch";

/** A timelock contract on the one chain where it lives */
export interface KnownTimelock {
  address: string;
  chainId: number;
}

/** The governance timelocks, each on the one chain where it lives */
const KNOWN_TIMELOCKS: readonly KnownTimelock[] = [
  {
    address: ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK,
    chainId: ARBITRUM_CHAIN_ID,
  },
  {
    address: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
    chainId: ARBITRUM_CHAIN_ID,
  },
  { address: ADDRESSES.L1_TIMELOCK, chainId: mainnet.id },
];

/**
 * Whether this address on this chain is one of the governance timelocks, or
 * `governorTimelock`: the L1 voting governor's, read from the pinned governor
 * (see `useL1VotingTimelock`), never from the indexer.
 */
export function isKnownTimelock(
  address: string,
  chainId: number,
  governorTimelock?: KnownTimelock
): boolean {
  const known = governorTimelock
    ? [...KNOWN_TIMELOCKS, governorTimelock]
    : KNOWN_TIMELOCKS;
  return known.some(
    (known) =>
      known.chainId === chainId && addressesEqual(known.address, address)
  );
}

export const ZERO_BYTES32 = `0x${"0".repeat(64)}`;

function batchParams(execution: TimelockExecution, salt: string) {
  return {
    targets: execution.calls.map((c) => c.target),
    values: execution.calls.map((c) => BigNumber.from(c.value)),
    payloads: execution.calls.map((c) => c.data),
    predecessor: execution.predecessor,
    salt,
  };
}

function singleParams(execution: TimelockExecution, salt: string) {
  const [call] = execution.calls;
  return {
    target: call.target,
    value: BigNumber.from(call.value),
    data: call.data,
    predecessor: execution.predecessor,
    salt,
  };
}

/** The id each entry point would schedule these calls under */
export function computeOperationIds(
  execution: TimelockExecution,
  salt: string
): { execute: string | null; executeBatch: string } {
  return {
    execute:
      execution.calls.length === 1
        ? hashOperation(singleParams(execution, salt))
        : null,
    executeBatch: hashOperationBatch(batchParams(execution, salt)),
  };
}

/**
 * Which entry point these calls and salt hash to the operation id under, or
 * null when the salt is wrong. One call may have been scheduled either way: a
 * governor queues even a single call with `scheduleBatch`.
 */
export function matchEntryPoint(
  execution: TimelockExecution,
  salt: string
): TimelockEntryPoint | null {
  if (execution.calls.length === 0) return null;
  const ids = computeOperationIds(execution, salt);
  const expected = execution.operationId.toLowerCase();
  if (ids.execute?.toLowerCase() === expected) return "execute";
  if (ids.executeBatch.toLowerCase() === expected) return "executeBatch";
  return null;
}

/** The known salt if it matches, else the zero salt most operations use */
export function findKnownSalt(
  execution: TimelockExecution
): { salt: string; entryPoint: TimelockEntryPoint } | null {
  for (const salt of [execution.salt, ZERO_BYTES32]) {
    if (!salt) continue;
    const entryPoint = matchEntryPoint(execution, salt);
    if (entryPoint) return { salt, entryPoint };
  }
  return null;
}

/** The execute transaction's target and calldata */
export function encodeTimelockExecution(
  execution: TimelockExecution,
  salt: string,
  entryPoint: TimelockEntryPoint
): { to: Address; data: Hex } {
  const prepared =
    entryPoint === "execute"
      ? prepareTimelockExecuteCalldata(
          execution.timelockAddress,
          singleParams(execution, salt),
          execution.operationId
        )
      : prepareTimelockBatchCalldata(
          execution.timelockAddress,
          batchParams(execution, salt),
          execution.operationId
        );
  return { to: prepared.to as Address, data: prepared.data as Hex };
}

function isRetryableCall(call: TimelockCall): boolean {
  return addressesEqual(call.target, ADDRESSES.RETRYABLE_TICKET_MAGIC);
}

/**
 * Only the Core L1 timelock (`L1ArbitrumTimelock`) turns a call to the magic
 * address into a retryable ticket. On the L2 timelocks, and on a plain
 * `ArbitrumTimelock` such as the L1 voting governor's, it is an ordinary call.
 */
function createsRetryables(execution: TimelockExecution): boolean {
  return (
    execution.chainId === mainnet.id &&
    addressesEqual(execution.timelockAddress, ADDRESSES.L1_TIMELOCK)
  );
}

/** Whether a call creates a retryable, so its ETH is priced at execution */
export function hasRetryableCalls(execution: TimelockExecution): boolean {
  return createsRetryables(execution) && execution.calls.some(isRetryableCall);
}

const INBOX_ABI = parseAbi([
  "function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)",
]);

/** The reads `timelockExecutionValue` makes; a viem public client fits */
export interface ExecutionValueClient {
  getGasPrice(): Promise<bigint>;
  getBalance(args: { address: Address }): Promise<bigint>;
  readContract(args: {
    address: Address;
    abi: typeof INBOX_ABI;
    functionName: "calculateRetryableSubmissionFee";
    args: readonly [bigint, bigint];
  }): Promise<bigint>;
}

/**
 * The ETH an execution sends: what its calls need, less what the timelock
 * already holds, never below zero. The timelock pays every call, and every
 * retryable ticket, out of its own balance, which `msg.value` only tops up.
 */
export async function timelockExecutionValue(
  execution: TimelockExecution,
  client: ExecutionValueClient
): Promise<bigint> {
  const required = await timelockExecutionCost(execution, client);
  if (required === BigInt(0)) return required;
  const balance = await client.getBalance({
    address: execution.timelockAddress as Address,
  });
  return required > balance ? required - balance : BigInt(0);
}

/**
 * The ETH an execution's calls need. On the Core L1 timelock, a call to the
 * retryable magic address costs twice the submission fee at today's gas price,
 * the L2 gas, and the L2 call value, as gov-tracker's
 * `calculateRetryableExecutionValue` prices it. The fee is read only from the
 * Arbitrum One or Nova inbox; any other inbox throws. Every other call costs
 * its scheduled value.
 */
async function timelockExecutionCost(
  execution: TimelockExecution,
  client: ExecutionValueClient
): Promise<bigint> {
  const sumScheduled = () =>
    execution.calls.reduce((total, c) => total + BigInt(c.value), BigInt(0));
  if (!hasRetryableCalls(execution)) return sumScheduled();

  const gasPrice = await client.getGasPrice();
  const values = await Promise.all(
    execution.calls.map(async (call) => {
      if (!isRetryableCall(call)) return BigInt(call.value);
      const ticket = decodeRetryableTicket(call.data);
      if (!ticket) throw new Error("Cannot decode a retryable ticket call");
      if (ticket.chain !== "arb1" && ticket.chain !== "nova") {
        throw new Error(
          `Retryable ticket goes through an unknown inbox ${ticket.targetInbox}`
        );
      }
      const submissionFee = await client.readContract({
        address: ticket.targetInbox as Address,
        abi: INBOX_ABI,
        functionName: "calculateRetryableSubmissionFee",
        args: [BigInt(size(ticket.l2Calldata as Hex)), gasPrice],
      });
      return (
        submissionFee * BigInt(2) +
        BigInt(ticket.gasLimit) * BigInt(ticket.maxFeePerGas) +
        BigInt(ticket.l2Value)
      );
    })
  );
  return values.reduce((total, v) => total + v, BigInt(0));
}
