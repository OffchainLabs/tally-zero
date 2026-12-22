import { toHex, zeroHash } from "viem";
import { expect, it } from "vitest";

import { checkedRegistration } from "./checked-registration";

const source = toHex(1, { size: 20 });
const voter = toHex(2, { size: 20 });
const other = toHex(3, { size: 20 });

it("keeps only the requested source’s transactions", () => {
  const claim = {
    l2Delegate: source,
    l1Address: voter,
    source: "mapping",
    assertionHash: null,
    blockNumber: 1,
    timestamp: 100,
    txHash: zeroHash,
  };
  const response = {
    delegate: source,
    l2Claim: { ...claim, revoked: false },
    l1Claimers: [{ ...claim, l2Delegate: other }, claim],
    confirmedL2Block: 2,
    l2ClaimProvable: true,
    registrations: [],
  };
  expect(checkedRegistration(response, other)).toBeNull();
  expect(checkedRegistration(response, source)).toMatchObject({
    l2Claim: claim,
    l2ClaimProvable: true,
    l1Claimers: [claim],
  });
});
