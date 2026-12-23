import {
  TransactionReceiptNotFoundError,
  isAddressEqual,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";

import type { LaterVote } from "@/lib/l1-voting/later-vote";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";

import { claimReceipt, saveClaimReceipt } from "./claim-receipt";
import { readPending, type PendingStep } from "./pending-step";
import type { VoteRun } from "./run-vote";
import { blockerCopy } from "./VoteStatus";
import type { ReadyVote } from "./VoteSteps";

// Expected pauses stop the run without reporting a wallet failure.
export const stopped = new Error("Vote run stopped");
export class VoteBlockedError extends Error {}
export const missingStep =
  "Ethereum still lists a step as missing after it was mined. Try again in a minute.";

export const hasVoted = (v: LaterVote) =>
  v.status === "blocked" && v.blocker.code === "ALREADY_VOTED";

function lookup(l1: PublicClient, hash: Hex) {
  return l1
    .getTransactionReceipt?.({ hash })
    .catch((error: unknown) =>
      error instanceof TransactionReceiptNotFoundError ? null : undefined
    );
}

// A different panel can recover the receipt, even after the sender unmounts.
type ChainHistory = {
  head: bigint;
  mined: boolean;
  proofs: Set<string>;
  claims: Map<string, { delegate: Address; block: bigint; hash: Hex }>;
};
export const voteHistory = new Map<number, ChainHistory>();

export function observeVoteHead(chainId: number, head: bigint) {
  let chain = voteHistory.get(chainId);
  if (!chain) {
    chain = { head, mined: false, proofs: new Set(), claims: new Map() };
    voteHistory.set(chainId, chain);
  } else if (head > chain.head) chain.head = head;
  return chain;
}

// The governor only confirms participation. A matching successful receipt
// is required to display the stored choice and link, including after reload.
export async function countedReceipt(
  chainId: number,
  isCurrent: () => boolean,
  client: PublicClient,
  entry: Extract<PendingStep, { kind: "vote" }>
) {
  if (entry.queued) return false;
  if (entry.mined === true) return true;
  let receipt = await lookup(client, entry.hash);
  if (receipt === undefined && isCurrent()) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (isCurrent()) receipt = await lookup(client, entry.hash);
  }
  // Keep the hint on transport errors. A missing original is normal after
  // a speed-up, unless we previously saw it mine under this exact hash.
  if (receipt === undefined || (!receipt && entry.mined === "restored"))
    return undefined;
  if (receipt) observeVoteHead(chainId, receipt.blockNumber).mined = true;
  return (
    receipt?.status === "success" && receipt.transactionHash === entry.hash
  );
}

