import { describe, expect, it, vi } from "vitest";

vi.mock("@/env", () => ({ env: {} }));
vi.mock("@/components/l1-voting/prototype/RegistrationPrototype", () => ({
  RegistrationPrototype: () => null,
}));

import { metadata } from "./page";

describe("prototype page metadata", () => {
  it("leaves the site suffix to the root layout's title template", () => {
    expect(metadata.title).toBe("Prototype: Your Voting Power on Ethereum");
  });
});
