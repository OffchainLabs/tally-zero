import { describe, expect, it } from "vitest";

import type { ProfileSource, ResolvedProfile } from "@/lib/siwe/types";

import { profileName } from "./use-profile-name";

const profile = (name: string | null, source: ProfileSource) =>
  ({ name, sources: { name: source } }) as unknown as ResolvedProfile;

describe("profileName", () => {
  it("says an ENS name is one", () => {
    expect(profileName(profile("treasury.eth", "ens"))).toEqual({
      name: "treasury.eth",
      from: "ens",
    });
  });

  it("calls a name saved here or imported from Tally a profile name", () => {
    expect(profileName(profile("Treasury", "owned"))).toEqual({
      name: "Treasury",
      from: "profile",
    });
    expect(profileName(profile("Treasury", "seed"))).toEqual({
      name: "Treasury",
      from: "profile",
    });
  });

  it("has nothing for no profile, no name or no source", () => {
    expect(profileName(undefined)).toBeNull();
    expect(profileName(profile(null, null))).toBeNull();
    expect(profileName(profile("  ", "owned"))).toBeNull();
    expect(profileName(profile("Treasury", null))).toBeNull();
  });
});