/** The latest head and mined calls are shared. Retry and receipt state belong to one run. */
export function createVoteChain(run: VoteRun) {
  const { chainId, l1, address, delegate, voter, isCurrent, settle } = run;
  const { read } = run;
  const { keys, proofCall } = run.scope;
  const floor = observeVoteHead(chainId, BigInt(0));
  let minedStep = false;
  const rememberBlock = (block: bigint) => {
    if (block > floor.head) floor.head = block;
    floor.mined = true;
  };
  // Check again after asynchronous consent and signing.
  const checkPlan = ({ head }: ReadyVote) => {
    run.assertCurrent();
    if (head < floor.head)
      throw new VoteBlockedError(
        "A newer Ethereum block was read. Review the updated steps and try again."
      );
  };

  async function readFresh() {
    const attempts = minedStep ? 5 : 3;
    for (let i = 1; ; i++) {
      run.assertCurrent();
      const next = await read(delegate, voter).catch((error: unknown) => {
        if (!floor.mined || i === attempts) throw error;
        return null;
      });
      // An abandoned panel can still tell us how far this chain has advanced.
      if (next) observeVoteHead(chainId, next.head);
      run.assertCurrent();
      if (next && next.head === floor.head) return next;
      if (i === attempts)
        throw new VoteBlockedError(
          "The Ethereum RPC is behind a block this page already saw. Try again once it catches up."
        );
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  const alreadyVoted = () => readFresh().then(hasVoted);

  const context = { chainId, delegate, voter, connected: address };
  function blocked(v: Extract<LaterVote, { status: "blocked" }>) {
    const copy = blockerCopy(v.blocker, { ...context, head: v.head });
    return new VoteBlockedError(copy.body);
  }

  // Registration may still read the previous pairing. A fresh mapping can
  // confirm the claim without identifying the transaction that executed it.
  function holdClaim(entry: PendingStep, block: bigint, hash: Hex | null) {
    if (entry.kind === "claim" && readPending(keys.claim)?.hash === entry.hash)
      saveClaimReceipt(keys.claim, {
        names: entry.delegate,
        replaced: entry.replaced,
        hash,
        block,
        at: Date.now(),
      });
  }

  function confirmStep(entry: PendingStep, head: bigint) {
    rememberBlock(head);
    holdClaim(entry, head, null);
  }

  function rememberSuccess(entry: PendingStep, receipt: TransactionReceipt) {
    const { transactionHash } = receipt;
    minedStep = true;
    if (entry.kind === "proofs" && entry.assertionHash && entry.callId)
      floor.proofs.add(proofCall(entry.assertionHash, entry.callId));
    holdClaim(entry, receipt.blockNumber, transactionHash);
    if (
      entry.kind === "claim" &&
      receipt.blockNumber >= (floor.claims.get(keys.claim)?.block ?? BigInt(0))
    )
      floor.claims.set(keys.claim, {
        delegate: entry.delegate,
        block: receipt.blockNumber,
        hash: transactionHash,
      });
  }

  // A failed receipt RPC leaves the original call in flight. Only a mined
  // receipt (including a revert or replacement) permits rebuilding the step.
  let awaitingReceipt = false;
  async function waitForStep(entry: PendingStep, recoveringVote = false) {
    awaitingReceipt = true;
    const { hash } = entry;
    const onMined = (block: bigint) => {
      awaitingReceipt = false;
      rememberBlock(block);
    };
    let receipt;
    try {
      receipt = await waitForSentTx(l1, hash, onMined);
    } catch (error) {
      // Replacements already notified onMined. Only retry unresolved lookups.
      if (!awaitingReceipt) settle(entry);
      if (!awaitingReceipt || !isCurrent()) throw error;
      receipt = await lookup(l1, hash);
      if (receipt?.transactionHash !== hash) throw error;
      onMined(receipt.blockNumber);
    }
    const { transactionHash, status } = receipt;
    const success = status === "success";
    if (success) rememberSuccess(entry, receipt);
    // Keep the mined hash (including a repriced copy) until the governor
    // confirms the recovered ballot. A failed read must not unlock another send.
    if (entry.kind === "vote" && success && (recoveringVote || !isCurrent()))
      settle(entry, { ...entry, hash: transactionHash, mined: true });
    else settle(entry);
    run.assertCurrent();
    if (!success) {
      // If this read fails too, still say that the transaction failed.
      if (entry.kind === "vote" && (await alreadyVoted().catch(() => false)))
        throw new VoteBlockedError(
          "This address had already voted on this proposal, so this vote failed. The earlier vote is the one that counts."
        );
      throw new Error("The transaction failed on Ethereum.");
    }
    return receipt;
  }

  // Claims are mutable. A later block can legitimately require a new claim.
  function previousClaim(head: bigint) {
    const held = claimReceipt(keys.claim);
    if (held && head <= held.block)
      throw new VoteBlockedError(
        "A claim just mined. Wait for the Ethereum pairing to update."
      );
    const claim = floor.claims.get(keys.claim);
    if (claim && head <= claim.block) {
      if (!isAddressEqual(claim.delegate, delegate))
        throw new VoteBlockedError(
          "A different pairing just mined. Refresh the pairing before continuing."
        );
      return claim.hash;
    }
  }

  return {
    readFresh,
    checkPlan,
    blocked,
    alreadyVoted,
    waitForStep,
    confirmStep,
    rememberBlock,
    previousClaim,
    proofMined: (assertion: Hex, id: Hex) =>
      floor.proofs.has(proofCall(assertion, id)),
    get awaitingReceipt() {
      return awaitingReceipt;
    },
  };
}

export type VoteChain = ReturnType<typeof createVoteChain>;
