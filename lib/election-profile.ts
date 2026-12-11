import * as z from "zod";

import type { ElectionPhase, ElectionSummary } from "@/lib/siwe/types";

const TWITTER_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);

// These first path segments belong to X itself, not to an account. Apply this
// to bare values too, including ones normalized by an older client.
const TWITTER_ROUTES = new Set([
  "i",
  "intent",
  "home",
  "explore",
  "search",
  "notifications",
  "messages",
  "settings",
  "compose",
  "login",
  "logout",
  "signup",
  "share",
  "hashtag",
  "account",
]);

export const TWITTER_HANDLE_MESSAGE =
  "Enter a Twitter / X handle, like @handle.";

/**
 * X's own rule for handles: letters, digits and underscores, at most 15.
 *
 * `abort` matters: when every branch of a zod 4 union fails but exactly one
 * failed without aborting, the union reports that branch's raw issue instead
 * of its own message. Aborting here keeps the union's message.
 */
const handleSchema = z
  .string()
  .regex(/^[A-Za-z0-9_]{1,15}$/, { abort: true })
  .refine((handle) => !TWITTER_ROUTES.has(handle.toLowerCase()), {
    abort: true,
  });

const bareHandleSchema = z
  .string()
  .transform((value) => value.replace(/^@/, ""))
  .pipe(handleSchema);

/** A profile or post URL whose first path segment identifies an account. */
const profileUrlSchema = z
  .string()
  .url()
  .transform((value, ctx) => {
    const { protocol, hostname, pathname } = new URL(value);
    const accountPath =
      /^\/([^/]+)(?:\/status\/\d+(?:\/(?:photo|video)\/\d+)?)?\/?$/.exec(
        pathname
      );
    if (
      !/^https?:$/.test(protocol) ||
      !TWITTER_HOSTS.has(hostname.toLowerCase()) ||
      !accountPath
    ) {
      ctx.addIssue({ code: "custom" });
      return z.NEVER;
    }
    return accountPath[1];
  })
  .pipe(handleSchema);

/**
 * Parses a Twitter field to the bare X handle.
 *
 * SIWE should hold a handle, but the indexer doesn't validate the field, and
 * the static export stores a full profile URL. So this accepts a handle (with
 * or without the `@`) or a URL on an X host. Anything else, a foreign host
 * included, fails.
 */
export const twitterHandleSchema = z
  .string()
  .trim()
  .pipe(
    z.union([bareHandleSchema, profileUrlSchema], {
      error: TWITTER_HANDLE_MESSAGE,
    })
  );

/** The bare X handle in `value`, or null if there isn't one. */
export function toTwitterHandle(value: string | null): string | null {
  const result = twitterHandleSchema.safeParse(value);
  return result.success ? result.data : null;
}

/**
 * The link the X icon points at. It is always built from a validated handle,
 * never passed through, because a self-authored value is unvetted.
 */
export function toTwitterUrl(value: string | null): string | null {
  const handle = toTwitterHandle(value);
  return handle ? `https://x.com/${handle}` : null;
}

/**
 * The election a contender page should show a profile from: the most recently
 * started one. Candidate profiles are per-election, but a contender page is
 * addressed only by address, so it needs a default.
 */
export function latestElectionId(
  elections: { id: string; startedAt: string }[]
): string | null {
  return electionsNewestFirst(elections)[0]?.id ?? null;
}

/** Most recently started first. Does not mutate the input. */
export function electionsNewestFirst<T extends { startedAt: string }>(
  elections: T[]
): T[] {
  return [...elections].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Matches the election selector: the governor numbers from 0, people from 1. */
export function electionLabel(
  election: Pick<ElectionSummary, "electionIndex">
): string {
  return election.electionIndex == null
    ? "Election"
    : `Election #${election.electionIndex + 1}`;
}

export const ELECTION_PHASE_LABEL: Record<ElectionPhase, string> = {
  CONTENDER_SUBMISSION: "Contender submission",
  NOMINEE_SELECTION: "Nominee selection",
  COMPLIANCE_CHECK: "Compliance check",
  MEMBER_ELECTION: "Member election",
  PENDING_EXECUTION: "Awaiting execution",
  COMPLETED: "Completed",
};

/**
 * Contender pages are per election: the same people run again, and each run
 * has its own profile. Without an election the page shows the latest one.
 */
export function contenderPath(
  address: string,
  electionIndex?: number | null
): string {
  const lower = address.toLowerCase();
  return electionIndex == null
    ? `/security-council/contender/${lower}`
    : `/security-council/elections/${electionIndex}/contender/${lower}`;
}
