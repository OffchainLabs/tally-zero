import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/static-proposal-data", () => ({
  listStaticProposalIds: async () => ["1"],
}));

const { default: sitemap } = await import("./sitemap");

describe("sitemap", () => {
  it("lists section and proposal pages but no candidate profiles", async () => {
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.some((url) => url.endsWith("/security-council"))).toBe(true);
    expect(urls.some((url) => url.endsWith("/proposal/1"))).toBe(true);
    expect(urls.filter((url) => url.includes("/contender/"))).toEqual([]);
  });
});
