"use client";

import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo } from "react";
import {
  type Address,
  type PublicClient,
  getAddress,
  isAddress,
  isAddressEqual,
  zeroAddress,
} from "viem";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { l1VotingApi } from "@/lib/l1-voting/api";
import { tokenVotesAbi } from "@/lib/l1-voting/later-vote";
import { pairingFrom, signsWithOwnKey } from "@/lib/l1-voting/pairing";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

type Wallet = Address | null | undefined;
type Deployment = PinnedDeployment | null | undefined;

// The default wallet, current pairing and selected pairing can share a read.
// A new RPC client must never inherit the previous client's cached answer.
export function useClaim(
  client: PublicClient | undefined,
  pin: Deployment,
  chain: "l1" | "l2",
  wallet: Wallet,
  poll = false
) {
  const mapping = pin?.[`${chain}DelegateMapping`];
  return useQuery({
    queryKey: [
      "l1-voting",
      "claim",
      pin?.[`${chain}ChainId`],
      client?.uid,
      mapping,
      wallet,
    ],
    queryFn: async () => {
      const value = await client!.readContract({
        address: mapping!,
        abi: DelegateMappingAbi,
        functionName: "claimed",
        args: [wallet!],
      });
      return value === zeroAddress ? null : getAddress(value);
    },
    enabled: !!client && !!mapping && !!wallet,
    staleTime: 10_000,
    refetchInterval: poll ? 15_000 : false,
  });
}

export function useArbitrumCode(
  l2: PublicClient | undefined,
  address: Wallet,
  poll = false
) {
  return useQuery({
    queryKey: ["l1-voting", "l2-code", l2?.uid, address],
    queryFn: async () => (await l2!.getCode({ address: address! })) ?? "0x",
    enabled: !!l2 && !!address,
    staleTime: 10_000,
    refetchInterval: poll ? 15_000 : false,
  });
}

export function useEthereumCode(l1: PublicClient | undefined, address: Wallet) {
  return useQuery({
    queryKey: ["l1-voting", "ethereum-code", l1?.uid, address],
    queryFn: async () => (await l1!.getCode({ address: address! })) ?? "0x",
    enabled: !!l1 && !!address,
    staleTime: 10_000,
  });
}

export function useL1Pairing({
  l1,
  l2,
  deployment,
  arbitrum,
  ethereum,
}: {
  l1: PublicClient | undefined;
  l2: PublicClient | undefined;
  deployment: Deployment;
  arbitrum: Wallet;
  ethereum: Wallet;
}) {
  const complete = !!arbitrum && !!ethereum;
  const arb = useClaim(l2, deployment, "l2", arbitrum, complete);
  const eth = useClaim(
    l1,
    deployment,
    "l1",
    complete ? ethereum : null,
    complete
  );
  const code = useArbitrumCode(l2, arbitrum, complete);
  // Signing for another Ethereum address takes the Arbitrum address's own key, which a contract on
  // Ethereum doesn't have either. The same address on both sides is the page's own wallet, whose
  // Ethereum code the page reads itself.
  const forOther = complete && !isAddressEqual(arbitrum, ethereum);
  const ethereumCode = useEthereumCode(l1, forOther ? arbitrum : null);
  const error = complete
    ? (arb.error ?? eth.error ?? code.error ?? ethereumCode.error)
    : null;
  return {
    data:
      complete &&
      arb.data !== undefined &&
      eth.data !== undefined &&
      code.data !== undefined &&
      (!forOther || ethereumCode.data !== undefined)
        ? pairingFrom({
            arbitrum,
            ethereum,
            arbitrumNames: arb.data,
            ethereumNames: eth.data,
            arbitrumSigns:
              signsWithOwnKey(code.data) &&
              (!forOther || signsWithOwnKey(ethereumCode.data)),
          })
        : undefined,
    isLoading:
      complete &&
      (arb.isLoading ||
        eth.isLoading ||
        code.isLoading ||
        ethereumCode.isLoading),
    error,
    refetch: () =>
      Promise.all([
        arb.refetch(),
        eth.refetch(),
        code.refetch(),
        ...(forOther ? [ethereumCode.refetch()] : []),
      ]),
    arbitrumClaim: arb,
    arbitrumCode: code.data,
    sourceCode: { arbitrum: code, ethereum: ethereumCode },
  };
}

/** The indexer's registration reads. The /dev registration prototype provides made-up ones. */
export const L1VotingApiContext =
  createContext<Pick<typeof l1VotingApi, "registration" | "registrations">>(
    l1VotingApi
  );

/** Anyone can name a wallet. These suggestions are for display only. The selected pair is read on chain. */
export function useSuggestedDelegates(
  voter: Address | undefined,
  l2: PublicClient | undefined,
  deployment: Deployment
) {
  const api = useContext(L1VotingApiContext);
  const { data: registrations } = useQuery({
    queryKey: ["l1-voting", "registrations"],
    queryFn: () => api.registrations(),
    enabled: !!voter,
    staleTime: 60_000,
    retry: false,
  });
  const delegates = useMemo(() => {
    const seen = new Set<Address>();
    if (voter) {
      // The indexer's body is cast, not checked: a body that is not an array, or an entry that
      // is not an object or whose addresses are not text, suggests no one
      for (const record of Array.isArray(registrations) ? registrations : []) {
        if (!record || typeof record !== "object") continue;
        const { l1Address, l2Delegate } = record;
        if (typeof l1Address !== "string" || typeof l2Delegate !== "string")
          continue;
        if (!isAddress(l1Address) || !isAddress(l2Delegate)) continue;
        if (
          isAddressEqual(l1Address, voter) &&
          !isAddressEqual(l2Delegate, voter)
        )
          seen.add(getAddress(l2Delegate));
      }
    }
    return [...seen];
  }, [registrations, voter]);
  const { data: powers, isPending } = useQuery({
    queryKey: [
      "l1-voting",
      "suggested-powers",
      l2?.uid,
      deployment?.l2Token,
      delegates,
    ],
    queryFn: async () => {
      const results = await l2!.multicall({
        multicallAddress: deployment!.multicall3,
        allowFailure: true,
        contracts: delegates.map((d) => ({
          address: deployment!.l2Token,
          abi: tokenVotesAbi,
          functionName: "getVotes" as const,
          args: [d] as const,
        })),
      });
      const values = new Map<Address, bigint>();
      results.forEach((r, i) => {
        if (r.status === "success") values.set(delegates[i]!, r.result);
      });
      return values;
    },
    enabled: !!l2 && !!deployment && delegates.length > 0,
    staleTime: 60_000,
    retry: false,
  });
  // Keep the indexer's order on a failed batch. Individual failures sort below zero.
  const sorted = useMemo(() => {
    if (!powers) return delegates;
    const power = (a: Address) => powers.get(a) ?? BigInt(-1);
    return [...delegates].sort((a, b) =>
      power(a) === power(b) ? 0 : power(a) > power(b) ? -1 : 1
    );
  }, [delegates, powers]);
  return { delegates: sorted, powers, isPending };
}
