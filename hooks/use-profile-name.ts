"use client";

import { useQuery } from "@tanstack/react-query";

import { siweApi } from "@/lib/siwe/client";
import { siweKeys } from "@/lib/siwe/keys";
import type { ResolvedProfile } from "@/lib/siwe/types";

/**
 * An address's display name and where it came from: its ENS name, or a name its owner set on a
 * delegate profile (here, or on Tally before that).
 */
export type ProfileName = { name: string; from: "ens" | "profile" };

export function profileName(
  profile: ResolvedProfile | undefined
): ProfileName | null {
  const name = profile?.name?.trim();
  const source = profile?.sources?.name;
  if (!name || !source) return null;
  return { name, from: source === "ens" ? "ens" : "profile" };
}

/** The address's display name with its source, or null while it loads, if it has none or the read fails. */
export function useProfileName(address: string): ProfileName | null {
  const { data } = useQuery({
    queryKey: siweKeys.publicProfile(address),
    queryFn: () => siweApi.getProfile(address),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return profileName(data);
}
