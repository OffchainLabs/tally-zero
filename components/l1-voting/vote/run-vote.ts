import { toast } from "sonner";
import {
  type Address,
  type Hex,
  isAddressEqual,
  type PublicClient,
  WaitForTransactionReceiptTimeoutError,
} from "viem";

import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { shortenAddress } from "@/lib/format-utils";
import * as ballot from "@/lib/l1-voting/later-vote";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { TxCancelledError } from "@/lib/l1-voting/sent-tx";

import type { PendingStep, VoteIdentity, voteScope } from "./pending-step";
import {
  countedReceipt,
  createVoteChain,
  hasVoted,
  missingStep,
  stopped,
  VoteBlockedError,
  type VoteChain,
} from "./vote-chain";
import { createVoteWallet, type useVoteWallet } from "./vote-wallet";
import { type ReadyVote, type RunRow, SUPPORT } from "./VoteSteps";

const unconfirmedVote =
  "The transaction was mined, but the governor has not confirmed this vote yet. Check the transaction before trying again.";
export const voteToast = { id: "l1-vote" };
const MAX_ROUNDS = 4;

function choiceLabel(support: number) {
  return SUPPORT.find((s) => s.value === support)?.label ?? "earlier";
}

export type VoteRunOptions = VoteIdentity & {
  l1: PublicClient | undefined;
  l2: PublicClient | undefined;
  voterIsContract: boolean | undefined;
  refreshClaim: () => void;
  /** A new object each time the authorization checkbox changes or resets. */
  consent?: object;
  verifyConsent: () => Promise<boolean>;
  read: (delegate: Address, voter: Address) => Promise<ballot.LaterVote>;
};

/** Narrow the panel's optional inputs once, before starting any wallet work. */
export function voteTarget(options: VoteRunOptions, proposal: bigint | null) {
  const {
    address,
    voter,
    forDelegate: delegate,
    deployment,
    l1,
    l2,
    voterIsContract: queues,
    ...rest
  } = options;
  if (!address || !voter || !delegate || !deployment || !l1 || !l2) return null;
  if (proposal === null || queues === undefined) return null;
  return {
    ...rest,
    address,
    voter,
    delegate,
    deployment,
    l1,
    queues,
    proposal,
  };
}

/** Inputs pinned at click time, with callbacks for the panel that started the run. */
export type VoteRun = NonNullable<ReturnType<typeof voteTarget>> & {
  resend: boolean;
  support: number;
  choice: number;
  pending: PendingStep | null;
  scope: ReturnType<typeof voteScope>;
  wallet: ReturnType<typeof useVoteWallet>;
  consentIsCurrent: () => boolean;
  isCurrent: () => boolean;
  assertCurrent: () => void;
  settle: (entry: PendingStep, next?: PendingStep | null) => void;
  setPending: (entry: PendingStep | null) => void;
  setRow: (kind: RunRow["kind"], status: RunRow["status"], tx?: Hex) => void;
  showPlan: (plan: ReadyVote | null) => void;
  pauseQueue: (entry: PendingStep | null, from?: ReadyVote) => never;
  setAuthorized: (authorized: boolean) => void;
  setSupport: (support: number) => void;
  setVoteTx: (hash: Hex) => void;
};

