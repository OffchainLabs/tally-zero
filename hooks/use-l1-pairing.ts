"use client";

import { useQuery } from "@tanstack/react-query";
import type { Address, PublicClient } from "viem";

import { readPairing } from "@/lib/l1-voting/pairing";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

export const l1PairingQueryKey = (
  arbitrum: Address | null | undefined,
  ethereum: Address | null | undefined
) => ["l1-voting", "pairing", arbitrum, ethereum] as const;

/** Both sides of an Arbitrum One / Ethereum address pairing, read from the chains. */
export function useL1Pairing({
  l1,
  l2,
  deployment,
  arbitrum,
  ethereum,
}: {
  l1: PublicClient | undefined;
  l2: PublicClient | undefined;
  deployment: PinnedDeployment | null | undefined;
  arbitrum: Address | null | undefined;
  ethereum: Address | null | undefined;
}) {
  return useQuery({
    queryKey: l1PairingQueryKey(arbitrum, ethereum),
    queryFn: () =>
      readPairing(
        { l1: l1!, l2: l2!, deployment: deployment! },
        arbitrum!,
        ethereum!
      ),
    enabled: !!l1 && !!l2 && !!deployment && !!arbitrum && !!ethereum,
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
}
