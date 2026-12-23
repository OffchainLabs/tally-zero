import {
  type Address,
  type Hex,
  isAddress,
  isAddressEqual,
  isHash,
  maxUint256,
} from "viem";

import type { PinnedDeployment } from "@/lib/l1-voting/trust";

/** A recovery hint only. Never persist signatures, proofs or wallet call data. */
export type PendingStep = {
  hash: Hex;
  queued: boolean;
  support: number;
  /** Only the originating proposal can restore this ballot choice. */
  proposal?: string;
} & (
  | {
      kind: "proofs";
      /** Older entries predate the shared assertion key and call digest. */
      assertionHash?: Hex;
      callId?: Hex;
    }
  /** Only true after verifying the receipt here. Recheck a stored hint after reload. */
  | { kind: "vote"; mined?: true | "restored" }
  | {
      kind: "claim";
      delegate: Address;
      replaced?: Address | null;
      nonce?: number;
    }
);

// Keep verified receipts in memory. A failed write or removal must override stale storage.
const memory = new Map<string, PendingStep | null>();
export function readPending(key: string): PendingStep | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (
      (entry?.kind === "vote" ||
        (entry?.kind === "proofs" &&
          [entry.assertionHash, entry.callId].every(
            (value) =>
              value === undefined ||
              (typeof value === "string" && isHash(value))
          )) ||
        (entry?.kind === "claim" &&
          typeof entry.delegate === "string" &&
          isAddress(entry.delegate) &&
          (entry.nonce === undefined ||
            (Number.isSafeInteger(entry.nonce) && entry.nonce >= 0)) &&
          (entry.replaced == null ||
            (typeof entry.replaced === "string" &&
              isAddress(entry.replaced))))) &&
      typeof entry.queued === "boolean" &&
      typeof entry.hash === "string" &&
      isHash(entry.hash) &&
      [0, 1, 2].includes(entry.support) &&
      (entry.proposal === undefined || typeof entry.proposal === "string")
    )
      return { ...entry, mined: entry.mined === true ? "restored" : undefined };
  } catch {}
  return null;
}

// The wallet may answer after the submitting panel has been replaced.
const voteChanges = new EventTarget();
export function watchVote(
  key: string,
  update: (entry: PendingStep | null) => void
) {
  const sync = () => update(readPending(key));
  voteChanges.addEventListener(key, sync);
  return () => voteChanges.removeEventListener(key, sync);
}

export function savePending(key: string, entry: PendingStep | null) {
  memory.set(key, entry);
  try {
    if (entry) sessionStorage.setItem(key, JSON.stringify(entry));
    else sessionStorage.removeItem(key);
    if (entry?.kind !== "vote" || !entry.mined) memory.delete(key);
  } catch {}
  if (entry?.kind !== "proofs") voteChanges.dispatchEvent(new Event(key));
}

// Shared across mounted panels in this tab. A queued mutation could run a second
// wallet request later, so reject competing prompts synchronously instead.
const prompts = new Set<string>();
export const promptBusy =
  "Another wallet request is in progress. Check it before continuing.";

export async function promptOnce<T>(
  key: string,
  request: () => Promise<T>
): Promise<T | null> {
  if (prompts.has(key)) return null;
  prompts.add(key);
  try {
    return await request();
  } finally {
    prompts.delete(key);
  }
}

const key = (...parts: unknown[]) => parts.join(":").toLowerCase();

/** The same Ethereum claim can be submitted from registration or voting. */
export const claimKey = (
  chainId: number,
  mapping: Address | undefined,
  account: Address | undefined
) => key("l1-vote-claim", chainId, mapping, account);

function parseProposalId(value: string) {
  try {
    const id = BigInt(value);
    return value.trim() && id >= BigInt(0) && id <= maxUint256 ? id : null;
  } catch {
    return null;
  }
}

export type VoteIdentity = {
  chainId: number;
  deployment: PinnedDeployment | null | undefined;
  proposalId: string;
  address: Address | undefined;
  forDelegate: Address | null;
  voter: Address | undefined;
  authorizing: boolean;
};

export function voteScope(options: VoteIdentity) {
  const { chainId, deployment, address, forDelegate, voter, authorizing } =
    options;
  // A ballot belongs to the account, proofs to the pair, and a claim to the sender across proposals.
  const { governor, l1DelegateMapping, stateMirror } = deployment ?? {};
  const proposal = parseProposalId(options.proposalId);
  const voteKey = key("l1-vote", chainId, governor, proposal, address);
  // The proposal key restores the original panel before its first read. Once
  // the assertion is known, other proposals can find the same proof as well.
  const proposalProofKey = (id: string | bigint | null) =>
    key("l1-vote", chainId, governor, id, address, forDelegate, voter);
  const proofKey = (assertion: Hex) =>
    key(
      "l1-vote-proofs",
      chainId,
      stateMirror,
      address,
      forDelegate,
      voter,
      assertion
    );
  const keys = {
    vote: voteKey,
    proofs: proposalProofKey(proposal),
    claim: claimKey(chainId, l1DelegateMapping, address),
  };
  const runFor = key(keys.proofs, l1DelegateMapping, stateMirror, authorizing);
  function slots(entry: PendingStep) {
    if (entry.kind !== "proofs" || !entry.assertionHash)
      return [keys[entry.kind]];
    return [
      proposalProofKey(entry.proposal ?? proposal),
      proofKey(entry.assertionHash),
    ];
  }
  const recover = (assertion?: Hex) => {
    if (proposal === null || !address || !deployment || !forDelegate || !voter)
      return null;
    const kinds: PendingStep["kind"][] = authorizing
      ? ["proofs"]
      : ["vote", "proofs", "claim"];
    for (const kind of kinds) {
      const entry = readPending(keys[kind]);
      if (kind === "proofs" && assertion) {
        const shared = readPending(proofKey(assertion));
        for (const proof of [shared, entry]) {
          if (
            proof?.kind === "proofs" &&
            proof.assertionHash?.toLowerCase() === assertion.toLowerCase()
          )
            return proof;
        }
        // A legacy proposal record has no assertion to compare.
        if (entry?.kind === "proofs" && !entry.assertionHash) return entry;
        continue;
      }
      if (entry?.kind === kind) return entry;
    }
    return null;
  };
  const otherClaim = (entry: PendingStep) =>
    entry.kind === "claim" &&
    (!forDelegate || !isAddressEqual(entry.delegate, forDelegate));
  const proofCall = (assertion: Hex, id: Hex) => key(proofKey(assertion), id);
  return {
    proposal,
    voteKey,
    proofKey,
    proofCall,
    keys,
    runFor,
    slots,
    recover,
    otherClaim,
  };
}
