import sharp from "sharp";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  commitAvatar: vi.fn(),
  deleteAvatar: vi.fn(),
  indexerErrorResponse: vi.fn(() =>
    Response.json({ error: "Indexer upstream error." }, { status: 502 })
  ),
  indexerFetch: vi.fn(),
}));

vi.mock("@/lib/indexer/server", () => ({
  indexerErrorResponse: mocks.indexerErrorResponse,
  indexerFetch: mocks.indexerFetch,
}));

vi.mock("@/lib/profile/avatar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile/avatar")>()),
  commitAvatar: mocks.commitAvatar,
}));

vi.mock("@/lib/storage", () => ({
  deleteAvatar: mocks.deleteAvatar,
  deleteStaleAvatars: vi.fn(),
  ownedAvatarUrl: (_address: string, picture: string) => picture,
}));

import { DELETE, POST } from "./route";

let png: Uint8Array<ArrayBuffer>;
const DIGEST = "a".repeat(64);
const STAGED = `/uploads/avatars/0xabc/${DIGEST}`;

function uploadRequest(body?: FormData) {
  const form = body ?? new FormData();
  if (!body)
    form.set("file", new File([png], "avatar.png", { type: "image/png" }));
  return new Request("https://example.test/api/profile/avatar", {
    method: "POST",
    headers: { cookie: "siwe_session=token" },
    body: form,
  });
}

/** avatar-intent, then GET /api/me. */
function authorizeWith(picture: string | null) {
  mocks.indexerFetch
    .mockResolvedValueOnce(Response.json({ address: "0xAbC" }))
    .mockResolvedValueOnce(
      Response.json({ address: "0xAbC", profile: { picture } })
    );
}

