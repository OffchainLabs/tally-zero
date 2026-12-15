import { describe, expect, it } from "vitest";

import { safeAppHref } from "./safe";

const SAFE = "0x00000000000000000000000000000000000000aa" as const;

describe("safeAppHref", () => {
  it("links a Safe's home and queue in Safe{Wallet} by chain prefix", () => {
    expect(safeAppHref(42161, SAFE, "home")).toBe(
      `https://app.safe.global/home?safe=arb1:${SAFE}`
    );
    expect(safeAppHref(1, SAFE, "queue")).toBe(
      `https://app.safe.global/transactions/queue?safe=eth:${SAFE}`
    );
  });

  it("has no link on a chain Safe{Wallet} doesn't serve", () => {
    expect(safeAppHref(412346, SAFE, "home")).toBeNull();
  });
});
