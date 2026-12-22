import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  concatHex,
  type Hex,
  isAddressEqual,
  keccak256,
  type PublicClient,
  recoverTypedDataAddress,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import {
  useAccount,
  useConfig,
  useSendTransaction,
  useWriteContract,
} from "wagmi";
import { getAccount, getWalletClient } from "wagmi/actions";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { shortenAddress } from "@/lib/format-utils";
import * as ballot from "@/lib/l1-voting/later-vote";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { TxCancelledError, waitForSentTx } from "@/lib/l1-voting/sent-tx";

import { claimReceipt, saveClaimReceipt } from "./claim-receipt";
import type { PendingStep } from "./pending-step";
import * as steps from "./pending-step";
import { blockerCopy } from "./VoteStatus";
import { type ReadyVote, type RunRow, SUPPORT } from "./VoteSteps";

// Expected pauses stop the run without reporting a wallet failure.
const stopped = new Error("Vote run stopped");
class VoteBlockedError extends Error {}
const promptBusy =
  "Another wallet request is in progress. Check it before continuing.";
const unconfirmedVote =
  "The transaction was mined, but the governor has not confirmed this vote yet. Check the transaction before trying again.";
const missingStep =
  "Ethereum still lists a step as missing after it was mined. Try again in a minute.";
const voteToast = { id: "l1-vote" };

const hasVoted = (v: ballot.LaterVote) =>
  v.status === "blocked" && v.blocker.code === "ALREADY_VOTED";

function lookup(l1: PublicClient, hash: Hex) {
  return l1
    .getTransactionReceipt?.({ hash })
    .catch((error: unknown) =>
      error instanceof TransactionReceiptNotFoundError ? null : undefined
    );
}

