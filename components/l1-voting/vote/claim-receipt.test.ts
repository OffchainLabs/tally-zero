// @vitest-environment jsdom
import { toHex, zeroHash } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import { CLAIM_HOLD_MS, claimReceipt, saveClaimReceipt } from "./claim-receipt";
import { claimKey } from "./pending-step";

afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
});

it("holds the receipt only for its signing account, chain and mapping while reads catch up", () => {
  vi.useFakeTimers();
  const mapping = toHex(1, { size: 20 });
  const account = toHex(2, { size: 20 });
  const names = toHex(3, { size: 20 });
  const slot = claimKey(1, mapping, account);
  const receipt = {
    hash: zeroHash,
    names,
    replaced: null,
    block: BigInt(12),
    at: Date.now(),
  };
  saveClaimReceipt(slot, receipt);
  expect(claimReceipt(slot)).toEqual(receipt);
  expect(claimReceipt(claimKey(42161, mapping, account))).toBeNull();
  expect(claimReceipt(claimKey(1, names, account))).toBeNull();
  expect(claimReceipt(claimKey(1, mapping, names))).toBeNull();
  vi.advanceTimersByTime(CLAIM_HOLD_MS);
  expect(claimReceipt(slot)).toBeNull();
});
