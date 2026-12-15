// A Safe's reads and links. The app never builds, signs, approves or executes a Safe transaction:
// a step the Safe sends goes to its own queue in Safe{Wallet}, where each signer checks the
// decoded call and signs it there.

import { type Address, parseAbi } from "viem";

export const SAFE_ABI = parseAbi([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
]);

/** Safe's own app, where a Safe's signers see and sign its transactions. */
export const SAFE_WALLET = "Safe{Wallet}";

/** Safe{Wallet}'s prefix for each chain it serves here. The local chains have none. */
const SAFE_APP_PREFIX: Readonly<Record<number, string>> = {
  1: "eth",
  42161: "arb1",
};

/** The Safe in Safe{Wallet}: its home page, or its queue of transactions to sign. */
export function safeAppHref(
  chainId: number,
  safe: Address,
  page: "home" | "queue"
): string | null {
  const prefix = SAFE_APP_PREFIX[chainId];
  if (!prefix) return null;
  const path = page === "home" ? "home" : "transactions/queue";
  return `https://app.safe.global/${path}?safe=${prefix}:${safe}`;
}
