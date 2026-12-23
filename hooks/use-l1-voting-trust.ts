"use client";

import {
  decodeActions,
  type DecodedCall,
  ProposalNotFoundError,
  type VerifiedProposal,
  verifyProposal,
} from "@/lib/l1-voting/proposal";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";

import { l1VotingChainId } from "@/config/chains";
import { useRpcSettings } from "@/hooks/use-rpc-settings";
import {
  DeploymentCheckError,
  loadDeployment,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";

/** The L1 voting deployment every transaction is checked against (see lib/l1-voting/trust.ts). */
export function useL1VotingDeployment() {
  const chainId = l1VotingChainId();
  const l1 = usePublicClient({ chainId });
  return useQuery({
    queryKey: ["l1-voting", "pinned-deployment", chainId],
    queryFn: () => loadDeployment(l1!, chainId),
    enabled: !!l1,
    staleTime: Infinity,
    // A pin the chain disagrees with fails the same way every time: say so at once.
    retry: (failures, error) =>
      !(error instanceof DeploymentCheckError) && failures < 3,
  });
}

export interface ProposalVerification {
  proposal: VerifiedProposal;
  actions: DecodedCall[];
}

/** How many times a failed check is tried again. */
const VERIFY_RETRIES = 2;

/**
 * The proposal's content as Ethereum records it, through the user's own L1 RPC, checked against
 * the proposal id. Independent of the indexer, which only shows it: the indexer's creation block
 * is only where the search starts. `createdBlockHint` is undefined while the indexer entry loads
 * (the query waits) and null when there is none. Log ranges follow the L1 block range setting.
 */
export function useVerifiedProposal(
  proposalId: string,
  deployment: PinnedDeployment | null | undefined,
  createdBlockHint: number | null | undefined
) {
  const chainId = l1VotingChainId();
  const l1 = usePublicClient({ chainId });
  const { l1ChunkSize, isHydrated } = useRpcSettings();
  const queryClient = useQueryClient();
  const hint =
    createdBlockHint != null &&
    Number.isSafeInteger(createdBlockHint) &&
    createdBlockHint > 0
      ? createdBlockHint
      : null;
  const verifiedBefore = () =>
    queryClient
      .getQueriesData<ProposalVerification>({
        queryKey: ["l1-voting", "verified-proposal", chainId, proposalId],
      })
      .find(([, data]) => data !== undefined)?.[1];
  return useQuery({
    queryKey: [
      "l1-voting",
      "verified-proposal",
      chainId,
      proposalId,
      l1ChunkSize,
      // Waiting for the entry has its own key. Under "no block" it would leave an empty query
      // that a verified proposal returns to, without its data, when the indexer loses the entry.
      createdBlockHint === undefined ? "waiting" : hint,
    ],
    queryFn: async ({ signal, queryKey }): Promise<ProposalVerification> => {
      // The query records each failed attempt before it runs the next one.
      const failures =
        queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0;
      const proposal = await verifyProposal(
        l1!,
        deployment!,
        BigInt(proposalId),
        {
          chunk: BigInt(Math.max(1, Math.floor(l1ChunkSize))),
          createdBlockHint: hint === null ? null : BigInt(hint),
          signal,
          willRetry: failures < VERIFY_RETRIES,
        }
      );
      return { proposal, actions: decodeActions(proposal) };
    },
    // A verified result holds whatever the hint or range, so a new hint or range for the same
    // proposal starts from it instead of checking again. The key prefix keeps proposals apart.
    initialData: verifiedBefore,
    // A query already left empty takes initialData only after a render: this covers that render.
    placeholderData: verifiedBefore,
    enabled:
      !!l1 && !!deployment && isHydrated && createdBlockHint !== undefined,
    staleTime: Infinity,
    // A failed check has no data, so it counts as stale; on focus it would scan again.
    refetchOnWindowFocus: false,
    // A scan that found no event would find none again, unless the indexer's block was above the
    // head it read. Read errors and that case are retried.
    retry: (failureCount, error) =>
      failureCount < VERIFY_RETRIES &&
      !(error instanceof ProposalNotFoundError && !error.hintAboveHead),
  });
}