describe("profile avatar upload", () => {
  beforeAll(async () => {
    const { data } = await sharp({
      create: { width: 4, height: 6, channels: 3, background: "#ff0000" },
    })
      .png()
      .toUint8Array();
    png = Uint8Array.from(data);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.indexerFetch.mockReset();
    mocks.commitAvatar.mockResolvedValue({ kind: "committed", url: STAGED });
  });

  it("rejects an unauthenticated request before touching the indexer", async () => {
    const response = await POST(
      new Request("https://example.test/api/profile/avatar", { method: "POST" })
    );

    expect(response.status).toBe(401);
    expect(mocks.indexerFetch).not.toHaveBeenCalled();
  });

  it("passes the address and the superseded picture to the commit", async () => {
    authorizeWith("/uploads/avatars/0xabc/old");

    const response = await POST(uploadRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ url: STAGED });
    expect(mocks.commitAvatar).toHaveBeenCalledWith({
      address: "0xAbC",
      cookie: "siwe_session=token",
      bytes: expect.any(Uint8Array),
      contentType: "image/png",
      previousPicture: "/uploads/avatars/0xabc/old",
    });
  });

  it("strips JPEG metadata and applies EXIF orientation before storage", async () => {
    const { data } = await sharp(png)
      .jpeg()
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Artist: "Synthetic uploader" } })
      .withXmp(
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">Synthetic uploader</x:xmpmeta>'
      )
      .toUint8Array();
    const original = await sharp(data).metadata();
    expect(original.exif).toBeDefined();
    expect(original.xmp).toBeDefined();
    expect(original.orientation).toBe(6);

    authorizeWith(null);
    const body = new FormData();
    // Confirm the decoder determines the type even if the browser reports PNG.
    body.set(
      "file",
      new File([Uint8Array.from(data)], "avatar.png", { type: "image/png" })
    );
    expect((await POST(uploadRequest(body))).status).toBe(200);

    const [{ bytes, contentType }] = mocks.commitAvatar.mock.calls[0];
    expect(contentType).toBe("image/jpeg");
    const stored = await sharp(bytes).metadata();
    expect(stored).toMatchObject({ format: "jpeg", width: 6, height: 4 });
    expect(stored.exif).toBeUndefined();
    expect(stored.xmp).toBeUndefined();
    expect(stored.orientation).toBeUndefined();
  });

  it.each(["gif", "webp"] as const)(
    "keeps both frames of an animated %s avatar",
    async (format) => {
      authorizeWith(null);
      const first = new Uint8Array(4 * 4 * 3);
      const second = new Uint8Array(first.length).fill(255);
      const { data } = await sharp(Buffer.concat([first, second]), {
        raw: { width: 4, height: 8, channels: 3, pageHeight: 4 },
      })
        .toFormat(format)
        .toUint8Array();
      const body = new FormData();
      body.set("file", new File([Uint8Array.from(data)], `avatar.${format}`));
      expect((await POST(uploadRequest(body))).status).toBe(200);

      const [{ bytes, contentType }] = mocks.commitAvatar.mock.calls[0];
      expect(contentType).toBe(`image/${format}`);
      expect(await sharp(bytes, { animated: true }).metadata()).toMatchObject({
        pages: 2,
        pageHeight: 4,
      });
    }
  );

  it("retains APNG animation data while removing the author text chunk", async () => {
    authorizeWith(null);
    // A two-frame, 1×1 red-to-green animation with a synthetic tEXt author.
    const pngWithAuthor =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAGXRFWHRBdXRob3IAU3ludGhldGljIHVwbG9hZGVyk8na7QAAAAhhY1RMAAAAAgAAAADzjZNwAAAAGmZjVEwAAAAAAAAAAQAAAAEAAAAAAAAAAAABAAUAAFEjd+0AAAAMSURBVHicY/jPwAAAAwEBAMn+ku8AAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEABQAAylCdOQAAABBmZEFUAAAAAnicY2D4zwAAAgIBABs/rmAAAAAASUVORK5CYII=";
    const pngWithoutAuthor =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEABQAAUSN37QAAAAxJREFUeJxj+M/AAAADAQEAyf6S7wAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQAFAADKUJ05AAAAEGZkQVQAAAACeJxjYPjPAAACAgEAGz+uYAAAAABJRU5ErkJggg==";
    const body = new FormData();
    body.set(
      "file",
      new File(
        [Uint8Array.from(Buffer.from(pngWithAuthor, "base64"))],
        "two-frames.png"
      )
    );
    expect((await POST(uploadRequest(body))).status).toBe(200);
    const [{ bytes, contentType }] = mocks.commitAvatar.mock.calls[0];
    expect(contentType).toBe("image/png");
    expect(Buffer.from(bytes).toString("base64")).toBe(pngWithoutAuthor);
  });

  it.each([
    [
      403,
      "Uploading an avatar requires at least 5,000 ARB of voting power. " +
        "Your delegated ARB is below that threshold.",
    ],
    [429, "Too many avatar uploads; try again later."],
    [401, "Not signed in."],
  ])("relays a %i from the avatar-intent gate", async (status, error) => {
    mocks.indexerFetch
      .mockResolvedValueOnce(Response.json({ error: "no" }, { status }))
      .mockResolvedValueOnce(Response.json({ profile: { picture: null } }));

    const response = await POST(uploadRequest());

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error });
    expect(mocks.commitAvatar).not.toHaveBeenCalled();
  });

  it("fails closed when the current profile cannot be read", async () => {
    mocks.indexerFetch
      .mockResolvedValueOnce(Response.json({ address: "0xAbC" }))
      .mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 500 }));

    const response = await POST(uploadRequest());

    expect(response.status).toBe(502);
    expect(mocks.commitAvatar).not.toHaveBeenCalled();
  });

  it("maps an unreachable indexer through indexerErrorResponse", async () => {
    const error = new Error("offline");
    mocks.indexerFetch.mockRejectedValue(error);

    const response = await POST(uploadRequest());

    expect(response.status).toBe(502);
    expect(mocks.indexerErrorResponse).toHaveBeenCalledWith(error);
  });

  it("rejects a payload that is not a supported image", async () => {
    authorizeWith(null);
    const form = new FormData();
    form.set("file", new File([Uint8Array.from([1, 2, 3])], "x.png"));

    const response = await POST(uploadRequest(form));

    expect(response.status).toBe(400);
    expect(mocks.commitAvatar).not.toHaveBeenCalled();
  });

  it("reports a rejected commit as a bad gateway", async () => {
    authorizeWith(null);
    mocks.commitAvatar.mockResolvedValue({ kind: "rejected", status: 500 });

    const response = await POST(uploadRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Avatar profile update failed.",
    });
  });

  it("reports an unreachable commit through indexerErrorResponse", async () => {
    authorizeWith(null);
    const error = new Error("offline");
    mocks.commitAvatar.mockResolvedValue({ kind: "unreachable", error });

    const response = await POST(uploadRequest());

    expect(response.status).toBe(502);
    expect(mocks.indexerErrorResponse).toHaveBeenCalledWith(error);
  });
});

