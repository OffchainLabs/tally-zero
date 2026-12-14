import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: {} as { VERCEL_ENV?: string },
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@/components/l1-voting/prototype/RegistrationPrototype", () => ({
  RegistrationPrototype: () => null,
}));

import { RegistrationPrototype } from "@/components/l1-voting/prototype/RegistrationPrototype";

import L1RegistrationPrototypePage, { metadata } from "./page";

describe("prototype page metadata", () => {
  it("leaves the site suffix to the root layout's title template", () => {
    expect(metadata.title).toBe("Prototype: Your Voting Power on Ethereum");
  });
});

describe("prototype page production gate", () => {
  beforeEach(() => {
    delete mocks.env.VERCEL_ENV;
  });

  it("returns a 404 when VERCEL_ENV is production", () => {
    mocks.env.VERCEL_ENV = "production";
    expect(() => L1RegistrationPrototypePage()).toThrow(
      expect.objectContaining({
        digest: expect.stringContaining("NEXT_HTTP_ERROR_FALLBACK;404"),
      })
    );
  });

  it.each(["preview", "development", undefined] as const)(
    "renders the prototype when VERCEL_ENV is %s",
    (value) => {
      if (value) mocks.env.VERCEL_ENV = value;
      const element = L1RegistrationPrototypePage();
      expect(element.type).toBe(RegistrationPrototype);
    }
  );
});
