// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/trust";
import { toHex, zeroAddress, zeroHash } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import { claimKey, savePending, voteScope, watchVote } from "./pending-step";

const identity = {
  chainId: 1,
  deployment: { governor: toHex(2, { size: 20 }) } as PinnedDeployment,
  proposalId: "7",
  address: zeroAddress,
  voter: zeroAddress,
  forDelegate: zeroAddress,
  authorizing: false,
};
const vote = {
  kind: "vote",
  hash: zeroHash,
  support: 0,
  queued: false,
} as const;
const scope = voteScope(identity);

afterEach(() => sessionStorage.clear());

it("delivers a late hash only to observers of the same ballot", () => {
  const update = vi.fn();
  const stop = watchVote(scope.voteKey, update);
  savePending(voteScope({ ...identity, proposalId: "8" }).voteKey, vote);
  expect(update).not.toHaveBeenCalled();
  savePending(voteScope({ ...identity, proposalId: "0x7" }).voteKey, vote);
  expect(update).toHaveBeenCalledWith(expect.objectContaining(vote));
  stop();
  savePending(scope.voteKey, null);
  expect(update).toHaveBeenCalledOnce();
});

it("shares a proof only across matching assertions and pairs", () => {
  const proof = { ...vote, kind: "proofs", assertionHash: zeroHash } as const;
  for (const slot of scope.slots(proof)) savePending(slot, proof);
  const next = { ...identity, proposalId: "8" };
  expect(voteScope(next).recover(zeroHash)).toMatchObject(proof);
  expect(voteScope(next).recover(toHex(1, { size: 32 }))).toBeNull();
  const other = { ...next, forDelegate: toHex(1, { size: 20 }) };
  expect(voteScope(other).recover(zeroHash)).toBeNull();
});

it("uses the current assertion even when the proposal has an older proof", () => {
  const old = { ...vote, kind: "proofs", assertionHash: zeroHash } as const;
  for (const key of scope.slots(old)) savePending(key, old);
  const assertionHash = toHex(1, { size: 32 });
  expect(scope.recover()).toMatchObject(old);
  expect(scope.recover(assertionHash)).toBeNull();
  const other = voteScope({ ...identity, proposalId: "8" });
  const current = { ...old, assertionHash, hash: toHex(2, { size: 32 }) };
  for (const key of other.slots(current)) savePending(key, current);
  expect(scope.recover(assertionHash)).toMatchObject(current);
  expect(scope.recover(zeroHash)).toMatchObject(old);
});

it("notifies registration when a matching claim is queued and cleared", () => {
  const mapping = toHex(3, { size: 20 });
  const delegate = toHex(4, { size: 20 });
  const deployment = { ...identity.deployment, l1DelegateMapping: mapping };
  const { keys } = voteScope({ ...identity, deployment });
  const update = vi.fn();
  const stop = watchVote(claimKey(1, mapping, identity.address), update);
  const claim = { ...vote, kind: "claim", delegate, queued: true } as const;
  savePending(claimKey(1, mapping, delegate), claim);
  expect(update).not.toHaveBeenCalled();
  savePending(keys.claim, claim);
  expect(update).toHaveBeenCalledWith(expect.objectContaining(claim));
  savePending(keys.claim, null);
  expect(update).toHaveBeenLastCalledWith(null);
  stop();
});
