import {
  type Address,
  type Hex,
  isAddressEqual,
  type PublicClient,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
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
    const tx = await client.getTransaction({ hash });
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

// A timeout or a missing hash alone cannot tell us whether another send is safe.
// A mined transaction consuming the same nonce rules out the original landing later.
export async function replacedClaim(
  client: ClaimClient,
  account: Address,
  mapping: Address,
  hash: Hex,
  nonce: number,
  replacement?: Hex
) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  if (replacement) {
    const original = await client
      .getTransaction({ hash })
      .catch((error: unknown) => {
        if (error instanceof TransactionNotFoundError) return null;
        throw error;
      });
    if (
      original &&
      (original.hash !== hash ||
        original.nonce !== nonce ||
        !isAddressEqual(original.from, account))
    )
      return false;
    const tx = await client.getTransaction({ hash: replacement });
    if (
      tx.hash !== replacement ||
      tx.hash === hash ||
      tx.blockNumber == null ||
      tx.blockNumber > blockNumber ||
      tx.nonce !== nonce ||
      !isAddressEqual(tx.from, account)
    )
      return false;
  }
  const count = await client.getTransactionCount({
    address: account,
    blockNumber,
  });
  if (count <= nonce) return false;
  try {
    await client.getTransactionReceipt({ hash });
    return false; // Let the normal receipt path handle success or revert.
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
  }
  await readClaim(client, mapping, account, blockNumber);
  return true;
}
