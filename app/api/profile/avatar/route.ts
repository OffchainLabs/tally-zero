import sharp from "sharp";

import { DELEGATE_MIN_VOTING_POWER_ARB } from "@/config/delegates";
import { indexerErrorResponse, indexerFetch } from "@/lib/indexer/server";
import { commitAvatar, removeAvatar } from "@/lib/profile/avatar";
import type { MeResponse } from "@/lib/siwe/types";

export const dynamic = "force-dynamic";

const MAX_BYTES = 2_000_000;
const MAX_PIXELS = 16_777_216;
const AVATAR_FORMATS = ["png", "jpeg", "gif", "webp"] as const;
const PNG_RENDER_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "cICP",
  "acTL",
  "fcTL",
  "fdAT",
]);

// Names the threshold, so a delegate below it can tell a cutoff from having no
// voting power at all.
const BELOW_THRESHOLD_MESSAGE =
  `Uploading an avatar requires at least ` +
  `${DELEGATE_MIN_VOTING_POWER_ARB.toLocaleString("en-US")} ARB of voting ` +
  `power. Your delegated ARB is below that threshold.`;

// Authenticated avatar upload. Auth + anti-spam are delegated to the indexer's
// SIWE surface: POST /api/me/avatar-intent verifies the session, requires the
// address to clear the delegate voting-power threshold (403), and rate-limits
// per address (429). This route is the HTTP boundary only — staging the image,
// updating the profile and collecting the superseded copy all live in
// `commitAvatar`.
export async function POST(request: Request): Promise<Response> {
  const cookie = request.headers.get("cookie");
  if (!cookie) {
    return Response.json({ error: "Not signed in." }, { status: 401 });
  }

  const authorized = await authorize(cookie);
  if (authorized instanceof Response) return authorized;

  const image = await readImage(request);
  if (image instanceof Response) return image;

  const commit = await commitAvatar({ cookie, ...authorized, ...image });
  switch (commit.kind) {
    case "unreachable":
      return indexerErrorResponse(commit.error);
    case "rejected":
      return Response.json(
        {
          error:
            commit.status === 409
              ? "Your avatar changed. Refresh and try again."
              : commit.status === 401
                ? "Not signed in."
                : "Avatar profile update failed.",
        },
        { status: commit.status < 500 ? commit.status : 502 }
      );
    case "committed":
      return Response.json(
        { url: commit.url },
        { headers: { "cache-control": "no-store" } }
      );
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const cookie = request.headers.get("cookie");
  if (!cookie) {
    return Response.json({ error: "Not signed in." }, { status: 401 });
  }

  const body: { picture?: unknown } | null = await request
    .json()
    .catch(() => null);
  const picture = body?.picture;
  if (
    typeof picture !== "string" ||
    !picture.trim() ||
    picture.length > 2_000
  ) {
    return Response.json(
      { error: "Select an avatar to remove." },
      { status: 400 }
    );
  }

  const removal = await removeAvatar(cookie, picture);
  switch (removal.kind) {
    case "removed":
      return new Response(null, {
        status: 204,
        headers: { "cache-control": "no-store" },
      });
    case "changed":
      return Response.json(
        { error: "Your avatar changed. Refresh and try again." },
        { status: 409 }
      );
    case "cleanup-failed":
      return Response.json(
        { error: "Could not remove the stored avatar. Please try again." },
        { status: 502 }
      );
    case "upstream":
      return removal.response;
    case "unreachable":
      return indexerErrorResponse(removal.error);
  }
}

/**
 * Authorize the upload at the indexer (session + delegated-ARB threshold + rate
 * limit) and read the profile's current picture, which is what the commit will
 * supersede. Returns the error `Response` to send when either call fails.
 */
async function authorize(
  cookie: string
): Promise<{ address: string; previousPicture: string | null } | Response> {
  let intent: Response;
  let profile: Response;
  try {
    [intent, profile] = await Promise.all([
      indexerFetch("/api/me/avatar-intent", { method: "POST", cookie }),
      indexerFetch("/api/me", { cookie }),
    ]);
  } catch (error) {
    return indexerErrorResponse(error);
  }

  if (intent.status === 401) {
    return Response.json({ error: "Not signed in." }, { status: 401 });
  }
  if (intent.status === 403) {
    return Response.json({ error: BELOW_THRESHOLD_MESSAGE }, { status: 403 });
  }
  if (intent.status === 429) {
    return Response.json(
      { error: "Too many avatar uploads; try again later." },
      { status: 429 }
    );
  }
  if (intent.status !== 200) {
    return Response.json({ error: "Upload not authorized." }, { status: 502 });
  }
  if (!profile.ok) {
    return Response.json(
      { error: "Unable to read the current profile." },
      { status: profile.status < 500 ? profile.status : 502 }
    );
  }

  const { address } = (await intent.json()) as { address: string };
  const me = (await profile.json()) as MeResponse;
  return { address, previousPicture: me.profile.picture };
}

/** Read the uploaded file, or the error `Response` explaining why we can't. */
async function readImage(
  request: Request
): Promise<{ bytes: Uint8Array; contentType: string } | Response> {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json({ error: "Missing 'file'." }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return Response.json(
      { error: "Image too large (max 2MB)." },
      { status: 413 }
    );
  }

  try {
    const input = Buffer.from(await file.arrayBuffer());
    const image = sharp(input, {
      animated: true,
      limitInputPixels: MAX_PIXELS,
    });
    const { format, width, height, pageHeight, pages } = await image.metadata();
    const accepted = AVATAR_FORMATS.find((value) => value === format);
    if (accepted) {
      const pixels = width * (pageHeight ?? height) * (pages ?? 1);
      if (pixels > MAX_PIXELS) return avatarTooLarge();

      // Apply EXIF orientation to the pixels before re-encoding without metadata.
      const { data } = await image
        .autoOrient()
        .toFormat(accepted)
        .toUint8Array();
      // Sharp decodes only the default PNG frame. Keep the animation chunks
      // from APNGs after validating that the default image decodes.
      const animation =
        accepted === "png" ? stripAnimatedPng(input, width * height) : null;
      const bytes = animation ?? data;
      if (bytes.byteLength > MAX_BYTES) return avatarTooLarge();
      return { bytes, contentType: `image/${accepted}` };
    }
  } catch {
    // Decode errors should not publish the original input or log its metadata.
  }
  return Response.json(
    { error: "File is not a decodable PNG, JPEG, GIF, or WebP image." },
    { status: 400 }
  );
}

/** Return only rendering chunks for APNGs. Static PNGs use the decoded image. */
function stripAnimatedPng(input: Buffer, canvasPixels: number): Buffer | null {
  const chunks = [input.subarray(0, 8)];
  let animated = false;
  for (let offset = 8; offset + 12 <= input.length; ) {
    const length = input.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > input.length) break;

    const kind = input.toString("latin1", offset + 4, offset + 8);
    if (kind === "IEND" && length !== 0) break;
    if (kind === "acTL") {
      if (animated || length !== 8) break;
      const frames = input.readUInt32BE(offset + 8);
      if (!frames || canvasPixels * frames > MAX_PIXELS) {
        throw new Error("Invalid animated PNG frame count");
      }
      animated = true;
    }
    if (PNG_RENDER_CHUNKS.has(kind)) chunks.push(input.subarray(offset, end));
    if (kind === "IEND") return animated ? Buffer.concat(chunks) : null;
    offset = end;
  }
  throw new Error("Invalid PNG chunk length");
}

function avatarTooLarge() {
  return Response.json(
    { error: "Avatar exceeds the 2MB or 16 megapixel limit." },
    { status: 413 }
  );
}
