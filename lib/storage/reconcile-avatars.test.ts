import { beforeEach, describe, expect, it, vi } from "vitest";

import { reconcileAvatars } from "./reconcile-avatars";

const mocks = vi.hoisted(() => ({
  del: vi.fn(),
  indexerFetch: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@vercel/blob", () => ({ del: mocks.del, list: mocks.list }));
vi.mock("@/lib/indexer/server", () => ({ indexerFetch: mocks.indexerFetch }));

const owner = `0x${"1".repeat(40)}`;
const unknown = `0x${"2".repeat(40)}`;

function upload(address: string, key: string, uploadedAt = new Date("2026-01-01"), timed = true) {
  const name = timed ? `${uploadedAt.getTime()}-${key.repeat(64)}` : key.repeat(64);
  const pathname = `governance-data/avatars/${address}/${name}`;
  return { pathname, url: `https://example.test/${pathname}`, uploadedAt };
}

const policy = { headers: { "x-avatar-reference-policy": "expiring-v1" } };

describe("avatar reconciliation", () => {
  beforeEach(() => vi.resetAllMocks());

  it("only deletes mature unreferenced uploads with a verified profile", async () => {
    const current = upload(owner, "a");
    const unreferenced = upload(owner, "b");
    const recent = upload(owner, "c", new Date());
    const unverified = upload(unknown, "d");
    const legacy = upload(owner, "e", undefined, false);
    mocks.list
      .mockResolvedValueOnce({ blobs: [current, recent, legacy], cursor: "next", hasMore: true })
      .mockResolvedValueOnce({ blobs: [unreferenced, unverified], hasMore: false });
    mocks.indexerFetch.mockImplementation(async () =>
      Response.json([{ address: owner, picture: current.url }], policy)
    );

    await expect(reconcileAvatars("test", true)).resolves.toEqual({
      stale: 1, deleted: 1, unverified: 1,
    });
    expect(mocks.del).toHaveBeenCalledExactlyOnceWith([unreferenced.url], { token: "test" });
  });

  it("counts cleared avatars in preview without deleting them", async () => {
    mocks.list.mockResolvedValue({ blobs: [upload(owner, "a")], hasMore: false });
    mocks.indexerFetch.mockResolvedValue(Response.json([{ address: owner, picture: null }], policy));
    await expect(reconcileAvatars("test", false)).resolves.toEqual({
      stale: 1, deleted: 0, unverified: 0,
    });
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it("keeps every upload when the indexer is unavailable", async () => {
    mocks.list.mockResolvedValue({ blobs: [upload(owner, "a")], hasMore: false });
    mocks.indexerFetch.mockResolvedValue(Response.json(null, { status: 503 }));
    await expect(reconcileAvatars("test", true)).resolves.toEqual({
      stale: 0, deleted: 0, unverified: 1,
    });
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it("keeps uploads when an older indexer cannot prevent new references", async () => {
    mocks.list.mockResolvedValue({ blobs: [upload(owner, "a")], hasMore: false });
    mocks.indexerFetch.mockResolvedValue(Response.json([{ address: owner, picture: null }]));
    await expect(reconcileAvatars("test", true)).resolves.toEqual({
      stale: 0, deleted: 0, unverified: 1,
    });
    expect(mocks.del).not.toHaveBeenCalled();
  });
});
