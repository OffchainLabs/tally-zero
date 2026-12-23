// What this site trusts when it sends an L1 voting transaction: the addresses pinned in
// lib/l1-voting/deployment.ts, and nothing the indexer says. Votes are encoded against them in
// lib/l1-voting/later-vote.ts.

import {
  checkDeployment,
  knownDeployment,
  pinDeployment,
  type PinnedDeployment,
} from "@/lib/l1-voting/deployment";
import type { Address, PublicClient } from "viem";

import { isLocalChainsEnabled, LOCAL_L2_CHAIN_ID } from "@/config/chains";
import { env } from "@/env";
import { l1VotingApi } from "@/lib/l1-voting/api";

export type { PinnedDeployment } from "@/lib/l1-voting/deployment";

/** The pinned deployment disagrees with what the user's L1 RPC reports. */
export class DeploymentCheckError extends Error {
  constructor(readonly problems: string[]) {
    super(
      `The pinned L1 voting deployment doesn't match the chain: ${problems.join("; ")}`
    );
    this.name = "DeploymentCheckError";
  }
}

/**
 * What a page says when the pin doesn't match the chain. Settings render only in dev mode, so it
 * names the parameter, without a "?": a proposal's address already has one.
 */
export const DEPLOYMENT_CHECK_FAILED =
  "L1 voting is paused on this site. The contract addresses it pins don't match what your Ethereum RPC reports. If you set a custom Ethereum RPC, add devmode=true to this page's address and check it in Settings.";

/**
 * The deployment for this L1: the pinned one, once the chain agrees with it, or, on the local
 * testnode only, one read from the chain starting at its governor. Null where L1 voting isn't
 * deployed. Throws `DeploymentCheckError` when the chain disagrees with the pin.
 */
export async function loadDeployment(
  l1: PublicClient,
  l1ChainId: number
): Promise<PinnedDeployment | null> {
  const known = knownDeployment(l1ChainId);
  if (known) {
    const problems = await checkDeployment(l1, known);
    if (problems.length) throw new DeploymentCheckError(problems);
    return known;
  }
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
