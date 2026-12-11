import "server-only";

import { INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS } from "@/config/security-council";
import { toTwitterUrl } from "@/lib/election-profile";
import { indexerFetch } from "@/lib/indexer/server";
import type {
  CandidateProfileVersion,
  ElectionSummary,
} from "@/lib/siwe/types";
import type {
  TallyAddressDisplayRecord,
  TallyElectionCandidate,
} from "@/lib/tally-data/types";

/**
 * Null means the indexer has nothing at `path` (404 or a null body). Any other
 * failure throws, so a caller never mistakes an outage for a withdrawal.
 */
async function readIndexer<T>(
  path: string,
  timeoutMs?: number
): Promise<T | null> {
  const response = await indexerFetch(path, {
    cache: "no-store",
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Indexer returned HTTP ${response.status}`);
  }
  return (await response.json()) as T | null;
}

/** Labels are optional on the pages that read them, so they wait less. */
const DISPLAY_RECORDS_TIMEOUT_MS = 3_000;

export async function getElectionAddressDisplayRecords(
  addresses: string[]
): Promise<TallyAddressDisplayRecord[]> {
  if (!addresses.length) return [];
  const query = new URLSearchParams({ addresses: addresses.join(",") });
  return (
    (await readIndexer<TallyAddressDisplayRecord[]>(
      `/api/tally/address-display-records?${query}`,
      DISPLAY_RECORDS_TIMEOUT_MS
    )) ?? []
  );
}

function publicCandidate(
  candidate: TallyElectionCandidate,
  electionIndex?: number | null
): TallyElectionCandidate {
  const {
    address,
    name,
    title,
    twitter,
    type,
    representative,
    motivation,
    experience,
    skills,
    projects,
    country,
    registeredAt,
    electionId,
    version,
  } = candidate;
  return {
    address,
    name,
    title,
    twitter: toTwitterUrl(twitter),
    type,
    representative,
    motivation,
    experience,
    skills,
    projects,
    country,
    registeredAt,
    electionIndex,
    electionId,
    version,
    message: null,
    signatureHash: null,
  };
}

export async function getLatestElectionCandidate(
  address: string
): Promise<TallyElectionCandidate | null> {
  const candidate = await readIndexer<
    TallyElectionCandidate & { profileSkills?: string[] | null }
  >(`/api/tally/candidates/${encodeURIComponent(address)}`);
  if (!candidate) return null;
  const profile = {
    ...candidate,
    skills: candidate.profileSkills ?? candidate.skills,
  };
  if (candidate.electionIndex !== undefined || !candidate.electionId) {
    return publicCandidate(profile, candidate.electionIndex);
  }
  const response = await readIndexer<{ elections: ElectionSummary[] }>(
    "/api/elections"
  );
  const index = response?.elections.find(
    (election) => election.id === candidate.electionId
  )?.electionIndex;
  return publicCandidate(profile, index);
}

export async function getElectionCandidate(
  address: string,
  electionIndex: number
): Promise<TallyElectionCandidate | null> {
  const listed = await readIndexer<{ elections: ElectionSummary[] }>(
    "/api/elections"
  );
  const election = listed?.elections.find(
    (entry) => entry.electionIndex === electionIndex
  );
  return election
    ? readElectionPageCandidate(address, election.id, electionIndex)
    : null;
}

async function readElectionPageCandidate(
  address: string,
  electionId: string,
  electionIndex: number
) {
  const closing = await readShownCandidate(address, electionId, electionIndex);
  return (
    closing ?? readShownCandidate(address, electionId, electionIndex, true)
  );
}

/**
 * Read the closing profile for a completed election or its latest publication.
 */
async function readShownCandidate(
  address: string,
  electionId: string,
  electionIndex: number,
  latest = false
): Promise<TallyElectionCandidate | null> {
  const profile = await readIndexer<
    CandidateProfileVersion & { skillRatings?: Record<string, unknown> }
  >(
    `/api/elections/${encodeURIComponent(electionId)}/candidate-profiles/${encodeURIComponent(address)}${latest ? "?latest=1" : ""}`
  );
  return profile
    ? publicCandidate(
        {
          ...profile,
          skills: profile.skillRatings ?? profile.skills,
          registeredAt: profile.createdAt,
          message: null,
          signatureHash: null,
        },
        electionIndex
      )
    : null;
}

export type ContenderSelection =
  | { kind: "redirect"; electionIndex: number | null }
  | {
      kind: "show";
      candidate: TallyElectionCandidate | null;
      /** The closing profile, shown under the override member's current one. */
      registrationSnapshot: TallyElectionCandidate | null;
    };

/**
 * Which profile a contender page shows. With an election, the version that
 * election's public read shows. Without one, the address's latest profile, or
 * a redirect to its election page when that page would show the same version.
 * An unreadable profile shows none, never content that may be withdrawn.
 */
export async function resolveContenderPage(
  address: string,
  electionIndex?: number
): Promise<ContenderSelection> {
  const isOverride =
    address.toLowerCase() === INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS;

  if (electionIndex === undefined) {
    const latest = await getLatestElectionCandidate(address).catch(() => null);
    const show = {
      kind: "show",
      candidate: latest,
      registrationSnapshot: null,
    } as const;
    if (latest?.electionIndex == null || !latest.electionId) return show;
    const redirect = {
      kind: "redirect",
      electionIndex: latest.electionIndex,
    } as const;
    if (isOverride) return redirect;
    const shown = await readElectionPageCandidate(
      address,
      latest.electionId,
      latest.electionIndex
    ).catch(() => null);
    return shown && shown.version === latest.version ? redirect : show;
  }

  const [shown, latest] = await Promise.all([
    getElectionCandidate(address, electionIndex).catch(() => null),
    isOverride ? getLatestElectionCandidate(address).catch(() => null) : null,
  ]);
  // The override member's current profile is a post-election edit, which the
  // election's closing view leaves out. Show it above the closing profile.
  const updated =
    latest?.electionIndex === electionIndex &&
    (latest.version ?? 1) > (shown?.version ?? 0)
      ? latest
      : null;
  if (!shown && !updated) {
    const legacy = isOverride
      ? latest
      : await getLatestElectionCandidate(address).catch(() => null);
    if (legacy && !legacy.electionId && legacy.version == null)
      return { kind: "redirect", electionIndex: null };
  }
  return {
    kind: "show",
    candidate: updated ?? shown,
    registrationSnapshot: updated ? shown : null,
  };
}
