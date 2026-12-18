import { useQuery } from "@tanstack/react-query";
import type { Address, PublicClient } from "viem";

import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { type LaterVote, readCurrentVotes } from "@/lib/l1-voting/later-vote";

type SnapshotPowerValue = {
  votingPower: bigint;
  l2Block: bigint;
  /**
   * Set on a NEEDS_L2_CLAIM read: the Ethereum wallet the delegate named at the snapshot, the only
   * one that can vote with this power on this proposal, or null for none.
   */
  onlyFrom?: Address | null;
};

/**
 * The delegate's voting power as the panel shows it: at the snapshot's Arbitrum One block (what
 * the proposal counts), or before the first vote fixes that block, now, as a preview.
 */
export type ShownPower =
  | ({ kind: "snapshot"; l2BlockTime: Date | null } & SnapshotPowerValue)
  | { kind: "now"; votingPower: bigint };

export function useVotingPower(
  vote: LaterVote | undefined,
  forDelegate: Address | null,
  l2: PublicClient | undefined,
  l2Url: string,
  deployment: PinnedDeployment | null | undefined
): ShownPower | null {
  // The delegate's power at the snapshot, once the read knows it: on a ready vote, and on a
  // contract delegate's NEEDS_L2_CLAIM read, where only the wallet it named then (if any) can use it.
  const snapshotPower: SnapshotPowerValue | null =
    vote?.status === "ready"
      ? { votingPower: vote.votingPower, l2Block: vote.l2Block }
      : vote?.status === "blocked" && vote.blocker.code === "NEEDS_L2_CLAIM"
        ? {
            votingPower: vote.blocker.votingPower,
            l2Block: vote.blocker.l2Block,
            onlyFrom: vote.blocker.claimed,
          }
        : null;
  // Before the first vote there is no snapshot block to read: show the delegate's power now, as a
  // preview. A failed read only leaves the preview out.
  const beforeFirstVote =
    vote?.status === "blocked" &&
    (vote.blocker.code === "NOT_STARTED" || vote.blocker.code === "NOT_LOCKED");
  const { data: powerNow } = useQuery({
    queryKey: [
      "l1-voting",
      "votes-now",
      deployment?.l2ChainId,
      deployment?.l2Token,
      forDelegate,
      l2Url,
    ],
    queryFn: () =>
      readCurrentVotes({ l2: l2!, deployment: deployment! }, forDelegate!),
    enabled: beforeFirstVote && !!l2 && !!deployment && !!forDelegate,
    staleTime: 60_000,
    // Delegations can move while the panel is open. Off once the snapshot's power shows.
    refetchInterval: 60_000,
    retry: 1,
  });

  // The snapshot's Arbitrum block, dated, for the voting power line.
  const l2Block = snapshotPower?.l2Block ?? null;
  const { data: l2BlockTime } = useQuery({
    queryKey: ["l1-voting", "l2-block-time", l2Url, l2Block?.toString()],
    queryFn: async () =>
      new Date(
        Number((await l2!.getBlock({ blockNumber: l2Block! })).timestamp) * 1000
      ),
    enabled: !!l2 && l2Block !== null,
    staleTime: Infinity,
  });

  return snapshotPower
    ? { kind: "snapshot", ...snapshotPower, l2BlockTime: l2BlockTime ?? null }
    : beforeFirstVote && powerNow != null
      ? { kind: "now", votingPower: powerNow }
      : null;
}
