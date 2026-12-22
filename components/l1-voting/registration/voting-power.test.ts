import { getAddress } from "viem";
import { expect, it } from "vitest";

import { selfDelegatedVotes } from "./voting-power";

const wallet = getAddress("0x1111111111111111111111111111111111111111");
const other = getAddress("0x2222222222222222222222222222222222222222");

it("keeps an unread balance distinct from a delegation to another wallet", () => {
  expect(selfDelegatedVotes(BigInt(5), undefined, wallet)).toBeUndefined();
  const delegated = { delegatesTo: other, balance: BigInt(8) };
  expect(selfDelegatedVotes(BigInt(5), delegated, wallet)).toBe(BigInt(0));
});

it("never counts more self-delegated power than either the balance or the votes", () => {
  const own = { delegatesTo: wallet, balance: BigInt(8) };
  expect(selfDelegatedVotes(BigInt(5), own, wallet)).toBe(BigInt(5));
  expect(selfDelegatedVotes(BigInt(12), own, wallet)).toBe(BigInt(8));
});
