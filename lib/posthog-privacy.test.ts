import { describe, expect, it } from "vitest";

import { analyticsPagePath } from "./posthog-privacy";

describe("analyticsPagePath", () => {
  it.each([
    ["/", "/"],
    ["/delegates/0xSynthetic", "/delegates"],
    ["/proposal/123", "/proposal"],
    [
      "/security-council/elections/5/contender/0xSynthetic",
      "/security-council",
    ],
  ])("reduces %s to the public section", (pathname, expected) => {
    expect(analyticsPagePath(pathname)).toBe(expected);
  });

  it.each([
    "/drafts",
    "/drafts/shared/private-slug",
    "/proposal/new",
    "/delegates/my-delegation",
    "/delegates/register",
    "/security-council/candidate",
    "/unknown",
    "//external.example/delegates",
  ])("skips %s", (pathname) => {
    expect(analyticsPagePath(pathname)).toBeNull();
  });
});
