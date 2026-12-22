import { type Address, type Hex, isAddress, isHash } from "viem";

// Registration and voting share a claim. Keep its receipt until the mapping
// catches up, even if the component waiting for the receipt has gone away.
// A change back to the previous target can be indistinguishable from a stale
// read, so expire the hint after three minutes.
export const CLAIM_HOLD_MS = 3 * 60_000;
export type ClaimReceipt = {
  /** A pinned mapping read can confirm the target without revealing a repriced hash. */
  hash: Hex | null;
  names: Address;
  replaced?: Address | null;
  block: bigint;
  at: number;
};

const fallback = new Map<string, string | null>();

export function saveClaimReceipt(slot: string, receipt: ClaimReceipt | null) {
  const key = slot + ":receipt";
  const value =
    receipt && JSON.stringify({ ...receipt, block: String(receipt.block) });
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
    fallback.delete(key);
  } catch {
    fallback.set(key, value);
  }
}

export function claimReceipt(slot: string): ClaimReceipt | null {
  const key = slot + ":receipt";
  try {
    const raw = fallback.has(key)
      ? fallback.get(key)
      : sessionStorage.getItem(key);
    if (!raw) return null;
    const tx = JSON.parse(raw);
    if (
      typeof tx.at !== "number" ||
      tx.at > Date.now() ||
      Date.now() - tx.at >= CLAIM_HOLD_MS ||
      (tx.hash !== null && (typeof tx.hash !== "string" || !isHash(tx.hash))) ||
      typeof tx.names !== "string" ||
      !isAddress(tx.names) ||
      !(
        tx.replaced == null ||
        (typeof tx.replaced === "string" && isAddress(tx.replaced))
      ) ||
      typeof tx.block !== "string" ||
      !/^\d{1,78}$/.test(tx.block)
    )
      return null;
    return {
      hash: tx.hash,
      names: tx.names,
      replaced: tx.replaced,
      at: tx.at,
      block: BigInt(tx.block),
    };
  } catch {
    return null;
  }
}
