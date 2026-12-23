import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { Hex } from "viem";

import { voteSteps, type LaterVote } from "@/lib/l1-voting/later-vote";

import type { PendingStep } from "./pending-step";
import * as steps from "./pending-step";
import {
  executeVote,
  voteTarget,
  voteToast,
  type VoteRunOptions,
} from "./run-vote";
import {
  countedReceipt,
  hasVoted,
  observeVoteHead,
  stopped,
} from "./vote-chain";
import { useVoteWallet } from "./vote-wallet";
import type { ReadyVote, RunRow } from "./VoteSteps";

export { observeVoteHead, voteHistory } from "./vote-chain";

/** Keep pending transactions through remounts, and the visible steps scoped to the current voter. */
export function useVoteRunner(options: VoteRunOptions) {
  const { chainId, l1, authorizing } = options;
  const { l2, voterIsContract: queues, consent } = options;
  const wallet = useVoteWallet(chainId);
  const { connectorUid, isConnected, isWrongNetwork } = wallet;

  // Keep the starting plan so steps mined during this run show their transactions.
  const [plan, setPlan] = useState<ReadyVote | null>(null);
  const [running, setRunning] = useState(false);
  const [voteTx, setVoteTx] = useState<Hex | null>(null);
  const [authorized, setAuthorized] = useState(false);

  const scope = steps.voteScope(options);
  const { proposal, voteKey, runFor, slots, recover, otherClaim } = scope;
  const queuedRows = (entry: PendingStep | null): RunRow[] =>
    entry?.queued && !otherClaim(entry)
      ? [{ kind: entry.kind, status: "queued" }]
      : [];
  const [pending, setPending] = useState(recover);
  const [rows, setRows] = useState<RunRow[]>(() => queuedRows(pending));
  // Shared proofs and claims carry their choice only on the original proposal.
  const storedChoice = (entry: PendingStep | null) =>
    entry && (entry.kind === "vote" || entry.proposal === proposal?.toString())
      ? entry.support
      : null;
  const [support, setSupport] = useState(() => storedChoice(pending) ?? 1);
  // A choice made on this page wins over the one an earlier proof or claim was sent with.
  const [picked, setPicked] = useState(false);
  const [queuedPlan, setQueuedPlan] = useState<ReadyVote | null>(null);
  const queuedChoice = storedChoice(pending) ?? support;
  const queuedStep =
    pending?.queued && !otherClaim(pending)
      ? { kind: pending.kind, from: queuedPlan, support: queuedChoice }
      : null;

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

  /** Reconcile a counted preview without switching chains, waiting or sending. */
  async function reconcileVote(preview: LaterVote) {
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
    const own = await countedReceipt(chainId, isCurrent, l1, prior);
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
    if (voteKey !== panel.voteKey) {
      setSupport(restoredChoice ?? 1);
      setPicked(false);
    } else if (
      restoredChoice !== null &&
      (!picked || restored?.kind === "vote")
    )
      setSupport(restoredChoice);
    setQueuedPlan(null);
    setRows(queuedRows(restored));
    setAuthorized(false);
    setVoteTx(null);
    setPlan(null);
  }

  function assertCurrent() {
    if (!isCurrent()) throw stopped;
  }

  function setRow(kind: RunRow["kind"], status: RunRow["status"], tx?: Hex) {
    assertCurrent();
    setRows((rows) => [
      ...rows.filter((row) => row.kind !== kind),
      { kind, status, tx },
    ]);
  }

  function pauseQueue(
    resend: boolean,
    entry: PendingStep | null,
    from?: ReadyVote
  ): never {
    assertCurrent();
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

  function showPlan(next: ReadyVote | null) {
    setPlan(next);
    setRows(
      next
        ? voteSteps(next).map((kind) => ({ kind, status: "todo" }))
        : queuedRows(recover())
    );
  }

  /** `resend`: send again the step that waits in a contract wallet's queue, and nothing else. */
  async function runVote(refetch: () => void, resend = false) {
    if (!isConnected || !isCurrent() || runningPanel.current === panel) return;
    const target = voteTarget(options, proposal);
    if (!target || (target.queues && isWrongNetwork)) return;
    const choice = queuedStep?.kind === "vote" ? queuedStep.support : support;
    // A second click can arrive before React commits the running state.
    runningPanel.current = panel;
    setRunning(true);
    setVoteTx(null);
    try {
      await executeVote({
        ...target,
        resend,
        choice,
        support,
        pending,
        scope,
        wallet,
        consentIsCurrent: () => currentConsent.current === consent,
        isCurrent,
        assertCurrent,
        settle,
        setPending,
        setRow,
        showPlan,
        pauseQueue: (entry, from) => pauseQueue(resend, entry, from),
        setAuthorized,
        setSupport,
        setVoteTx,
      });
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
    setSupport: (value: number) => {
      setPicked(true);
      setSupport(value);
      // A reload restores the choice from this proposal's stored proof or
      // claim, so the pick goes there too.
      if (!pending || pending.kind === "vote" || storedChoice(pending) === null)
        return;
      for (const slot of slots(pending)) {
        if (steps.readPending(slot)?.hash === pending.hash)
          steps.savePending(slot, { ...pending, support: value });
      }
    },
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
