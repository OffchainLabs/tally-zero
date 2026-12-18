import { type Hex, isHash } from "viem";

/** A recovery hint only. Never persist signatures, proofs or wallet call data. */
export type PendingStep = {
  kind: "proofs" | "claim" | "vote";
  hash: Hex;
  queued: boolean;
  support: number;
  /** The proposal whose panel sent it. A claim's entry is shared across proposals, its choice is not. */
  proposal?: string;
};

const fallback = new Map<string, PendingStep>();
export function readPending(key: string): PendingStep | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return fallback.get(key) ?? null;
    const entry = JSON.parse(raw);
    if (
      (entry?.kind === "vote" ||
        entry?.kind === "proofs" ||
        entry?.kind === "claim") &&
      typeof entry.queued === "boolean" &&
      typeof entry.hash === "string" &&
      isHash(entry.hash) &&
      [0, 1, 2].includes(entry.support) &&
      (entry.proposal === undefined || typeof entry.proposal === "string")
    )
      return entry;
  } catch {
    return fallback.get(key) ?? null;
  }
  return null;
}

export function savePending(key: string, entry: PendingStep | null) {
  try {
    if (entry) sessionStorage.setItem(key, JSON.stringify(entry));
    else sessionStorage.removeItem(key);
    fallback.delete(key);
  } catch {
    if (entry) fallback.set(key, entry);
    else fallback.delete(key);
  }
}