export async function executeVote(run: VoteRun) {
  const { pending, scope, choice, voter, setPending, settle, isCurrent } = run;
  const chain = createVoteChain(run);
  let voteChoice: string | null = null;
  try {
    // The previous panel may have mined and cleared a hash this panel still shows.
    const prior = scope.recover() ?? pending;
    if (prior && prior !== pending) setPending(prior);
    if (prior?.kind === "claim" && scope.otherClaim(prior)) {
      await recoverOtherClaim(run, chain, prior);
      return;
    }
    if (prior && prior.kind !== "vote" && !(prior.queued && run.resend)) {
      await recoverStep(run, chain, prior);
      return;
    }
    if (prior?.kind === "vote" && !prior.queued) {
      voteChoice = choiceLabel(prior.support);
      await recoverVote(run, chain, prior);
      return;
    }

    run.assertCurrent();
    try {
      await run.wallet.ensure();
    } catch {
      // useEnsureChain has said why, or the voter declined.
      throw stopped;
    }
    const initial = await chain.readFresh();
    if (prior?.kind === "vote" && hasVoted(initial)) {
      settle(prior);
      return recordVote(run);
    }
    if (initial.status === "ready") run.showPlan(initial);
    const wallet = createVoteWallet(run, chain);
    const plan = await prepareVote(run, chain, wallet, initial);
    run.assertCurrent();
    if (run.authorizing) {
      run.setAuthorized(true);
      toast.success(
        `${shortenAddress(voter)} can now vote with these votes on this proposal`
      );
      return;
    }

    voteChoice = choiceLabel(choice);
    const sent = await wallet.sendOnce(plan, "vote");
    recordVote(run, sent.hash, sent.support);
  } catch (error) {
    if (!isCurrent() || error === stopped) return;
    run.showPlan(null);
    if (error instanceof WaitForTransactionReceiptTimeoutError && voteChoice)
      toast.error(
        `Your ${voteChoice} vote is still pending on Ethereum. Voting again waits for it instead of sending another.`,
        voteToast
      );
    else if (error instanceof VoteBlockedError || !isUserRejectedError(error))
      toast.error(
        error instanceof Error
          ? readErrorText(error)
          : getErrorMessage(error, "vote"),
        voteToast
      );
  }
}

function recordVote(
  run: VoteRun,
  hash?: Hex,
  recorded = run.support,
  recovered = false
) {
  const { setRow, setSupport, setVoteTx, choice } = run;
  setRow("vote", "done", hash);
  if (!hash) {
    toast.success("This address's vote is recorded on Ethereum", voteToast);
    return;
  }
  setSupport(recorded);
  setVoteTx(hash);
  if (recovered || recorded !== choice)
    toast.success(
      `Your ${choiceLabel(recorded)} vote is recorded on Ethereum`,
      voteToast
    );
  else toast.success("Vote recorded on Ethereum");
}

// A claim for A must resolve before the same wallet can claim B.
async function recoverOtherClaim(
  run: VoteRun,
  chain: VoteChain,
  prior: Extract<PendingStep, { kind: "claim" }>
) {
  const current = await chain.readFresh();
  const claimed = current.status === "ready" && current.l1Claim?.replaces;
  if (claimed && isAddressEqual(claimed, prior.delegate)) {
    chain.confirmStep(prior, current.head);
    run.settle(prior);
  } else if (prior.queued) {
    throw new VoteBlockedError(
      `Check the queued claim for ${prior.delegate} in your wallet. If its owners rejected it, confirm that here before continuing.`
    );
  } else await chain.waitForStep(prior);
  run.refreshClaim();
}

// Check the chain first in case a repriced copy mined under another hash.
async function recoverStep(
  run: VoteRun,
  chain: VoteChain,
  prior: Exclude<PendingStep, { kind: "vote" }>
) {
  const { settle, pauseQueue, setRow } = run;
  const { readFresh, blocked, waitForStep } = chain;
  // If the read after a failed step fails too, report the step's own error.
  const listed = async (failure?: unknown) => {
    const v = await readFresh().catch((error: unknown) => {
      throw failure ?? error;
    });
    if (v.status === "blocked") throw blocked(v);
    if (ballot.voteSteps(v).includes(prior.kind)) return true;
    chain.confirmStep(prior, v.head);
    return false;
  };
  if (await listed()) {
    if (prior.queued) pauseQueue(prior);
    setRow(prior.kind, "confirming", prior.hash);
    const receipt = await waitForStep(prior).catch(async (error: unknown) => {
      if (error === stopped || error instanceof TxCancelledError) throw error;
      if (await listed(error)) throw error;
      return null;
    });
    if (receipt) return setRow(prior.kind, "done", receipt.transactionHash);
  }
  settle(prior);
  return setRow(prior.kind, "done");
}

