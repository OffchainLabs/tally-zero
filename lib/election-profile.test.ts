import { describe, expect, it } from "vitest";

import {
  contenderPath,
  electionLabel,
  electionsNewestFirst,
  latestElectionId,
  toTwitterHandle,
  toTwitterUrl,
} from "./election-profile";

const ADDRESS = "0x358E76A0C6224dCABCe39ff395b284e7da9bf413";

const INTERNAL_TWITTER_URLS = [
  "https://twitter.com/i/web/status/1128358947772145672",
  "https://x.com/i/status/123",
  "https://x.com/I/status/123",
  "https://x.com/intent/user?screen_name=jane",
  "https://x.com/home",
  "https://x.com/search?q=jane",
];

describe("toTwitterHandle", () => {
  it("accepts a bare handle, with or without the @", () => {
    expect(toTwitterHandle("foo_Bar1")).toBe("foo_Bar1");
    expect(toTwitterHandle("  @foo  ")).toBe("foo");
  });

  // The static export stores profile URLs, and candidates paste them too.
  it("takes the handle from an X or Twitter profile URL", () => {
    expect(toTwitterHandle("https://twitter.com/foo")).toBe("foo");
    expect(toTwitterHandle("https://x.com/foo/")).toBe("foo");
    expect(toTwitterHandle("https://www.x.com/foo/status/123")).toBe("foo");
    expect(toTwitterHandle("https://x.com/foo/status/123/photo/1?s=20")).toBe(
      "foo"
    );
    expect(toTwitterHandle("https://x.com/foo/status/123/video/1")).toBe("foo");
    expect(toTwitterHandle("https://mobile.twitter.com/foo?s=21")).toBe("foo");
  });

  it.each(INTERNAL_TWITTER_URLS)("rejects an internal X route: %s", (value) => {
    expect(toTwitterHandle(value)).toBeNull();
    expect(toTwitterUrl(value)).toBeNull();
  });

  it.each(["i", "@intent", "HOME"])(
    "rejects a reserved route saved as a bare handle: %s",
    (value) => {
      expect(toTwitterHandle(value)).toBeNull();
    }
  );

  it.each([
    "https://x.com/foo/unrecognized/path",
    "https://x.com/foo/status/",
    "https://x.com/foo/status/not-a-post-id",
  ])("rejects a URL without a supported account path: %s", (value) => {
    expect(toTwitterHandle(value)).toBeNull();
  });

  // The value can be self-authored, and it renders behind an X icon.
  it("rejects a URL whose host is not X", () => {
    expect(toTwitterHandle("https://evil.example/foo")).toBeNull();
    expect(toTwitterHandle("https://x.com@evil.example/foo")).toBeNull();
    expect(toTwitterHandle("https://x.com.evil.example/foo")).toBeNull();
  });

  it("rejects anything that is not a valid handle", () => {
    expect(toTwitterHandle("two words")).toBeNull();
    expect(toTwitterHandle("foo/../bar")).toBeNull();
    expect(toTwitterHandle("a".repeat(16))).toBeNull();
    expect(toTwitterHandle("https://x.com/")).toBeNull();
    expect(toTwitterHandle("@")).toBeNull();
  });

  it("treats blank as absent", () => {
    expect(toTwitterHandle("   ")).toBeNull();
    expect(toTwitterHandle(null)).toBeNull();
  });
});

describe("toTwitterUrl", () => {
  // The link is always rebuilt from the handle, never passed through.
  it("builds an x.com link from a handle or a profile URL", () => {
    expect(toTwitterUrl("@foo")).toBe("https://x.com/foo");
    expect(toTwitterUrl("https://twitter.com/foo")).toBe("https://x.com/foo");
  });

  it("returns null when there is no handle", () => {
    expect(toTwitterUrl("https://evil.example/foo")).toBeNull();
    expect(toTwitterUrl(null)).toBeNull();
  });
});

describe("latestElectionId", () => {
  it("picks the most recently started election", () => {
    expect(
      latestElectionId([
        { id: "old", startedAt: "2025-01-01T00:00:00Z" },
        { id: "new", startedAt: "2026-01-01T00:00:00Z" },
      ])
    ).toBe("new");
  });

  it("returns null with nothing to pick from", () => {
    expect(latestElectionId([])).toBeNull();
  });
});

describe("electionsNewestFirst", () => {
  it("orders by start date, newest first, without mutating the input", () => {
    const elections = [
      { id: "a", startedAt: "2025-09-01T00:00:00Z" },
      { id: "c", startedAt: "2027-03-01T00:00:00Z" },
      { id: "b", startedAt: "2026-09-01T00:00:00Z" },
    ];

    expect(electionsNewestFirst(elections).map((e) => e.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
    expect(elections.map((e) => e.id)).toEqual(["a", "c", "b"]);
  });
});

describe("contenderPath", () => {
  it("links to one election's page when the election is known", () => {
    expect(contenderPath(ADDRESS, 5)).toBe(
      `/security-council/elections/5/contender/${ADDRESS.toLowerCase()}`
    );
    expect(contenderPath(ADDRESS, 0)).toBe(
      `/security-council/elections/0/contender/${ADDRESS.toLowerCase()}`
    );
  });

  it("falls back to the address-only page", () => {
    expect(contenderPath(ADDRESS)).toBe(
      `/security-council/contender/${ADDRESS.toLowerCase()}`
    );
    expect(contenderPath(ADDRESS, null)).toBe(
      `/security-council/contender/${ADDRESS.toLowerCase()}`
    );
  });
});

describe("electionLabel", () => {
  it("numbers elections from 1, as the election selector does", () => {
    expect(electionLabel({ electionIndex: 5 })).toBe("Election #6");
    expect(electionLabel({ electionIndex: null })).toBe("Election");
  });
});
