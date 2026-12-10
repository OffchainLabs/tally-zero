import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteAvatar: vi.fn(),
  indexerFetch: vi.fn(),
  deleteStaleAvatars: vi.fn(),
  putAvatar: vi.fn(),
}));

vi.mock("@/lib/indexer/server", () => ({
  indexerFetch: mocks.indexerFetch,
}));

vi.mock("@/lib/storage", () => ({
  deleteAvatar: mocks.deleteAvatar,
  deleteStaleAvatars: mocks.deleteStaleAvatars,
  ownedAvatarUrl: (_address: string, picture: string) => picture,
  putAvatar: mocks.putAvatar,
}));

import { AVATAR_STAGING_GRACE_MS, commitAvatar, removeAvatar } from "./avatar";

const DIGEST = "a".repeat(64);
const STAGED = `/uploads/avatars/0xabc/${DIGEST}`;
const OLD = "/uploads/avatars/0xabc/old";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

function commit(previousPicture: string | null) {
  return commitAvatar({
    address: "0xAbC",
    cookie: "siwe_session=token",
    bytes: PNG,
    contentType: "image/png",
    previousPicture,
  });
}

describe("commitAvatar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteAvatar.mockResolvedValue(undefined);
    mocks.putAvatar.mockResolvedValue({ url: STAGED });
  });

  it("points the profile at the staged image before reporting success", async () => {
    mocks.indexerFetch.mockResolvedValue(Response.json({ owned: {} }));

    await expect(commit(null)).resolves.toEqual({
      kind: "committed",
      url: STAGED,
    });
    expect(mocks.putAvatar).toHaveBeenCalledWith("0xAbC", PNG, "image/png");
    expect(mocks.indexerFetch).toHaveBeenCalledWith("/api/me/avatar", {
      method: "PATCH",
      cookie: "siwe_session=token",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ picture: STAGED, expectedPicture: null }),
    });
  });

  it("collects the superseded image once the commit lands", async () => {
    mocks.indexerFetch
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          address: "0xAbC",
          profile: { picture: STAGED },
          pendingAvatarCleanup: [{ id: "old", picture: OLD }],
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await commit("/uploads/avatars/0xabc/old");

    expect(mocks.deleteAvatar).toHaveBeenCalledWith(
      "0xAbC",
      "/uploads/avatars/0xabc/old"
    );
  });

  it("rolls the staged image back when the profile update is rejected", async () => {
    mocks.indexerFetch.mockResolvedValue(
      Response.json({ error: "avatar changed" }, { status: 409 })
    );

    await expect(commit(null)).resolves.toEqual({
      kind: "rejected",
      status: 409,
    });
    expect(mocks.deleteAvatar).toHaveBeenCalledWith("0xAbC", STAGED);
  });

  it("keeps a potentially committed image after a transport failure", async () => {
    const error = new Error("offline");
    mocks.indexerFetch.mockRejectedValue(error);

    await expect(commit(null)).resolves.toEqual({
      kind: "unreachable",
      error,
    });
    expect(mocks.deleteAvatar).not.toHaveBeenCalled();
  });

  it("keeps the staged image when a gateway error leaves the write uncertain", async () => {
    mocks.indexerFetch.mockResolvedValue(
      Response.json({ error: "gateway timeout" }, { status: 504 })
    );

    await commit(null);

    expect(mocks.deleteAvatar).not.toHaveBeenCalled();
  });

  it("confirms a timed-out upload through a read without repeating its write", async () => {
    mocks.indexerFetch
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(
        Response.json({ address: "0xabc", profile: { picture: STAGED } })
      );

    await expect(commit(null)).resolves.toEqual({
      kind: "committed",
      url: STAGED,
    });
    expect(mocks.indexerFetch.mock.calls.map(([path]) => path)).toEqual([
      "/api/me/avatar",
      "/api/me",
    ]);
  });

  it("does not delete anything when there was no previous image", async () => {
    mocks.indexerFetch.mockResolvedValue(Response.json({ owned: {} }));

    await commit(null);

    expect(mocks.deleteAvatar).not.toHaveBeenCalled();
  });

  it("collects uploads left by earlier timed-out commits once one lands", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    mocks.indexerFetch.mockResolvedValue(Response.json({ owned: {} }));

    await commit(null);

    expect(mocks.deleteStaleAvatars).toHaveBeenCalledWith("0xAbC", {
      keep: STAGED,
      uploadedBefore: new Date(Date.now() - AVATAR_STAGING_GRACE_MS),
    });
    vi.useRealTimers();
  });

  it("does not sweep while the commit outcome is unknown", async () => {
    mocks.indexerFetch.mockRejectedValue(new Error("timeout"));

    await commit(null);

    expect(mocks.deleteStaleAvatars).not.toHaveBeenCalled();
  });

  it("collects leftover uploads when the avatar is removed", async () => {
    mocks.indexerFetch
      .mockResolvedValueOnce(
        Response.json({ address: "0xAbC", profile: { picture: STAGED } })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          address: "0xAbC",
          profile: { picture: null },
          pendingAvatarCleanup: [{ id: "old", picture: STAGED }],
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(removeAvatar("siwe_session=token", STAGED)).resolves.toEqual({
      kind: "removed",
    });
    expect(mocks.deleteStaleAvatars).toHaveBeenCalledWith(
      "0xAbC",
      expect.objectContaining({ keep: null })
    );
  });

  it("survives a failed sweep rather than failing the upload", async () => {
    mocks.indexerFetch.mockResolvedValue(Response.json({ owned: {} }));
    mocks.deleteStaleAvatars.mockRejectedValue(new Error("storage down"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(commit(null)).resolves.toEqual({
      kind: "committed",
      url: STAGED,
    });
    consoleError.mockRestore();
  });

  it("survives a failed collection rather than failing the upload", async () => {
    mocks.indexerFetch
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          address: "0xAbC",
          profile: { picture: STAGED },
          pendingAvatarCleanup: [{ id: "old", picture: OLD }],
        })
      );
    mocks.deleteAvatar.mockRejectedValue(new Error("storage down"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(commit("/uploads/avatars/0xabc/old")).resolves.toEqual({
      kind: "committed",
      url: STAGED,
    });

    expect(consoleError).toHaveBeenCalled();
    expect(mocks.indexerFetch).not.toHaveBeenCalledWith(
      "/api/me/avatar/cleanup",
      expect.anything()
    );
    consoleError.mockRestore();
  });
});
