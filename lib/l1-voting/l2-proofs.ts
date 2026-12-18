// Merkle-Patricia proofs of Arbitrum One storage, in the shape L2StateMirror verifies them.
// Ported from OffchainLabs/l1-voting-tooling (src/l2/slots.ts, src/l2/storageProofs.ts). The
// mirror checks every proof against the state root of a confirmed assertion, so these helpers only
// fetch: a wrong proof reverts on chain, it cannot count.

import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  type PublicClient,
  toHex,
} from "viem";

/** Solidity mapping slot, keccak256(abi.encode(key, slot)). Mirrors ProofHelper.mappingSlot. */
export function mappingSlot(slot: bigint, key: Address): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "uint256" }],
        [key, slot]
      )
    )
  );
}

/** Dynamic array element slot, keccak256(abi.encode(slot)) + index. Mirrors ProofHelper.arraySlot. */
export function arraySlot(slot: bigint, index: bigint): bigint {
  return (
    BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [slot]))) +
    index
  );
}

/**
 * The value is zero, so no proof is built. The mirror's trie verifies inclusion only, so an empty
 * slot (no checkpoints, no claim) is not provable. A last checkpoint worth zero is provable, but it
 * carries no voting power. Any other failure is the RPC's.
 */
export class UnprovableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnprovableError";
  }
}

const slotHex = (slot: bigint) => toHex(slot, { size: 32 });

/**
 * The answer's entry for `slot`, matched by key. An answer without one is a failed read (a plain
 * Error), not an empty slot.
 */
function entryFor(
  storageProof: readonly { key: Hex; value: bigint; proof: Hex[] }[],
  slot: bigint,
  address: Address,
  blockNumber: bigint
) {
  const entry = storageProof.find(
    (e) => typeof e.key === "string" && BigInt(e.key) === slot
  );
  if (!entry)
    throw new Error(
      `the Arbitrum RPC's proof of ${address} at block ${blockNumber} has no entry for slot ${slotHex(slot)}`
    );
  return entry;
}

/** An account proof (no storage keys), for a contract's storage root. */
export async function getAccountProof(
  l2: PublicClient,
  address: Address,
  blockNumber: bigint
): Promise<Hex[]> {
  const proof = await l2.getProof({ address, storageKeys: [], blockNumber });
  return proof.accountProof;
}

/** A storage proof of one slot. Throws UnprovableError if the slot is zero. */
export async function getStorageProof(
  l2: PublicClient,
  address: Address,
  slot: bigint,
  blockNumber: bigint
): Promise<{ value: bigint; proof: Hex[] }> {
  const proof = await l2.getProof({
    address,
    storageKeys: [slotHex(slot)],
    blockNumber,
  });
  const entry = entryFor(proof.storageProof, slot, address, blockNumber);
  if (entry.value === BigInt(0))
    throw new UnprovableError(
      `slot ${slotHex(slot)} of ${address} is empty at Arbitrum block ${blockNumber}`
    );
  return { value: entry.value, proof: entry.proof };
}

/**
 * Proofs of an OpenZeppelin checkpoints array's length slot and its last element, as
 * L2StateMirror._proveLastCheckpoint takes them, with the last checkpoint's value (the high 224
 * bits; the low 32 are its block). Throws UnprovableError when the array is empty, which the mirror
 * can't prove, or when the value is zero. The mirror can store a proven zero (readLaterVote handles
 * one that is already on chain), but there is nothing to vote with, so no proof is built for it.
 */
export async function getCheckpointProofs(
  l2: PublicClient,
  address: Address,
  arraySlotKey: bigint,
  blockNumber: bigint
): Promise<{ value: bigint; lengthProof: Hex[]; lastCheckpointProof: Hex[] }> {
  const stored = await l2.getStorageAt({
    address,
    slot: slotHex(arraySlotKey),
    blockNumber,
  });
  // A node answers an empty slot with zero; no answer at all is a failed read.
  if (stored == null)
    throw new Error(
      `the Arbitrum RPC gave no value for slot ${slotHex(arraySlotKey)} of ${address} at block ${blockNumber}`
    );
  const length = BigInt(stored);
  if (length === BigInt(0))
    throw new UnprovableError(
      `no checkpoints at slot ${slotHex(arraySlotKey)} of ${address} at Arbitrum block ${blockNumber}`
    );
  const last = arraySlot(arraySlotKey, length - BigInt(1));
  const proof = await l2.getProof({
    address,
    storageKeys: [slotHex(arraySlotKey), slotHex(last)],
    blockNumber,
  });
  const lengthEntry = entryFor(
    proof.storageProof,
    arraySlotKey,
    address,
    blockNumber
  );
  const lastEntry = entryFor(proof.storageProof, last, address, blockNumber);
  const value = lastEntry.value >> BigInt(32);
  if (value === BigInt(0))
    throw new UnprovableError(
      `the last checkpoint at slot ${slotHex(last)} of ${address} is zero at Arbitrum block ${blockNumber}`
    );
  return {
    value,
    lengthProof: lengthEntry.proof,
    lastCheckpointProof: lastEntry.proof,
  };
}
