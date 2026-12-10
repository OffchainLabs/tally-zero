import { indexerFetch } from "@/lib/indexer/server";
import { sessionSubject } from "@/lib/siwe/subject";
import type { MeResponse } from "@/lib/siwe/types";
import {
  deleteAvatar,
  deleteStaleAvatars,
  ownedAvatarUrl,
  putAvatar,
} from "@/lib/storage";

/** Far longer than the indexer request timeout, so no commit is in flight. */
export const AVATAR_STAGING_GRACE_MS = 15 * 60_000;

export type AvatarCommit =
  | { kind: "committed"; url: string }
  | { kind: "rejected"; status: number }
  | { kind: "unreachable"; error: unknown };

export type AvatarRemoval =
  | { kind: "removed" }
  | { kind: "changed" }
  | { kind: "cleanup-failed" }
  | { kind: "upstream"; response: Response }
  | { kind: "unreachable"; error: unknown };

type CommitArgs = {
  address: string;
  cookie: string;
  bytes: Uint8Array;
  contentType: string;
  /** The profile's current `picture`, read before we overwrite it. */
  previousPicture: string | null;
};

/**
 * Compare-and-set the profile picture. The indexer applies it only while the
 * profile still points at `expectedPicture`. Throws on a transport failure.
 */
function replaceAvatar(
  cookie: string,
  picture: string | null,
  expectedPicture: string | null
): Promise<Response> {
  return indexerFetch("/api/me/avatar", {
    method: "PATCH",
    cookie,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ picture, expectedPicture }),
  });
}

/**
 * Stage the image, point the profile at it, then collect whichever copy the
 * outcome made garbage — so a caller never sees a successful upload while the
 * profile still points somewhere else.
 */
export async function commitAvatar({
  address,
  cookie,
  bytes,
  contentType,
  previousPicture,
}: CommitArgs): Promise<AvatarCommit> {
  const { url } = await putAvatar(address, bytes, contentType);

  let outcome: AvatarCommit;
  let receiptId: string | undefined;
  try {
    const update = await replaceAvatar(cookie, url, previousPicture);
    receiptId = update.headers.get("x-avatar-cleanup-id") ?? undefined;
    outcome = update.ok
      ? { kind: "committed", url }
      : { kind: "rejected", status: update.status };
  } catch (error) {
    outcome = { kind: "unreachable", error };
  }

  const uncertain =
    outcome.kind === "unreachable" ||
    (outcome.kind === "rejected" && outcome.status >= 500);
  if (
    outcome.kind === "committed" ||
    (uncertain && (await avatarIsCurrent(cookie, address, url)))
  ) {
    if (previousPicture) {
      try {
        const response = await indexerFetch("/api/me", { cookie });
        if (response.ok) {
          const me = (await response.json()) as MeResponse;
          if (sessionSubject(me)?.toLowerCase() === address.toLowerCase()) {
            await deletePendingAvatar(cookie, me, previousPicture, receiptId);
          }
        }
      } catch {
        console.error("Failed to process pending avatar cleanup.");
      }
    }
    await sweep(address, url);
    return { kind: "committed", url };
  }
  // A definitive rejection leaves the staged object unused. The reconciliation
  // command can collect uncertain objects after the grace period.
  if (!uncertain)
    await collect(address, { garbage: url, live: previousPicture });
  return outcome;
}

async function avatarIsCurrent(cookie: string, address: string, url: string) {
  try {
    const response = await indexerFetch("/api/me", { cookie });
    if (!response.ok) return false;
    const me = (await response.json()) as MeResponse;
    return (
      sessionSubject(me)?.toLowerCase() === address.toLowerCase() &&
      me.profile.picture === url
    );
  } catch {
    return false;
  }
}

/**
 * Clear the profile picture and process the indexer's durable deletion record.
 * A retry can finish deleting a superseded image while leaving the live one alone.
 */
export async function removeAvatar(
  cookie: string,
  picture: string
): Promise<AvatarRemoval> {
  let me: MeResponse;
  let receiptId: string | undefined;
  try {
    const response = await indexerFetch("/api/me", { cookie });
    if (!response.ok) return { kind: "upstream", response };
    me = (await response.json()) as MeResponse;
  } catch (error) {
    return { kind: "unreachable", error };
  }

  if (me.profile.picture === picture) {
    let cleared: Response;
    try {
      cleared = await replaceAvatar(cookie, null, picture);
    } catch (error) {
      return { kind: "unreachable", error };
    }
    if (!cleared.ok) return { kind: "upstream", response: cleared };
    receiptId = cleared.headers.get("x-avatar-cleanup-id") ?? undefined;
    try {
      const fresh = await indexerFetch("/api/me", { cookie });
      if (!fresh.ok) return { kind: "upstream", response: fresh };
      const updated = (await fresh.json()) as MeResponse;
      if (
        sessionSubject(updated) !== sessionSubject(me) ||
        updated.profile.picture === picture
      ) {
        return { kind: "changed" };
      }
      me = updated;
    } catch (error) {
      return { kind: "unreachable", error };
    }
  } else if (
    !me.pendingAvatarCleanup?.some(
      (entry) => entry.picture === ownedAvatarUrl(me.address, picture)
    )
  ) {
    return { kind: "changed" };
  }

  try {
    await deletePendingAvatar(cookie, me, picture, receiptId);
  } catch {
    return { kind: "cleanup-failed" };
  }
  await sweep(me.address, me.profile.picture);
  return { kind: "removed" };
}

async function deletePendingAvatar(
  cookie: string,
  me: MeResponse,
  picture: string,
  receiptId?: string
) {
  const target = ownedAvatarUrl(me.address, picture);
  if (!target) return;
  if (
    me.profile.picture &&
    ownedAvatarUrl(me.address, me.profile.picture) === target
  )
    return;
  const item = me.pendingAvatarCleanup?.find(
    (entry) => entry.picture === target
  );
  const id = item?.id ?? receiptId;
  if (!id) return;
  await deleteAvatar(me.address, target);
  const response = await indexerFetch("/api/me/avatar/cleanup", {
    cookie,
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  if (!response.ok)
    throw new Error("Avatar cleanup could not be acknowledged.");
}

/**
 * A timed-out or 5xx commit keeps its staged upload, since the write may have
 * landed. Once a later write is accepted, delete uploads older than any
 * commit that could still be in flight, except the live one.
 */
async function sweep(address: string, live: string | null): Promise<void> {
  try {
    await deleteStaleAvatars(address, {
      keep: live,
      uploadedBefore: new Date(Date.now() - AVATAR_STAGING_GRACE_MS),
    });
  } catch {
    console.error("Failed to delete stale avatar uploads.");
  }
}

async function collect(
  address: string,
  { garbage, live }: { garbage: string | null; live: string | null }
): Promise<void> {
  if (!garbage || garbage === live) return;
  try {
    await deleteAvatar(address, garbage);
  } catch {
    console.error("Failed to delete a superseded avatar.");
  }
}