async function recoverVote(
  run: VoteRun,
  chain: VoteChain,
  prior: Extract<PendingStep, { kind: "vote" }>
) {
  const { chainId, isCurrent, l1, settle, support, setRow } = run;
  const { alreadyVoted, waitForStep } = chain;
  // A wait can't see a copy the wallet sped up before it started, so ask the governor first.
  const counted = await alreadyVoted().catch((error: unknown) => {
    if (error === stopped || prior.mined) throw error;
    return false;
  });
  if (counted) {
    const own = await countedReceipt(chainId, isCurrent, l1, prior);
    run.assertCurrent();
    if (own !== undefined) settle(prior);
    return own
      ? recordVote(run, prior.hash, prior.support, true)
      : recordVote(run);
  }
  if (prior.mined) throw new VoteBlockedError(unconfirmedVote);
  if (prior.support !== support)
    toast.info(
      `Your ${choiceLabel(prior.support)} vote is still pending on Ethereum. Waiting for it instead of sending another.`,
      voteToast
    );
  setRow("vote", "confirming", prior.hash);
  const { transactionHash: hash } = await waitForStep(prior, true);
  if (!(await alreadyVoted())) throw new VoteBlockedError(unconfirmedVote);
  settle({ ...prior, hash });
  return recordVote(run, hash, prior.support, true);
}

async function prepareVote(
  run: VoteRun,
  chain: VoteChain,
  wallet: ReturnType<typeof createVoteWallet>,
  initial: ballot.LaterVote
) {
  const { deployment, delegate, voter, authorizing, setRow } = run;
  const { readFresh, blocked, rememberBlock } = chain;
  let signed: { assertionHash: Hex; value: Hex } | undefined;
  const proofsFor = (v: ReadyVote) => {
    const signature =
      signed?.assertionHash === v.assertionHash ? signed.value : undefined;
    return ballot.proofTransaction(deployment, v, delegate, voter, signature);
  };
  // A competing proof can finish all or part of this step.
  const step = async (
    kind: "proofs" | "claim",
    from: ReadyVote,
    tx: ballot.EncodedTx
  ) => {
    try {
      const { hash } = await wallet.sendOnce(from, kind, tx);
      setRow(kind, "done", hash);
    } catch (error) {
      if (
        chain.awaitingReceipt ||
        error instanceof TxCancelledError ||
        isUserRejectedError(error) ||
        error === stopped ||
        error instanceof VoteBlockedError
      )
        throw error;
      // If this read fails too, report the failure that led to it.
      const again = await readFresh().catch(() => {
        throw error;
      });
      rememberBlock(again.head);
      if (again.status === "blocked") return again;
      // After a definitive failure, someone else may have proved part of the bundle.
      const rest = kind === "proofs" ? proofsFor(again) : null;
      if (
        (rest && rest.to === tx.to && rest.data === tx.data) ||
        (kind === "claim" && again.l1Claim?.replaces === null)
      )
        throw error;
      setRow(kind, rest ? "todo" : "done");
      return again;
    }
    return readFresh();
  };

  let v = initial;
  for (let round = 0; ; round++) {
    if (v.status === "blocked") throw blocked(v);
    if (!authorizing && v.l1Claim?.replaces) {
      run.refreshClaim();
      throw new VoteBlockedError(
        "The Ethereum voting power source changed. Review the updated pairing before voting."
      );
    }
    if (round >= MAX_ROUNDS) throw new VoteBlockedError(missingStep);
    if (v.signer && signed?.assertionHash !== v.assertionHash)
      signed = await wallet.sign(v);
    const proofs = proofsFor(v);
    if (proofs) v = await step("proofs", v, proofs);
    else if (!authorizing && v.l1Claim) {
      const tx = ballot.l1ClaimTransaction(deployment, delegate);
      v = await step("claim", v, tx);
    } else return v;
  }
}
