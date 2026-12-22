import { expect, it } from "vitest";

import { sourceOptions } from "./source-options";

const wallet = "0x1111111111111111111111111111111111111111";
const source = "0x2222222222222222222222222222222222222222";
const other = "0x3333333333333333333333333333333333333333";

it.each([undefined, null, other] as const)(
  "keeps the selected row in place without an unverified badge for claim %s",
  (claim) => {
    expect(sourceOptions([source, other], source, claim, wallet)).toEqual([
      { source, namesWallet: false },
      { source: other, namesWallet: true },
    ]);
  }
);

it("shows a confirmed source even before the indexer suggests it", () => {
  expect(sourceOptions([], source, wallet, wallet)).toEqual([
    { source, namesWallet: true },
  ]);
  expect(sourceOptions([], wallet, wallet, wallet)).toEqual([]);
});