describe("profile avatar removal", () => {
  function remove(picture = STAGED) {
    return DELETE(
      new Request("https://example.test/api/profile/avatar", {
        method: "DELETE",
        headers: { cookie: "siwe_session=token" },
        body: JSON.stringify({ picture }),
      })
    );
  }

  function current(picture: string | null, pending = false) {
    mocks.indexerFetch.mockResolvedValueOnce(
      Response.json({
        address: "0xAbC",
        profile: { picture },
        pendingAvatarCleanup: pending
          ? [{ id: "queued", picture: STAGED }]
          : [],
      })
    );
  }

  beforeEach(() => {
    mocks.indexerFetch.mockReset();
    mocks.deleteAvatar.mockReset();
  });

  it("deletes the signed-in owner's image and clears the matching picture", async () => {
    current(STAGED);
    mocks.indexerFetch.mockResolvedValueOnce(
      new Response(null, { status: 204 })
    );
    current(null, true);
    mocks.indexerFetch.mockResolvedValueOnce(
      new Response(null, { status: 204 })
    );

    const response = await remove();
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.deleteAvatar).toHaveBeenCalledWith("0xAbC", STAGED);
    expect(mocks.indexerFetch).toHaveBeenCalledWith("/api/me/avatar", {
      method: "PATCH",
      cookie: "siwe_session=token",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ picture: null, expectedPicture: STAGED }),
    });
    expect(mocks.indexerFetch).toHaveBeenLastCalledWith(
      "/api/me/avatar/cleanup",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ id: "queued" }),
      })
    );
  });

  it.each([429, 503])(
    "keeps the stored image when the profile update returns %i",
    async (status) => {
      current(STAGED);
      mocks.indexerFetch.mockResolvedValueOnce(
        Response.json({ error: "no" }, { status })
      );

      expect((await remove()).status).toBe(status);
      expect(mocks.deleteAvatar).not.toHaveBeenCalled();
    }
  );

  it("keeps the stored image when the profile update times out", async () => {
    current(STAGED);
    mocks.indexerFetch.mockRejectedValueOnce(new Error("timeout"));

    expect((await remove()).status).toBe(502);
    expect(mocks.deleteAvatar).not.toHaveBeenCalled();
  });

  it("leaves a changed avatar untouched", async () => {
    current("https://example.test/new.png");
    expect((await remove()).status).toBe(409);
    expect(mocks.deleteAvatar).not.toHaveBeenCalled();
    expect(mocks.indexerFetch).toHaveBeenCalledTimes(1);
  });

  it("deletes the stored image on retry after storage fails", async () => {
    current(STAGED);
    mocks.indexerFetch.mockResolvedValueOnce(
      new Response(null, { status: 204 })
    );
    current(null, true);
    mocks.deleteAvatar.mockRejectedValueOnce(new Error("storage unavailable"));
    expect((await remove()).status).toBe(502);

    current("https://example.test/new.png", true);
    mocks.indexerFetch.mockResolvedValueOnce(
      new Response(null, { status: 204 })
    );
    expect((await remove()).status).toBe(204);
    expect(mocks.deleteAvatar).toHaveBeenCalledTimes(2);
    expect(mocks.deleteAvatar).toHaveBeenLastCalledWith("0xAbC", STAGED);
    expect(mocks.indexerFetch).toHaveBeenCalledTimes(5);
  });
});