function choiceLabel(support: number) {
  return SUPPORT.find((s) => s.value === support)?.label ?? "earlier";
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
const MAX_ROUNDS = 4;

type VoteRunOptions = steps.VoteIdentity & {
  l1: PublicClient | undefined;
  l2: PublicClient | undefined;
  voterIsContract: boolean | undefined;
  refreshClaim: () => void;
  /** A new object each time the authorization checkbox changes or resets. */
  consent?: object;
  verifyConsent: () => Promise<boolean>;
  read: (delegate: Address, voter: Address) => Promise<ballot.LaterVote>;
};

/** Keep pending transactions through remounts, and the visible steps scoped to the current voter. */
export function useVoteRunner(options: VoteRunOptions) {
  const { chainId, l1, deployment, address, forDelegate, voter, authorizing } =
    options;
  const { l2, voterIsContract: queues, consent } = options;
  const { connector, isConnected } = useAccount();
  // While connecting another wallet, Wagmi may still expose the previous connector.
  const connectorUid = isConnected ? connector?.uid : undefined;
  const { ensure, isWrongNetwork } = useEnsureChain(chainId);
  const { sendTransactionAsync } = useSendTransaction();
  const config = useConfig();
  const { writeContractAsync } = useWriteContract();

  // Keep the starting plan so steps mined during this run show their transactions.
  const [plan, setPlan] = useState<ReadyVote | null>(null);
  const [running, setRunning] = useState(false);
  const [voteTx, setVoteTx] = useState<Hex | null>(null);
  const [authorized, setAuthorized] = useState(false);

  const {
    proposal,
    voteKey,
    proofKey,
    proofCall,
    keys,
    runFor,
    slots,
    recover,
    otherClaim,
  } = steps.voteScope(options);
  const queuedRows = (entry: PendingStep | null): RunRow[] =>
    entry?.queued && !otherClaim(entry)
      ? [{ kind: entry.kind, status: "queued" }]
      : [];
  const [pending, setPending] = useState(recover);
  const [rows, setRows] = useState<RunRow[]>(() => queuedRows(pending));
  // Shared proofs and claims carry their choice only on the original proposal.
  const storedChoice = (entry: PendingStep | null) =>
    entry &&
    !otherClaim(entry) &&
    (entry.kind === "vote" || entry.proposal === proposal?.toString())
      ? entry.support
      : null;
  const [support, setSupport] = useState(() => storedChoice(pending) ?? 1);
  const [queuedPlan, setQueuedPlan] = useState<ReadyVote | null>(null);
  const queuedChoice = storedChoice(pending) ?? support;
  const queuedStep =
    pending?.queued && !otherClaim(pending)
      ? { kind: pending.kind, from: queuedPlan, support: queuedChoice }
      : null;
  const lastVote = useRef<{
    voteKey: string;
    hash: Hex;
    support: number;
  } | null>(null);
  // Compare committed panel instances, so switching away and back cannot revive an old run.
  const [panel, setPanel] = useState({ runFor, voteKey, l1, l2, connectorUid });
  const currentPanel = useRef<typeof panel | null>(null);
  const runningPanel = useRef<typeof panel | null>(null);
  const currentConsent = useRef(consent);
  useLayoutEffect(() => {
    currentConsent.current = consent;
  }, [consent]);
  useLayoutEffect(() => {
    if (!authorizing) return steps.watchVote(voteKey, setPending);
  }, [authorizing, voteKey]);
  useLayoutEffect(() => {
    currentPanel.current = panel;
    return () => {
      currentPanel.current = null;
    };
  }, [panel]);
  const isCurrent = () => currentPanel.current === panel;
  function settle(entry: PendingStep, next: PendingStep | null = null) {
    // A receipt can settle after navigation. Update only its own hash in storage.
    for (const slot of slots(entry)) {
      if (steps.readPending(slot)?.hash === entry.hash)
        steps.savePending(slot, next);
    }
    if (!isCurrent()) return;
    setPending(next);
    setQueuedPlan(null);
  }

  // The governor only confirms participation. A matching successful receipt
  // is required to display the stored choice and link, including after reload.
  async function countedReceipt(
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

  /** Reconcile a counted preview without switching chains, waiting or sending. */
  async function reconcileVote(preview: ballot.LaterVote) {
    if (
      !l1 ||
      !isCurrent() ||
      runningPanel.current === panel ||
      !hasVoted(preview)
    )
      return;
    if (preview.head < observeVoteHead(chainId, preview.head).head) return;
    const prior = recover();
    if (prior?.kind !== "vote") return;
    const own = await countedReceipt(l1, prior);
    if (
      !isCurrent() ||
      runningPanel.current === panel ||
      own === undefined ||
      steps.readPending(voteKey)?.hash !== prior.hash
    )
      return;
    settle(prior);
    setRows([
      { kind: "vote", status: "done", tx: own ? prior.hash : undefined },
    ]);
    if (own) {
      setSupport(prior.support);
      setVoteTx(prior.hash);
    }
  }

  // A new panel only shows steps recovered for its own keys.
  if (
    runFor !== panel.runFor ||
    l1 !== panel.l1 ||
    l2 !== panel.l2 ||
    connectorUid !== panel.connectorUid
  ) {
    setPanel({ runFor, voteKey, l1, l2, connectorUid });
    setRunning(false);
    const restored = recover();
    setPending(restored);
    const restoredChoice = storedChoice(restored);
    if (voteKey !== panel.voteKey || restoredChoice !== null)
      setSupport(restoredChoice ?? 1);
    setQueuedPlan(null);
    setRows(queuedRows(restored));
    setAuthorized(false);
    setVoteTx(null);
    setPlan(null);
  }

  /** `resend`: send again the step that waits in a contract wallet's queue, and nothing else. */
  async function runVote(refetch: () => void, resend = false) {
    if (!isConnected || !isCurrent() || runningPanel.current === panel) return;
    if (!address || !voter || !forDelegate || !l1 || !l2 || !deployment) return;
    if (proposal === null || queues === undefined) return;
    const delegate = forDelegate;
    if (queues && isWrongNetwork) return;
    const choice = queuedStep?.kind === "vote" ? queuedStep.support : support;
    // A second click can arrive before React commits the running state.
    runningPanel.current = panel;
    setRunning(true);
    setVoteTx(null);
    const live = () => {
      if (!isCurrent()) throw stopped;
    };
    function setRow(kind: RunRow["kind"], status: RunRow["status"], tx?: Hex) {
      live();
      setRows((rows) => [
        ...rows.filter((row) => row.kind !== kind),
        { kind, status, tx },
      ]);
    }
    const floor = observeVoteHead(chainId, BigInt(0));
    let minedStep = false;
    const rememberBlock = (block: bigint) => {
      if (block > floor.head) floor.head = block;
      floor.mined = true;
    };
    // Check again after asynchronous consent and signing.
    const checkPlan = ({ head }: ReadyVote) => {
      live();
      if (head < floor.head)
        throw new VoteBlockedError(
          "A newer Ethereum block was read. Review the updated steps and try again."
        );
    };
    // The wallet can leave Ethereum after ensure(), including during consent
    // or a receipt wait. Bind the prompt to the connector that began the run.
    const wallet = { account: address, connector };
    function prompt<T>(
      slot: string,
      from: ReadyVote,
      request: () => Promise<T>
    ) {
      return steps.promptOnce(slot, async () => {
        if (connector && (await connector.getChainId()) !== chainId)
          throw new VoteBlockedError(
            "The wallet changed networks. Review the vote and try again."
          );
        checkPlan(from);
        if (authorizing && currentConsent.current !== consent)
          throw new VoteBlockedError(
            "Review the pairing and confirm the voting wallet again."
          );
        return request();
      });
    }
    const { read } = options;
    const fresh = async () => {
      const attempts = minedStep ? 5 : 3;
      for (let i = 1; ; i++) {
        live();
        const next = await read(delegate, voter).catch((error: unknown) => {
          if (!floor.mined || i === attempts) throw error;
          return null;
        });
        // An abandoned panel can still tell us how far this chain has advanced.
        if (next) observeVoteHead(chainId, next.head);
        live();
        if (next && next.head === floor.head) return next;
        if (i === attempts)
          throw new VoteBlockedError(
            "The Ethereum RPC is behind a block this page already saw. Try again once it catches up."
          );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };

    function pauseQueue(entry: PendingStep | null, from?: ReadyVote): never {
      live();
      setPending(entry);
      setRows(queuedRows(entry));
      setPlan(null);
      if (from) setQueuedPlan(from);
      else
        toast.info(
          !resend
            ? "The queued step hasn't run yet. Once its owners execute it, continue with the next step."
            : entry?.queued
              ? "Nothing was sent. This proposal has an earlier step to send first. If the queued step was rejected, say so below, then continue."
              : "The queued step already ran. Continue with the next step.",
          voteToast
        );
      throw stopped;
    }

    function checkPending(kind: PendingStep["kind"], from: ReadyVote) {
      const existing = recover(
        kind === "proofs" ? from.assertionHash : undefined
      );
      if (existing && (!queues || !existing.queued || otherClaim(existing))) {
        setPending(existing);
        throw new VoteBlockedError(
          "An earlier transaction is pending. Check it before continuing."
        );
      }
      if (queues && !resend && existing) pauseQueue(existing);
      if (
        queues &&
        resend &&
        (existing?.kind !== kind ||
          existing.hash !== pending?.hash ||
          (kind === "vote" && existing.support !== choice))
      )
        pauseQueue(existing);
      return existing;
    }

    // A wallet may sign the same claim differently on retry. Identify the ordered
    // calls before signing, using an empty signature only for this local digest.
    const checkedProofId = (from: ReadyVote, call?: ballot.EncodedTx) => {
      const tx = from.signer
        ? ballot.proofTransaction(deployment, from, delegate, voter, "0x")
        : call;
      if (!tx) throw new VoteBlockedError(missingStep);
      const id = keccak256(concatHex([tx.to, tx.data]));
      if (floor.proofs.has(proofCall(from.assertionHash, id)))
        throw new VoteBlockedError(missingStep);
      return id;
    };

    const sendOnce = async (
      from: ReadyVote,
      ...[kind, tx]: ["vote"] | ["proofs" | "claim", ballot.EncodedTx]
    ) => {
      checkPlan(from);
      const callId = kind === "proofs" ? checkedProofId(from, tx) : undefined;
      if (kind === "vote" && lastVote.current?.voteKey === voteKey)
        return lastVote.current;
      // Claims are mutable. A later block can legitimately require a new claim.
      if (kind === "claim") {
        const held = claimReceipt(keys.claim);
        if (held && from.head <= held.block)
          throw new VoteBlockedError(
            "A claim just mined. Wait for the Ethereum pairing to update."
          );
        const claim = floor.claims.get(keys.claim);
        if (claim && from.head <= claim.block) {
          if (!isAddressEqual(claim.delegate, delegate))
            throw new VoteBlockedError(
              "A different pairing just mined. Refresh the pairing before continuing."
            );
          return { hash: claim.hash, support: choice };
        }
      }
      const existing = checkPending(kind, from);
      setRow(kind, "wallet");
      const slot =
        kind === "proofs" ? proofKey(from.assertionHash) : keys[kind];
      const entry = await prompt(slot, from, async () => {
        const hash = tx
          ? await sendTransactionAsync({ ...tx, ...wallet, chainId })
          : await writeContractAsync({
              ...wallet,
              chainId,
              address: deployment.governor,
              abi: L1ArbitrumGovernorAbi,
              functionName: "castVote",
              args: [proposal, choice],
            });
        const details = {
          hash,
          queued: queues,
          support: choice,
          proposal: proposal.toString(),
        };
        const sent: PendingStep =
          kind === "proofs"
            ? { ...details, kind, assertionHash: from.assertionHash, callId }
            : kind === "claim"
              ? { ...details, kind, delegate, replaced: from.l1Claim?.replaces }
              : { ...details, kind };
        // Persist before releasing the prompt, even if its panel unmounted.
        if (existing?.kind === "proofs" && kind === "proofs") settle(existing);
        for (const target of slots(sent)) steps.savePending(target, sent);
        return sent;
      });
      if (!entry) throw new VoteBlockedError(promptBusy);
      live();
      if (queues) pauseQueue(entry, from);
      setPending(entry);
      setRow(kind, "confirming", entry.hash);
      const receipt = await wait(entry);
      const minedTx = { hash: receipt.transactionHash, support: entry.support };
      if (kind === "vote") lastVote.current = { voteKey, ...minedTx };
      return minedTx;
    };
    const context = { chainId, delegate, voter, connected: address };
    function blocked(v: Extract<ballot.LaterVote, { status: "blocked" }>) {
      const copy = blockerCopy(v.blocker, { ...context, head: v.head });
      return new VoteBlockedError(copy.body);
    }
    // Registration may still read the previous pairing. A fresh mapping can
    // confirm the claim without identifying the transaction that executed it.
    function holdClaim(entry: PendingStep, block: bigint, hash: Hex | null) {
      if (
        entry.kind === "claim" &&
        steps.readPending(keys.claim)?.hash === entry.hash
      )
        saveClaimReceipt(keys.claim, {
          names: entry.delegate,
          replaced: entry.replaced,
          hash,
          block,
          at: Date.now(),
        });
    }
    // A failed receipt RPC leaves the original call in flight. Only a mined
    // receipt (including a revert or replacement) permits rebuilding the step.
    let awaitingReceipt = false;
    const wait = async (entry: PendingStep, recoveringVote = false) => {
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
      // Keep the mined hash (including a repriced copy) until the governor
      // confirms the recovered ballot. A failed read must not unlock another send.
      const success = receipt.status === "success";
      const { transactionHash } = receipt;
      if (success) {
        minedStep = true;
        if (entry.kind === "proofs" && entry.assertionHash && entry.callId)
          floor.proofs.add(proofCall(entry.assertionHash, entry.callId));
        holdClaim(entry, receipt.blockNumber, transactionHash);
        if (
          entry.kind === "claim" &&
          receipt.blockNumber >=
            (floor.claims.get(keys.claim)?.block ?? BigInt(0))
        )
          floor.claims.set(keys.claim, {
            delegate: entry.delegate,
            block: receipt.blockNumber,
            hash: transactionHash,
          });
      }
      if (entry.kind === "vote" && success && (recoveringVote || !isCurrent()))
        settle(entry, { ...entry, hash: transactionHash, mined: true });
      else settle(entry);
      live();
      if (!success) {
        if (entry.kind === "vote" && (await alreadyVoted()))
          throw new VoteBlockedError(
            "This address had already voted on this proposal, so this vote failed. The earlier vote is the one that counts."
          );
        throw new Error("The transaction failed on Ethereum.");
      }
      return receipt;
    };
    const alreadyVoted = () => fresh().then(hasVoted);
    const recordVote = (hash?: Hex, recorded = support, recovered = false) => {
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
    };
    let voteChoice: string | null = null;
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
        const { hash } = await sendOnce(from, kind, tx);
        setRow(kind, "done", hash);
      } catch (error) {
        if (
          awaitingReceipt ||
          error instanceof TxCancelledError ||
          isUserRejectedError(error) ||
          error === stopped ||
          error instanceof VoteBlockedError
        )
          throw error;
        const again = await fresh();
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
      return fresh();
    };

    try {
      // The previous panel may have mined and cleared a hash this panel still shows.
      const prior = recover() ?? pending;
      if (prior && prior !== pending) setPending(prior);
      // A claim for A must resolve before the same wallet can claim B.
      if (prior?.kind === "claim" && otherClaim(prior)) {
        const current = await fresh();
        const claimed = current.status === "ready" && current.l1Claim?.replaces;
        if (claimed && isAddressEqual(claimed, prior.delegate)) {
          rememberBlock(current.head);
          holdClaim(prior, current.head, null);
          settle(prior);
        } else if (prior.queued) {
          throw new VoteBlockedError(
            `Check the queued claim for ${prior.delegate} in your wallet. If its owners rejected it, confirm that here before continuing.`
          );
        } else await wait(prior);
        return options.refreshClaim();
      }
      // Check the chain first in case a repriced copy mined under another hash.
      if (prior && prior.kind !== "vote" && !(prior.queued && resend)) {
        const listed = async () => {
          const v = await fresh();
          if (v.status === "blocked") throw blocked(v);
          if (ballot.voteSteps(v).includes(prior.kind)) return true;
          rememberBlock(v.head);
          holdClaim(prior, v.head, null);
          return false;
        };
        if (await listed()) {
          if (prior.queued) pauseQueue(prior);
          setRow(prior.kind, "confirming", prior.hash);
          const receipt = await wait(prior).catch(async (error: unknown) => {
            if (error === stopped || error instanceof TxCancelledError)
              throw error;
            if (await listed()) throw error;
            return null;
          });
          if (receipt)
            return setRow(prior.kind, "done", receipt.transactionHash);
        }
        settle(prior);
        return setRow(prior.kind, "done");
      }
      if (prior?.kind === "vote" && !prior.queued) {
        voteChoice = choiceLabel(prior.support);
        // A wait can't see a copy the wallet sped up before it started, so ask the governor first.
        const counted = await alreadyVoted().catch((error: unknown) => {
          if (error === stopped || prior.mined) throw error;
          return false;
        });
        if (counted) {
          const own = await countedReceipt(l1, prior);
          live();
          if (own !== undefined) settle(prior);
          return own
            ? recordVote(prior.hash, prior.support, true)
            : recordVote();
        }
        if (prior.mined) throw new VoteBlockedError(unconfirmedVote);
        if (prior.support !== support)
          toast.info(
            `Your ${voteChoice} vote is still pending on Ethereum. Waiting for it instead of sending another.`,
            voteToast
          );
        setRow("vote", "confirming", prior.hash);
        const { transactionHash: hash } = await wait(prior, true);
        if (!(await alreadyVoted()))
          throw new VoteBlockedError(unconfirmedVote);
        settle({ ...prior, hash });
        return recordVote(hash, prior.support, true);
      }
      live();
      await ensure();
      let v = await fresh();
      if (prior?.kind === "vote" && hasVoted(v)) {
        settle(prior);
        return recordVote();
      }
      if (v.status === "ready") {
        setPlan(v);
        setRows(ballot.voteSteps(v).map((kind) => ({ kind, status: "todo" })));
      }
      for (let round = 0; ; round++) {
        if (v.status === "blocked") throw blocked(v);
        if (!authorizing && v.l1Claim?.replaces) {
          options.refreshClaim();
          throw new VoteBlockedError(
            "The Ethereum voting power source changed. Review the updated pairing before voting. Change it on the registration page."
          );
        }
        if (round >= MAX_ROUNDS) throw new VoteBlockedError(missingStep);
        if (v.signer && signed?.assertionHash !== v.assertionHash) {
          // Only the delegate's own key can sign (claimL1AddressBySig recovers it), and only
          // with ECDSA: a contract wallet's signature would revert.
          if (!isAddressEqual(v.signer, address) || queues)
            throw new VoteBlockedError(
              `${shortenAddress(delegate)} has to sign for ${shortenAddress(voter)} on this proposal. Send ${shortenAddress(delegate)} the signing link from this panel.`
            );
          const approved = !authorizing || (await options.verifyConsent());
          checkPlan(v);
          if (!approved)
            throw new VoteBlockedError(
              "The current pairing changed or could not be checked. Review it before signing."
            );
          // Resolving the provider can pause. Finish that work before the last
          // checks and sign directly on the pinned client without another lookup.
          const signer = await getWalletClient(config, { ...wallet, chainId });
          checkPlan(v);
          checkPending("proofs", v);
          checkedProofId(v);
          setRow("sign", "wallet");
          const { l1ChainId, stateMirror } = deployment;
          const { assertionHash } = v;
          const claim = ballot.claimTypedData(
            l1ChainId,
            stateMirror,
            assertionHash,
            voter
          );
          const value = await prompt(proofKey(assertionHash), v, () => {
            const active = getAccount(config);
            if (
              !active.isConnected ||
              active.connector?.uid !== connectorUid ||
              active.address !== address ||
              active.chainId !== chainId
            )
              throw new VoteBlockedError(
                "The wallet changed. Review the vote and try again."
              );
            return signer.signTypedData({ ...claim, account: address });
          });
          if (!value) throw new VoteBlockedError(promptBusy);
          const recovered = await recoverTypedDataAddress({
            ...claim,
            signature: value,
          }).catch(() => null);
          live();
          if (!recovered || !isAddressEqual(recovered, address))
            throw new VoteBlockedError(
              "This signature isn't from this address's own key, so Ethereum would reject it. A smart wallet has to pair on Arbitrum One instead, which applies to later proposals, not this one."
            );
          signed = { assertionHash, value };
          setRow("sign", "done");
        }
        const proofs = proofsFor(v);
        if (proofs) v = await step("proofs", v, proofs);
        else if (!authorizing && v.l1Claim) {
          const tx = ballot.l1ClaimTransaction(deployment, delegate);
          v = await step("claim", v, tx);
        } else break;
      }

      if (authorizing) {
        setAuthorized(true);
        toast.success(
          `${shortenAddress(voter)} can now vote with these votes on this proposal`
        );
        return;
      }

      voteChoice = choiceLabel(choice);
      const sent = await sendOnce(v, "vote");
      recordVote(sent.hash, sent.support);
    } catch (error) {
      if (!isCurrent() || error === stopped) return;
      setRows(queuedRows(recover()));
      setPlan(null);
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
    } finally {
      if (runningPanel.current === panel) runningPanel.current = null;
      if (isCurrent()) {
        setRunning(false);
        void refetch();
      }
    }
  }

  function cancelAuthorization() {
    setAuthorized(false);
    setRows([]);
    setPlan(null);
  }
  return {
    rows,
    plan,
    running,
    voteTx,
    authorized,
    queuedStep,
    previousClaim:
      pending?.kind === "claim" && pending.queued && otherClaim(pending)
        ? pending.delegate
        : null,
    queued: !!queuedStep,
    support,
    setSupport,
    wrongContractNetwork: !!queues && !!isWrongNetwork,
    pending: !pending?.queued ? pending : null,
    forgetPending: () => {
      if (!pending || running) return;
      settle(pending);
      // A queued step's row would still say it waits in the queue.
      setRows([]);
    },
    runVote,
    reconcileVote,
    cancelAuthorization,
  };
}
