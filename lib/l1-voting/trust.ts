// What this site trusts when it sends an L1 voting transaction: the addresses pinned in
// @offchainlabs/l1-voting-proving, and nothing the indexer says. Votes are encoded against them in
// lib/l1-voting/later-vote.ts.

import {
  knownDeployment,
  pinDeployment,
  type PinnedDeployment,
} from "@offchainlabs/l1-voting-proving";
import type { Address, PublicClient } from "viem";

import { isLocalChainsEnabled, LOCAL_L2_CHAIN_ID } from "@/config/chains";
import { env } from "@/env";
import { l1VotingApi } from "@/lib/l1-voting/api";

export type { PinnedDeployment } from "@offchainlabs/l1-voting-proving";

/**
 * The deployment for this L1: the pinned one, or, on the local testnode only, one read from the
 * chain starting at its governor. Null where L1 voting isn't deployed.
 */
export async function loadDeployment(
  l1: PublicClient,
  l1ChainId: number
): Promise<PinnedDeployment | null> {
  const known = knownDeployment(l1ChainId);
  if (known) return known;
  if (!isLocalChainsEnabled()) return null;
  // The local testnode: start from the governor (set by the e2e runner, else the indexer's) and
  // read the rest from the chain.
  const governor =
    (env.NEXT_PUBLIC_LOCAL_L1_VOTING_GOVERNOR as Address | undefined) ??
    (await l1VotingApi.deployment()).governor;
  return pinDeployment(l1, governor, {
    l2ChainId: LOCAL_L2_CHAIN_ID,
    governorDeployBlock: BigInt(0),
  });
}
