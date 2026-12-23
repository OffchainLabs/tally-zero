import {
  type Hex,
  type PublicClient,
  type ReplacementReason,
  type TransactionReceipt,
  WaitForTransactionReceiptTimeoutError,
} from "viem";

export class TxCancelledError extends Error {}

/**
 * Waits for a sent transaction's receipt. The wallet can speed it up (repriced: same call, new
 * hash), and the receipt is then the repriced copy's, so check `transactionHash` for the hash that
 * was mined. A cancel, or a replacement with a different call, throws: viem resolves with the
 * replacement's receipt, whose success says nothing about the call that was sent.
 */
export async function waitForSentTx(
  client: Pick<
    PublicClient,
    "waitForTransactionReceipt" | "getTransactionReceipt"
  >,
  hash: Hex,
  /** Advance the vote runner’s block even when a replacement cancelled the original call. */
  onMined?: (block: bigint) => void
): Promise<TransactionReceipt> {
  const replaced: { reason: ReplacementReason | null } = { reason: null };
  let receipt: TransactionReceipt;
  try {
    receipt = await client.waitForTransactionReceipt({
      hash,
      onReplaced: ({ reason }) => {
        replaced.reason = reason;
      },
    });
  } catch (error) {
    if (!(error instanceof WaitForTransactionReceiptTimeoutError)) throw error;
    // viem polls once for all waits on one hash, and stops when the first of them
    // times out. The others then never hear of a receipt that is there.
    const found = await client
      .getTransactionReceipt?.({ hash })
      .catch(() => null);
    if (found?.transactionHash !== hash) throw error;
    receipt = found;
  }
  onMined?.(receipt.blockNumber);
  if (replaced.reason === "cancelled")
    throw new TxCancelledError("The transaction was cancelled in your wallet.");
  if (replaced.reason === "replaced")
    throw new Error(
      "The transaction was replaced in your wallet by a different one."
    );
  return receipt;
}
