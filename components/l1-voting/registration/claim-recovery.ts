import {
  type Address,
  type Hex,
  isAddressEqual,
  type PublicClient,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  withRetry,
} from "viem";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { readPending, savePending } from "../vote/pending-step";

export type ClaimClient = Pick<
  PublicClient,
  | "waitForTransactionReceipt"
  | "readContract"
  | "getTransaction"
  | "getTransactionReceipt"
  | "getTransactionCount"
  | "getBlockNumber"
>;

export function readClaim(
  client: ClaimClient,
  mapping: Address,
  account: Address,
  blockNumber?: bigint
) {
  return client.readContract({
    address: mapping,
    abi: DelegateMappingAbi,
    functionName: "claimed",
    args: [account],
    blockNumber,
  });
}

// Once a cancellation mines, the provider may forget the original transaction.
// Record its actual nonce when available, never the wallet's estimated next one.
export async function rememberNonce(
  client: ClaimClient,
  slot: string,
  account: Address,
  mapping: Address,
  hash: Hex
) {
  try {
    const tx = await withRetry(() => client.getTransaction({ hash }), {
      delay: 3000,
      retryCount: 4,
    });
    const entry = readPending(slot);
    if (
      entry?.kind === "claim" &&
      entry.hash === hash &&
      entry.nonce === undefined &&
      !entry.queued &&
      tx.hash === hash &&
      tx.to &&
      isAddressEqual(tx.to, mapping) &&
      isAddressEqual(tx.from, account)
    )
      savePending(slot, { ...entry, nonce: tx.nonce });
  } catch {
    // The broadcast can take time to propagate. Keep the hash for receipt checks.
  }
}

// Check the original before asking about replacements. An unavailable auxiliary
// RPC must never prevent the ordinary receipt waiter from resolving the hash.
export async function recoverClaim(
  client: ClaimClient,
  account: Address,
  mapping: Address,
  hash: Hex,
  nonce: number
): Promise<
  TransactionReceipt | { blockNumber: bigint; observed: Address } | null
> {
  try {
    const receipt = await client.getTransactionReceipt({ hash });
    return receipt.transactionHash === hash ? receipt : null;
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) return null;
  }
  try {
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const count = await client.getTransactionCount({
      address: account,
      blockNumber,
    });
    if (count <= nonce) return null;
    // Only a mined nonce rules out the original landing later. A speed-up may
    // have executed the same claim, so keep the value observed at that head.
    const observed = await readClaim(client, mapping, account, blockNumber);
    return { blockNumber, observed };
  } catch {
    return null;
  }
}
