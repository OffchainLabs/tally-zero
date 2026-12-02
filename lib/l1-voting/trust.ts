// What this site trusts when it sends an L1 voting transaction: addresses pinned in
// @offchainlabs/l1-voting-proving, and nothing the indexer says. Every vote plan, from the
// indexer or built on the user's own RPCs, is checked against them before a wallet sees it.

import {
  knownDeployment,
  multicall3Abi,
  pinDeployment,
  UnsafePlanError,
  validatePlan,
  type PinnedDeployment,
  type VotePlan,
} from "@offchainlabs/l1-voting-proving";
import type { Address, PublicClient } from "viem";
import { decodeFunctionData } from "viem";
import * as z from "zod";

import { isLocalChainsEnabled, LOCAL_L2_CHAIN_ID } from "@/config/chains";
import { env } from "@/env";
import { l1VotingApi } from "@/lib/l1-voting/api";

export {
  UnsafePlanError,
  type PinnedDeployment,
} from "@offchainlabs/l1-voting-proving";

// The fields the panel reads and the library's check does not: their shape, before any is used.
const decimal = z.string().regex(/^\d+$/, "not a whole number");
const planShape = z.object({
  blockers: z.array(z.object({ code: z.string(), message: z.string() })),
  provenVotingPower: decimal.nullable().optional(),
  checkpointBlock: decimal.nullable(),
  head: decimal,
  steps: z.array(z.object({ waitForBlock: decimal.optional() })),
});

/** Every way the plan departs from what L1 voting needs that `validatePlan` does not look at. */
function moreViolations(plan: VotePlan): string[] {
  const out: string[] = [];
  plan.steps.forEach((step, i) => {
    const where = `step ${i + 1} (${step.kind})`;
    // The lock must name a past block, so a step never waits beyond the block after the checkpoint.
    if (
      step.waitForBlock !== undefined &&
      (plan.checkpointBlock === null ||
        BigInt(step.waitForBlock) > BigInt(plan.checkpointBlock) + BigInt(1))
    )
      out.push(
        `${where}: waits for block ${step.waitForBlock}, past the checkpoint ${plan.checkpointBlock}`
      );
    // The claim is signed over the plan's assertion; without one there is nothing to sign.
    if (step.kind === "signature" && !plan.assertionHash)
      out.push(`${where}: the plan names no assertion to sign for`);
    // A call allowed to fail would let the bundle succeed with a proof or the lock missing.
    if (step.kind === "bundle" && step.data) {
      try {
        const { args } = decodeFunctionData({
          abi: multicall3Abi,
          data: step.data,
        });
        args[0].forEach((call, j) => {
          if (call.allowFailure)
            out.push(`${where}: call ${j + 1} may fail without reverting`);
        });
      } catch {
        // validatePlan already reports a bundle that is not aggregate3.
      }
    }
  });
  return out;
}

/**
 * Throws UnsafePlanError unless every step of `plan` is one L1 voting needs, and an Error when the
 * plan is not shaped like one.
 */
export function checkPlan(
  plan: VotePlan,
  ctx: {
    deployment: PinnedDeployment;
    proposalId: string;
    delegate: Address;
    l1Voter: Address;
  }
): VotePlan {
  const shape = planShape.safeParse(plan);
  if (!shape.success) {
    const issue = shape.error.issues[0];
    throw new Error(
      `The vote plan is malformed (${issue.path.join(".") || "plan"}: ${issue.message}).`
    );
  }
  const violations = [
    ...validatePlan(plan, { ...ctx, proposalId: BigInt(ctx.proposalId) }),
    ...moreViolations(plan),
  ];
  if (violations.length) throw new UnsafePlanError(violations);
  return plan;
}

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
