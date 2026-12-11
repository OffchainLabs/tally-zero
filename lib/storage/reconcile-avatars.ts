import { del, list } from "@vercel/blob";

import { indexerFetch } from "@/lib/indexer/server";
import { AVATAR_STAGING_GRACE_MS } from "@/lib/profile/avatar";

import {
  AVATAR_BLOB_PREFIX,
  isExpiredAvatarKey,
  isOwnedBlobAvatar,
} from "./index";

type CleanupRecord = { id: string; address: string; picture: string };

export async function reconcilePendingAvatars(
  token: string,
  records: CleanupRecord[],
  apply: boolean
) {
  const ready: string[] = [];
  let unverified = 0;
  let stale = 0;
  for (const { id, address, picture } of records) {
    try {
      if (!isOwnedBlobAvatar(address, picture))
        throw new Error("Unexpected avatar key.");
      const response = await indexerFetch(`/api/profiles/${address}`, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Avatar lookup failed.");
      const current: { picture?: unknown } = await response.json();
      if (
        current.picture === picture ||
        (current.picture !== null && typeof current.picture !== "string")
      ) {
        throw new Error("Avatar may still be current.");
      }
      stale++;
      if (apply) {
        await del(picture, { token });
        ready.push(id);
      }
    } catch {
      unverified++;
    }
  }
  return { ready, stale, unverified };
}

export async function reconcileAvatars(token: string, apply: boolean) {
  const cutoff = Date.now() - AVATAR_STAGING_GRACE_MS;
  const result = { stale: 0, deleted: 0, unverified: 0 };
  let cursor: string | undefined;

  do {
    const page = await list({ prefix: AVATAR_BLOB_PREFIX, cursor, token });
    const oldUploads = page.blobs.flatMap((blob) => {
      if (!blob.pathname.startsWith(AVATAR_BLOB_PREFIX)) return [];
      const key = blob.pathname.slice(AVATAR_BLOB_PREFIX.length);
      const parts = /^(0x[a-f0-9]{40})\/([^/]+)$/.exec(key);
      if (!parts) return [];
      const [, owner, imageKey] = parts;
      return isExpiredAvatarKey(imageKey, cutoff) &&
        blob.uploadedAt.getTime() < cutoff
        ? [{ url: blob.url, owner }]
        : [];
    });
    const owners = [...new Set(oldUploads.map((blob) => blob.owner))];
    const currentPictures = new Map<string, string | null>();
    for (let offset = 0; offset < owners.length; offset += 25) {
      const batch = owners.slice(offset, offset + 25);
      const verified = await readCurrentPictures(batch);
      for (const [owner, picture] of verified)
        currentPictures.set(owner, picture);
    }

    const stale = oldUploads.filter(({ owner, url }) => {
      const current = currentPictures.get(owner);
      if (current !== undefined) return current !== url;
      result.unverified++;
      return false;
    });
    result.stale += stale.length;
    if (apply && stale.length > 0) {
      await del(
        stale.map(({ url }) => url),
        { token }
      );
      result.deleted += stale.length;
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  return result;
}

async function readCurrentPictures(addresses: string[]) {
  const pictures = new Map<string, string | null>();
  try {
    const query = new URLSearchParams({ addresses: addresses.join(",") });
    const res = await indexerFetch(`/api/tally/delegate-summaries?${query}`, {
      cache: "no-store",
    });
    if (
      !res.ok ||
      res.headers.get("x-avatar-reference-policy") !== "expiring-v1"
    ) {
      return pictures;
    }
    const body: unknown = await res.json();
    if (!Array.isArray(body)) return pictures;
    for (const row of body) {
      if (typeof row?.address !== "string") continue;
      if (row.picture !== null && typeof row.picture !== "string") continue;
      pictures.set(row.address.toLowerCase(), row.picture);
    }
  } catch {
    // Leave the objects in place until a later run can verify their owners.
  }
  return pictures;
}
