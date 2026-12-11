"use client";

import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { siweApi } from "@/lib/siwe/client";
import { siweKeys } from "@/lib/siwe/keys";
import type {
  CandidateProfileFields,
  CandidateProfileVersion,
  CurrentElection,
  ElectionSummary,
  MyCandidateProfile,
} from "@/lib/siwe/types";

import { useSiwe } from "./use-siwe";

/** Public election list. Not subject-scoped — no session is involved. */
export function useElections() {
  return useQuery<ElectionSummary[]>({
    queryKey: siweKeys.elections,
    queryFn: () => siweApi.listElections(),
    staleTime: 60_000,
  });
}

/**
 * Whether any election is taking candidates right now, and when the next one
 * starts. The one public read that decides whether to offer profile creation.
 */
export function useCurrentElection() {
  return useQuery<CurrentElection>({
    queryKey: siweKeys.currentElection,
    queryFn: () => siweApi.getCurrentElection(),
    staleTime: 60_000,
  });
}

/**
 * The effective subject's newest profile from any election. Candidates run
 * again, so a new election's form starts from what they last published.
 */
export function useLatestCandidateProfile() {
  const { effectiveAddress } = useSiwe();
  return useQuery<CandidateProfileVersion | null>({
    queryKey: siweKeys.latestCandidateProfile(effectiveAddress),
    queryFn: effectiveAddress
      ? () => siweApi.getMyLatestCandidateProfile()
      : skipToken,
    staleTime: 30_000,
  });
}

/**
 * The effective subject's candidate profile for one election, plus its version
 * history.
 *
 * Saving adds a new version. The indexer
 * reports `canWrite` by the same rule its PUT enforces (election complete, not a
 * candidate, or registration closed before a first profile), so callers
 * disable the form on that rather than let a save fail.
 */
export function useCandidateProfile(electionId: string) {
  const { effectiveAddress } = useSiwe();
  const queryClient = useQueryClient();

  const query = useQuery<MyCandidateProfile>({
    queryKey: siweKeys.candidateProfile(effectiveAddress, electionId),
    // Only the subject can be unresolved here: `electionId` is required, so
    // callers pick an election before rendering rather than passing null and
    // making every use of it defend against that.
    queryFn: effectiveAddress
      ? () => siweApi.getMyCandidateProfile(electionId)
      : skipToken,
    staleTime: 30_000,
  });

  const save = useMutation({
    mutationFn: (fields: CandidateProfileFields) => {
      if (!effectiveAddress)
        throw new Error("Sign in to save a candidate profile.");
      return siweApi.putCandidateProfile(electionId, fields, effectiveAddress);
    },
    // The session may have switched subjects while the save was in flight.
    // Refresh both views of the profile that was actually saved.
    onSuccess: (version) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: siweKeys.candidateProfile(
            version.address,
            version.electionId
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: siweKeys.publicCandidateProfile(
            version.electionId,
            version.address
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: siweKeys.latestCandidateProfile(version.address),
        }),
      ]),
  });

  const removal = useMutation({
    mutationFn: async (address: string) => {
      await siweApi.removeCandidateProfile(electionId, address);
      return address;
    },
    onSuccess: async (address) => {
      const owned = siweKeys.candidateProfile(address, electionId);
      const published = siweKeys.publicCandidateProfile(electionId, address);
      const latest = siweKeys.latestCandidateProfile(address);
      const keys = [owned, published, latest];
      await Promise.all(
        keys.map((queryKey) => queryClient.cancelQueries({ queryKey }))
      );
      queryClient.setQueryData<MyCandidateProfile>(owned, (previous) =>
        previous
          ? { ...previous, current: null, versions: [], canRemove: false }
          : undefined
      );
      queryClient.setQueriesData({ queryKey: published }, null);
      queryClient.setQueryData<CandidateProfileVersion | null>(
        latest,
        (previous) => (previous?.electionId === electionId ? null : previous)
      );
      await Promise.all(
        keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))
      );
    },
  });

  return {
    current: query.data?.current ?? null,
    versions: query.data?.versions ?? [],
    canWrite: query.data?.canWrite ?? false,
    canRemove: query.data?.canRemove ?? false,
    writeBlockedReason: query.data?.writeBlockedReason ?? null,
    isLoading: query.isLoading,
    error: query.error as Error | null,
    save: save.mutateAsync,
    isSaving: save.isPending,
    saveError: save.error as Error | null,
    remove: removal.mutateAsync,
    isRemoving: removal.isPending,
  };
}

/**
 * One version of the profile an address has published for one election, or
 * null when it has none. Keyed under `siweKeys.publicCandidateProfile`, the
 * prefix the editor's save and removal update, so those refresh this too. A
 * null `electionId` reads nothing.
 */
export function usePublicCandidateProfile(
  electionId: string | null,
  address: string,
  version: number
) {
  const key = siweKeys.publicCandidateProfile(electionId ?? "", address);
  return useQuery<CandidateProfileVersion | null>({
    queryKey: [...key, version],
    queryFn: electionId
      ? () => siweApi.getPublicCandidateProfile(electionId, address, version)
      : skipToken,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
  });
}

export function useLegacyCandidate(address: string, enabled: boolean) {
  return useQuery({
    queryKey: [...siweKeys.publicCandidateProfile("", address), "legacy"],
    queryFn: enabled ? () => siweApi.getLegacyCandidate(address) : skipToken,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
  });
}
