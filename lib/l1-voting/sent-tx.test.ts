import type {
  Hex,
  ReplacementReason,
  ReplacementReturnType,
  TransactionReceipt,
  WaitForTransactionReceiptParameters,
} from "viem";
import { describe, expect, it } from "vitest";

import { waitForSentTx } from "./sent-tx";

const SENT = `0x${"aa".repeat(32)}` as Hex;
const MINED = `0x${"bb".repeat(32)}` as Hex;

/** A client whose wait reports the sent transaction as replaced for `reason`, or mined as sent. */
function client(reason: ReplacementReason | null) {
  return {
    waitForTransactionReceipt: async ({
      onReplaced,
    }: WaitForTransactionReceiptParameters) => {
      const receipt = {
        status: "success",
        transactionHash: reason ? MINED : SENT,
      } as TransactionReceipt;
      if (reason)
        onReplaced?.({
          reason,
          transactionReceipt: receipt,
        } as ReplacementReturnType);
      return receipt;
    },
  } as unknown as Parameters<typeof waitForSentTx>[0];
}

describe("waitForSentTx", () => {
  it("returns the receipt of a transaction mined as sent", async () => {
    const receipt = await waitForSentTx(client(null), SENT);
    expect(receipt.transactionHash).toBe(SENT);
  });

  it("returns the repriced copy's receipt when the wallet sped it up", async () => {
    const receipt = await waitForSentTx(client("repriced"), SENT);
    expect(receipt.transactionHash).toBe(MINED);
  });

  it("throws when the wallet cancelled it", async () => {
    await expect(waitForSentTx(client("cancelled"), SENT)).rejects.toThrow(
      "The transaction was cancelled in your wallet."
    );
  });

  it("throws when the wallet replaced it with a different call", async () => {
    await expect(waitForSentTx(client("replaced"), SENT)).rejects.toThrow(
      "The transaction was replaced in your wallet by a different one."
    );
  });
});
