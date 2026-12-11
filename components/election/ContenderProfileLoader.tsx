"use client";

import { ContenderProfile } from "@/components/election/ContenderProfile";
import { INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS } from "@/config/security-council";
import {
  useLegacyCandidate,
  usePublicCandidateProfile,
} from "@/hooks/use-candidate-profile";
import { toTwitterUrl } from "@/lib/election-profile";
import type { CandidateProfileVersion } from "@/lib/siwe/types";
import type { TallyElectionCandidate } from "@/lib/tally-data/types";

/** The server's pick with every published field taken from the live read. */
function withLiveContent(
  picked: TallyElectionCandidate,
  live: CandidateProfileVersion
): TallyElectionCandidate {
  const { skillRatings } = live as { skillRatings?: unknown };
  return {
    ...picked,
    name: live.name,
    title: live.title,
    twitter: toTwitterUrl(live.twitter),
    type: live.type,
    representative: live.representative,
    motivation: live.motivation,
    experience: live.experience,
    skills: skillRatings ?? live.skills,
    projects: live.projects,
    country: live.country,
  };
}

function useLiveCandidate(
  address: string,
  candidate: TallyElectionCandidate | null | undefined
) {
  const picked =
    candidate?.address.toLowerCase() === address.toLowerCase()
      ? candidate
      : null;
  const version = picked?.version ?? 1;
  const live = usePublicCandidateProfile(
    picked?.electionId ?? null,
    address,
    version
  );
  const legacy = useLegacyCandidate(
    address,
    Boolean(picked && !picked.electionId && picked.version == null)
  );
  if (picked && !picked.electionId && picked.version == null) {
    const current = legacy.data;
    return legacy.isFetchedAfterMount &&
      !legacy.isFetching &&
      legacy.isSuccess &&
      current?.address.toLowerCase() === address.toLowerCase()
      ? {
          ...current,
          twitter: toTwitterUrl(current.twitter),
          message: null,
          signatureHash: null,
        }
      : null;
  }
  if (
    !picked?.electionId ||
    !live.isFetchedAfterMount ||
    live.isFetching ||
    !live.isSuccess
  ) {
    return null;
  }
  const current = live.data;
  if (
    current?.electionId !== picked.electionId ||
    current.version !== version ||
    current.address.toLowerCase() !== address.toLowerCase()
  )
    return null;
  return withLiveContent(picked, current);
}

/**
 * A contender's profile as the server picked it: one election's version, never
 * combined with another election's fields.
 *
 * The server copy can be a router-cache payload from before a withdrawal, so
 * one live read of the picked election's profile decides what shows: its
 * content once it answers, nothing when it finds none or fails.
 */
export function ContenderProfileLoader({
  address,
  initialCandidate,
  registrationSnapshot,
}: {
  address: string;
  initialCandidate?: TallyElectionCandidate | null;
  registrationSnapshot?: TallyElectionCandidate | null;
}): React.ReactElement {
  const candidate = useLiveCandidate(address, initialCandidate);
  const originalCandidate = useLiveCandidate(
    address,
    address.toLowerCase() === INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS
      ? registrationSnapshot
      : null
  );

  if (!candidate) {
    return <ContenderProfile address={address} candidate={null} />;
  }

  return (
    <div className="space-y-6">
      {originalCandidate ? (
        <section aria-label="Current Council membership" className="space-y-4">
          <header className="space-y-2">
            <h2 className="text-lg font-semibold">
              Current Council membership
            </h2>
            <p className="text-sm text-muted-foreground">
              Current membership information, reflecting Alejandro&apos;s
              individual service. The election&apos;s closing profile appears
              below. See the{" "}
              <a
                href="https://forum.arbitrum.foundation/t/security-council-membership-rotation-november-2026/31682"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                membership announcement
              </a>
              .
            </p>
          </header>
          <ContenderProfile address={address} candidate={candidate} />
        </section>
      ) : (
        <ContenderProfile address={address} candidate={candidate} />
      )}
      {originalCandidate && (
        <details className="rounded-xl border border-border/50 p-4">
          <summary className="cursor-pointer text-base font-semibold">
            Original candidate profile — {originalCandidate.name}
          </summary>
          <div className="mt-4 space-y-4">
            <p className="text-sm text-muted-foreground">
              Immunefi&apos;s original registration for the September 2025
              Security Council election, with its published wording and skill
              ratings.
            </p>
            <ContenderProfile
              address={address}
              candidate={originalCandidate}
              showVoting={false}
            />
          </div>
        </details>
      )}
    </div>
  );
}
