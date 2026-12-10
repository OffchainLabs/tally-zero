// Avatar image hosting. Vercel Blob in prod (BLOB_READ_WRITE_TOKEN), a local
// filesystem driver for dev/e2e (hermetic — no network/secret). Selected by
// STORAGE_DRIVER, defaulting to blob when a token is present, else local.
//
// Each upload gets its own key under the owner, even for identical pixels.
// An in-flight removal of an older upload cannot delete its replacement, and
// uploads left by failed commits can be found by listing the owner's keys.
export type StoredImage = { url: string };

type Driver = "blob" | "local";

export const AVATAR_BLOB_PREFIX = "governance-data/avatars/";
const BLOB_HOST = /(^|\.)blob\.vercel-storage\.com$/;
const LOCAL_PREFIX = "/uploads/avatars/";
const TIMED_IMAGE_KEY = /^(\d{13})-[a-f0-9]{64}$/;
const IMAGE_KEY = /^(?:\d{13}-)?[a-f0-9]{64}$/;

export function isExpiredAvatarKey(key: string, cutoff: number): boolean {
  const issueTime = TIMED_IMAGE_KEY.exec(key)?.[1];
  return issueTime !== undefined && Number(issueTime) < cutoff;
}

function resolveDriver(): Driver {
  // eslint-disable-next-line no-process-env
  const explicit = process.env.STORAGE_DRIVER;
  if (explicit === "blob" || explicit === "local") return explicit;
  // eslint-disable-next-line no-process-env
  return process.env.BLOB_READ_WRITE_TOKEN ? "blob" : "local";
}

async function localPath(key: string): Promise<string> {
  const { join } = await import("node:path");
  return join(process.cwd(), "public", "uploads", "avatars", ...key.split("/"));
}

export async function putAvatar(
  address: string,
  bytes: Uint8Array,
  contentType: string
): Promise<StoredImage> {
  const { randomBytes } = await import("node:crypto");
  const owner = address.toLowerCase();
  const key = `${owner}/${Date.now()}-${randomBytes(32).toString("hex")}`;

  if (resolveDriver() === "blob") {
    const { put } = await import("@vercel/blob");
    const { url } = await put(
      `${AVATAR_BLOB_PREFIX}${key}`,
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      {
        access: "public",
        // eslint-disable-next-line no-process-env
        token: process.env.BLOB_READ_WRITE_TOKEN,
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
        contentType: contentType || undefined,
      }
    );
    return { url };
  }

  // Local driver: write under public/ so `next dev` serves it. Not used on
  // Vercel (read-only filesystem).
  const { mkdir, rm, writeFile } = await import("node:fs/promises");
  const dir = await localPath(owner);
  // The legacy layout stored a file at exactly this path. Drop
  // it so the per-address directory can take its place — a no-op once that
  // directory exists, since `rm` without `recursive` refuses directories.
  await rm(dir, { force: true }).catch(() => {});
  await mkdir(dir, { recursive: true });
  await writeFile(await localPath(key), bytes);
  return { url: `${LOCAL_PREFIX}${key}` };
}

/** A URL we host → the key it lives under, or null when it isn't ours. */
function parseAvatarUrl(
  imageUrl: string
): { driver: Driver; key: string } | null {
  if (imageUrl.startsWith(LOCAL_PREFIX)) {
    return { driver: "local", key: imageUrl.slice(LOCAL_PREFIX.length) };
  }

  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== "https:" || !BLOB_HOST.test(parsed.hostname)) {
      return null;
    }
    const pathname = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
    if (!pathname.startsWith(AVATAR_BLOB_PREFIX)) return null;
    return { driver: "blob", key: pathname.slice(AVATAR_BLOB_PREFIX.length) };
  } catch {
    return null;
  }
}

/**
 * Keys are `<address>/<image key>`. Also accept the historical flat Blob
 * layouts so existing images can be removed.
 */
function isOwnedBy(
  { driver, key }: { driver: Driver; key: string },
  address: string
): boolean {
  if (driver === "blob" && key === `${address.toLowerCase()}.jpg`) return true;
  const [owner, imageKey, ...rest] = key.split("/");
  if (owner !== address.toLowerCase() || rest.length > 0) return false;
  return imageKey === undefined || IMAGE_KEY.test(imageKey);
}

export function isOwnedBlobAvatar(address: string, picture: string): boolean {
  const target = parseAvatarUrl(picture);
  return target?.driver === "blob" && isOwnedBy(target, address);
}

export function ownedAvatarUrl(
  address: string,
  picture: string
): string | null {
  const target = parseAvatarUrl(picture);
  if (!target || !isOwnedBy(target, address)) return null;
  if (target.driver === "local") return `${LOCAL_PREFIX}${target.key}`;
  return `https://${new URL(picture).hostname}/${AVATAR_BLOB_PREFIX}${target.key}`;
}

/**
 * Delete this address's uploads stored before `uploadedBefore`, except `keep`.
 * Collects images staged by commits whose outcome was unknown (timeout, 5xx).
 * The cutoff spares uploads whose commit may still be in flight.
 */
export async function deleteStaleAvatars(
  address: string,
  { keep, uploadedBefore }: { keep: string | null; uploadedBefore: Date }
): Promise<void> {
  const owner = address.toLowerCase();

  if (resolveDriver() === "blob") {
    const { del, list } = await import("@vercel/blob");
    // eslint-disable-next-line no-process-env
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    const stale: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({
        prefix: `${AVATAR_BLOB_PREFIX}${owner}/`,
        token,
        cursor,
      });
      for (const blob of page.blobs) {
        const key = blob.pathname.split("/").at(-1) ?? "";
        if (
          blob.url !== keep &&
          blob.uploadedAt < uploadedBefore &&
          isExpiredAvatarKey(key, uploadedBefore.getTime())
        ) {
          stale.push(blob.url);
        }
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    if (stale.length > 0) await del(stale, { token });
    return;
  }

  const { lstat, readdir, unlink } = await import("node:fs/promises");
  let names: string[];
  try {
    names = await readdir(await localPath(owner));
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return;
    throw error;
  }
  for (const name of names) {
    if (!isExpiredAvatarKey(name, uploadedBefore.getTime())) continue;
    if (`${LOCAL_PREFIX}${owner}/${name}` === keep) continue;
    const file = await localPath(`${owner}/${name}`);
    try {
      const stats = await lstat(file);
      if (stats.isFile() && stats.mtime < uploadedBefore) await unlink(file);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Delete an image we host, but only when it belongs to this address. */
export async function deleteAvatar(
  address: string,
  imageUrl: string
): Promise<void> {
  const target = parseAvatarUrl(imageUrl);
  if (!target || !isOwnedBy(target, address)) return;

  if (target.driver === "blob") {
    const { del } = await import("@vercel/blob");
    await del(imageUrl, {
      // eslint-disable-next-line no-process-env
      token: process.env.BLOB_READ_WRITE_TOKEN,
    });
    return;
  }

  const { lstat, unlink } = await import("node:fs/promises");
  const file = await localPath(target.key);
  try {
    // A bare legacy URL can now point at the directory for newer uploads.
    if (!target.key.includes("/") && !(await lstat(file)).isFile()) return;
    await unlink(file);
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT")
    ) {
      throw error;
    }
  }
}
