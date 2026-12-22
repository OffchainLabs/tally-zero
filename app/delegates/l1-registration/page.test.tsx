import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/l1-voting/L1Registration", () => ({
  L1Registration: () => null,
  L1RegistrationSkeleton: () => null,
}));

import { metadata } from "./page";

describe("L1 registration page metadata", () => {
  it("leaves the site name to the root layout's title template", () => {
    expect(metadata.title).toBe("Your Voting Power on Ethereum");
  });
});
