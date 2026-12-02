// A Safe's own multi-owner path for one call: build the Safe transaction, collect owner approvals
// on chain (approveHash), and execute once the threshold is met with pre-validated signatures.
// Works with any owner wallet and no off-chain service.

import {
  type Address,
  concatHex,
  hashTypedData,
  type Hex,
  pad,
  parseAbi,
  type PublicClient,
  zeroAddress,
} from "viem";

export const SAFE_ABI = parseAbi([
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function approvedHashes(address owner, bytes32 hash) view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function approveHash(bytes32 hashToApprove)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures) payable returns (bool)",
]);

export interface SafeCall {
  to: Address;
  data: Hex;
}

export interface SafeTxState {
  safe: Address;
  call: SafeCall;
  nonce: bigint;
  safeTxHash: Hex;
  threshold: number;
  owners: Address[];
  /** Owners whose approval is recorded on chain. */
  approvedBy: Address[];
}

/** The call as `execTransaction` arguments, minus the signatures (no refunds, plain CALL). */
export function execArgs(call: SafeCall) {
  return [
    call.to,
    BigInt(0),
    call.data,
    0,
    BigInt(0),
    BigInt(0),
    BigInt(0),
    zeroAddress,
    zeroAddress,
  ] as const;
}

/** The Safe's own transaction hash is not the hash of the transaction the page built */
export class SafeTxHashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeTxHashError";
  }
}

/**
 * The Safe's state for `call` at its current nonce. The hash owners approve is the Safe's own
 * `getTransactionHash` answer, and it must equal the EIP-712 hash built here for `chainId`, so an
 * RPC cannot pass off the hash of another call, Safe or chain. The nonce is not covered: it comes
 * from the same RPC, and a wrong one gives a matching hash for this call at that nonce.
 */
export async function readSafeTx(
  client: PublicClient,
  safe: Address,
  call: SafeCall,
  chainId: number
): Promise<SafeTxState> {
  const read = <T>(functionName: string, args: readonly unknown[] = []) =>
    client.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: functionName as never,
      args: args as never,
    }) as Promise<T>;
  const [nonce, threshold, owners] = await Promise.all([
    read<bigint>("nonce"),
    read<bigint>("getThreshold"),
    read<Address[]>("getOwners"),
  ]);
  const safeTxHash = await read<Hex>("getTransactionHash", [
    ...execArgs(call),
    nonce,
  ]);
  const typedData = safeTxTypedData({ safe, call, nonce }, chainId);
  if (safeTxHash !== hashTypedData(typedData)) {
    // Safes before 1.3.0 hash with a domain that has no chain id.
    const before130 = hashTypedData({
      ...typedData,
      domain: { verifyingContract: safe },
    });
    throw new SafeTxHashError(
      safeTxHash === before130
        ? "This Safe is older than version 1.3.0, which this page does not support."
        : "The Safe's transaction hash does not match the transaction this page built, so nothing was sent. Your Arbitrum One RPC may be returning wrong data."
    );
  }
  const approvals = await Promise.all(
    owners.map((o) => read<bigint>("approvedHashes", [o, safeTxHash]))
  );
  return {
    safe,
    call,
    nonce,
    safeTxHash,
    threshold: Number(threshold),
    owners,
    approvedBy: owners.filter((_, i) => approvals[i]! > BigInt(0)),
  };
}

/**
 * Pre-validated signatures (v = 1) for the approving owners, plus the executor if it is an owner:
 * Safe counts msg.sender's own v = 1 entry as its approval. Sorted by owner, as Safe requires.
 */
export function prevalidatedSignatures(
  state: Pick<SafeTxState, "owners" | "approvedBy">,
  executor?: Address
): Hex {
  const all = new Map<string, Address>();
  for (const a of state.approvedBy) all.set(a.toLowerCase(), a);
  if (
    executor &&
    state.owners.some((o) => o.toLowerCase() === executor.toLowerCase())
  )
    all.set(executor.toLowerCase(), executor);
  const sorted = [...all.values()].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : 1
  );
  return concatHex(
    sorted.map((owner) =>
      concatHex([pad(owner, { size: 32 }), pad("0x00", { size: 32 }), "0x01"])
    )
  );
}

/** The SafeTx as EIP-712 typed data (Safe >= 1.3 domain), whose hash is `safeTxHash`. */
export function safeTxTypedData(
  state: Pick<SafeTxState, "safe" | "call" | "nonce">,
  chainId: number
) {
  const [
    to,
    value,
    data,
    operation,
    safeTxGas,
    baseGas,
    gasPrice,
    gasToken,
    refundReceiver,
  ] = execArgs(state.call);
  return {
    domain: { chainId, verifyingContract: state.safe },
    types: {
      SafeTx: [
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "data", type: "bytes" },
        { name: "operation", type: "uint8" },
        { name: "safeTxGas", type: "uint256" },
        { name: "baseGas", type: "uint256" },
        { name: "gasPrice", type: "uint256" },
        { name: "gasToken", type: "address" },
        { name: "refundReceiver", type: "address" },
        { name: "nonce", type: "uint256" },
      ],
    },
    primaryType: "SafeTx",
    message: {
      to,
      value,
      data,
      operation,
      safeTxGas,
      baseGas,
      gasPrice,
      gasToken,
      refundReceiver,
      nonce: state.nonce,
    },
  } as const;
}

/** Approvals counted if `executor` executes now. */
export function approvalsIfExecutedBy(
  state: SafeTxState,
  executor: Address | undefined
): number {
  const set = new Set(state.approvedBy.map((a) => a.toLowerCase()));
  if (
    executor &&
    state.owners.some((o) => o.toLowerCase() === executor.toLowerCase())
  )
    set.add(executor.toLowerCase());
  return set.size;
}
