// The indexer's L1 voting surface, read through the same-origin proxy. Registration status is
// read live from the chain by the indexer, so it is never cached. Votes read only the chain (see
// lib/l1-voting/later-vote.ts); the vote panel takes suggested delegates from registrations().

import type { Address, Hex } from "viem";

const BASE = "/api/governance-indexer/api/l1-voting";

export interface L1VotingDeployment {
  l1ChainId: number;
  l2ChainId: number;
  governor: Address;
  timelock: Address;
  stateMirror: Address;
  l1DelegateMapping: Address;
  l2DelegateMapping: Address;
  rollup: Address;
  multicall3: Address;
}

export interface ClaimRecord {
  source: string;
  l2Delegate: Address;
  l1Address: Address;
  assertionHash: Hex | null;
  blockNumber: number;
  timestamp: number;
  txHash: Hex;
}

export interface DelegateRegistration {
  delegate: Address;
  l2Claim: (ClaimRecord & { revoked: boolean }) | null;
  l2ClaimProvable: boolean | null;
  confirmedL2Block: number | null;
  l1Claimers: ClaimRecord[];
  registrations: ClaimRecord[];
}

export type RegisteredDelegate = ClaimRecord & { provable: boolean | null };

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      (body && typeof body.error === "string" && body.error) ||
      `Indexer request failed: ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

export const l1VotingApi = {
  deployment: () => get<L1VotingDeployment>("/deployment"),
  registration: (delegate: Address) =>
    get<DelegateRegistration>(`/registrations/${delegate}`),
  registrations: () => get<RegisteredDelegate[]>("/registrations"),
};
