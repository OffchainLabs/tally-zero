import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  blobDelete: vi.fn(),
  blobList: vi.fn(),
  blobPut: vi.fn(),
  lstat: vi.fn(),
  mkdir: vi.fn(),
  readdir: vi.fn(),
  rm: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("@vercel/blob", () => ({
  del: mocks.blobDelete,
  list: mocks.blobList,
  put: mocks.blobPut,
}));

vi.mock("node:fs/promises", () => ({
  lstat: mocks.lstat,
  mkdir: mocks.mkdir,
  readdir: mocks.readdir,
  rm: mocks.rm,
  unlink: mocks.unlink,
  writeFile: mocks.writeFile,
}));

import { deleteAvatar, deleteStaleAvatars, putAvatar } from "./index";

describe("avatar storage", () => {
  const digest = "a".repeat(64);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("STORAGE_DRIVER", "local");
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.rm.mockResolvedValue(undefined);
    mocks.unlink.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
  });

  it("uses a unique key for each upload, including identical images", async () => {
    const first = await putAvatar(
      "0xAbC",
      Uint8Array.from([1, 2, 3]),
      "image/png"
    );
    const repeat = await putAvatar(
      "0xAbC",
      Uint8Array.from([1, 2, 3]),
      "image/png"
    );
    const replacement = await putAvatar(
      "0xAbC",
      Uint8Array.from([4, 5, 6]),
      "image/png"
    );

    expect(repeat.url).not.toBe(first.url);
    expect(replacement.url).not.toBe(first.url);
    expect(first.url).toMatch(/^\/uploads\/avatars\/0xabc\/\d{13}-[a-f0-9]{64}$/);
  });

  it("clears a pre-content-address file occupying the per-address directory", async () => {
    await putAvatar("0xAbC", Uint8Array.from([1]), "image/png");

    expect(mocks.rm).toHaveBeenCalledWith(
      expect.stringContaining("/public/uploads/avatars/0xabc"),
      { force: true }
    );
  });

  it("round-trips a stored URL back to the file it wrote", async () => {
    const { url } = await putAvatar("0xAbC", Uint8Array.from([1]), "image/png");

    await deleteAvatar("0xAbC", url);

    expect(mocks.unlink).toHaveBeenCalledWith(
      expect.stringContaining(`/public/uploads/avatars/0xabc/`)
    );
  });

  it("limits the cache lifetime of new public Blob avatars", async () => {
    vi.stubEnv("STORAGE_DRIVER", "blob");
    mocks.blobPut.mockResolvedValueOnce({ url: "https://example.test/avatar" });
    const bytes = Uint8Array.from([1]);
    await putAvatar("0xAbC", bytes, "image/png");
    expect(mocks.blobPut).toHaveBeenCalledWith(
      expect.stringMatching(/^governance-data\/avatars\/0xabc\/\d{13}-[a-f0-9]{64}$/),
      Buffer.from(bytes),
      expect.objectContaining({ cacheControlMaxAge: 60 })
    );
  });

  it("deletes a local image only when it belongs to the signed-in address", async () => {
    await deleteAvatar("0xAbC", `/uploads/avatars/0xabc/${digest}`);
    expect(mocks.unlink).toHaveBeenCalledWith(
      expect.stringContaining(`/public/uploads/avatars/0xabc/${digest}`)
    );

    mocks.unlink.mockClear();
    await deleteAvatar("0xAbC", `/uploads/avatars/0xdef/${digest}`);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("rejects traversal-like local avatar paths", async () => {
    await deleteAvatar("0xAbC", "/uploads/avatars/0xabc/../../sensitive");
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("accepts a retry when the local object is already absent", async () => {
    mocks.unlink.mockRejectedValueOnce(
      Object.assign(new Error("missing file"), { code: "ENOENT" })
    );
    await expect(
      deleteAvatar("0xAbC", `/uploads/avatars/0xabc/${digest}`)
    ).resolves.toBeUndefined();
  });

  it("preserves the directory that replaced a legacy local image", async () => {
    mocks.lstat.mockResolvedValueOnce({ isFile: () => false });
    await deleteAvatar("0xAbC", "/uploads/avatars/0xabc");
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("deletes a legacy local image if it is still a file", async () => {
    mocks.lstat.mockResolvedValueOnce({ isFile: () => true });
    await deleteAvatar("0xAbC", "/uploads/avatars/0xabc");
    expect(mocks.unlink).toHaveBeenCalledWith(
      expect.stringMatching(/\/public\/uploads\/avatars\/0xabc$/)
    );
  });

  it("still collects a legacy blob object for the same address", async () => {
    const url =
      "https://store.public.blob.vercel-storage.com/governance-data/avatars/0xabc";

    await deleteAvatar("0xAbC", url);

    expect(mocks.blobDelete).toHaveBeenCalledWith(url, expect.anything());
  });

  it("collects a historical imported Blob only for its owner", async () => {
    const url =
      "https://store.public.blob.vercel-storage.com/governance-data/avatars/0xabc.jpg";
    await deleteAvatar("0xdef", url);
    expect(mocks.blobDelete).not.toHaveBeenCalled();
    await deleteAvatar("0xAbC", url);
    expect(mocks.blobDelete).toHaveBeenCalledWith(url, expect.anything());
  });

  it("ignores external URLs rather than treating them as managed blobs", async () => {
    await deleteAvatar("0xAbC", "https://example.test/avatar.png");
    expect(mocks.blobDelete).not.toHaveBeenCalled();
  });

  it("rejects foreign hosts even when their path resembles a managed blob", async () => {
    await deleteAvatar(
      "0xAbC",
      `https://example.test/governance-data/avatars/0xabc/${digest}`
    );
    expect(mocks.blobDelete).not.toHaveBeenCalled();
  });
});

describe("stale avatar collection", () => {
  const cutoff = new Date("2026-01-01T00:00:00Z");
  const old = new Date("2025-12-31T23:00:00Z");
  const recent = new Date("2026-01-01T00:05:00Z");
  const [stale, live, staged] = ["a", "b", "c"].map((c) => `${old.getTime()}-${c.repeat(64)}`);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.unlink.mockResolvedValue(undefined);
    mocks.blobDelete.mockResolvedValue(undefined);
  });

  it("deletes the owner's older local uploads except the live one", async () => {
    vi.stubEnv("STORAGE_DRIVER", "local");
    mocks.readdir.mockResolvedValueOnce([stale, live, staged, "notes.txt"]);
    mocks.lstat.mockImplementation(async (file: string) => ({
      isFile: () => true,
      mtime: file.endsWith(staged) ? recent : old,
    }));

    await deleteStaleAvatars("0xAbC", {
      keep: `/uploads/avatars/0xabc/${live}`,
      uploadedBefore: cutoff,
    });

    expect(mocks.readdir).toHaveBeenCalledWith(
      expect.stringMatching(/\/public\/uploads\/avatars\/0xabc$/)
    );
    expect(mocks.unlink).toHaveBeenCalledTimes(1);
    expect(mocks.unlink).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`/avatars/0xabc/${stale}$`))
    );
  });

  it("treats a missing local directory as nothing to collect", async () => {
    vi.stubEnv("STORAGE_DRIVER", "local");
    mocks.readdir.mockRejectedValueOnce(
      Object.assign(new Error("missing"), { code: "ENOENT" })
    );

    await expect(
      deleteStaleAvatars("0xAbC", { keep: null, uploadedBefore: cutoff })
    ).resolves.toBeUndefined();
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("deletes the owner's older Blob uploads across pages except the live one", async () => {
    vi.stubEnv("STORAGE_DRIVER", "blob");
    const url = (key: string) =>
      `https://store.public.blob.vercel-storage.com/governance-data/avatars/0xabc/${key}`;
    const blob = (key: string, uploadedAt: Date) => ({
      url: url(key),
      pathname: `governance-data/avatars/0xabc/${key}`,
      uploadedAt,
    });
    mocks.blobList
      .mockResolvedValueOnce({
        blobs: [blob(stale, old)],
        hasMore: true,
        cursor: "next",
      })
      .mockResolvedValueOnce({
        blobs: [
          blob(live, old),
          blob(staged, recent),
          blob("d".repeat(64), old),
        ],
        hasMore: false,
      });

    await deleteStaleAvatars("0xAbC", {
      keep: url(live),
      uploadedBefore: cutoff,
    });

    expect(mocks.blobList).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ prefix: "governance-data/avatars/0xabc/" })
    );
    expect(mocks.blobList).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: "next" })
    );
    expect(mocks.blobDelete).toHaveBeenCalledTimes(1);
    expect(mocks.blobDelete).toHaveBeenCalledWith(
      [url(stale)],
      expect.anything()
    );
  });
});
