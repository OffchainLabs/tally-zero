import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  type Hex,
  isAddressEqual,
  type PublicClient,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import { useSendTransaction, useSignTypedData, useWriteContract } from "wagmi";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { shortenAddress } from "@/lib/format-utils";
import {
  claimTypedData,
  type EncodedTx,
  l1ClaimTransaction,
  type LaterVote,
  proofTransaction,
  type VoteStepKind,
  voteSteps,
} from "@/lib/l1-voting/later-vote";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

import { blockerCopy } from "./VoteStatus";
import {
  type ReadyVote,
  type RowStatus,
  type RunRow,
  SUPPORT,
} from "./VoteSteps";

const STEP_ORDER: VoteStepKind[] = ["sign", "proofs", "claim", "vote"];

/** Thrown by the run's wallet calls once the panel that started the run has unmounted. */
class RunCancelledError extends Error {
  constructor() {
    super("The vote panel closed; the run stopped.");
    this.name = "RunCancelledError";
  }
}

/**
 * A contract wallet (a Safe) took the transaction into its own queue: the hash it returns isn't
 * an Ethereum transaction, and the step runs only once its owners execute it.
 */
class QueuedInWalletError extends Error {
  /** False when nothing was sent: the step already waits there, or "Send again" found another due. */
  readonly sent: boolean;
  constructor(sent: boolean) {
    super(
      sent
        ? "Sent to the wallet's queue."
        : "Nothing sent to the wallet's queue."
    );
    this.name = "QueuedInWalletError";
    this.sent = sent;
  }
}

/** The chain says this vote can't go ahead (already voted, closed, ...). */
class VoteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoteBlockedError";
  }
}

/**
 * Transactions sent and not yet mined, keyed by chain, account, target and calldata (a vote by
 * chain, account, governor and proposal, whatever its choice). It lives outside the panel so that
 * a re-read after a slow receipt, or a panel mounted again, waits on the transaction already sent
 * instead of asking the wallet to send it again.
 */
const unmined = new Map<string, { hash: Hex; data: Hex }>();

/** "For", "Against" or "Abstain", from castVote calldata. */
function choiceOf(data: Hex) {
  const { args } = decodeFunctionData({ abi: L1ArbitrumGovernorAbi, data });
  return SUPPORT.find((s) => s.value === Number(args?.[1]))?.label ?? "earlier";
}

/**
 * Reads older than the block of the last mined step, or that fail after it, are retried this
 * often, this far apart.
 */
const STALE_READ_ATTEMPTS = 3;
const STALE_READ_DELAY_MS = 2_000;
/** Each round mines one step; a vote needs at most two before the vote itself. */
const MAX_ROUNDS = 4;

type VoteRunOptions = {
  chainId: number;
  l1: PublicClient | undefined;
  deployment: PinnedDeployment | null | undefined;
  proposalId: string;
  address: Address | undefined;
  forDelegate: Address | null;
  voter: Address | undefined;
  voterIsContract: boolean | undefined;
  authorizing: boolean;
  support: number;
  read: (delegate: Address, voter: Address) => Promise<LaterVote>;
};

/** Keep pending transactions through remounts, and the visible steps scoped to the current voter. */
export function useVoteRunner({
  chainId,
  l1,
  deployment,
  proposalId,
  address,
  forDelegate,
  voter,
  voterIsContract,
  authorizing,
  support,
  read,
}: VoteRunOptions) {
  const { ensure } = useEnsureChain(chainId);
  const { sendTransactionAsync } = useSendTransaction();
  const { signTypedDataAsync } = useSignTypedData();
  const { writeContractAsync } = useWriteContract();

  const [rows, setRows] = useState<RunRow[]>([]);
  // The vote as read when the run started: steps it does show their transaction, not "already".
  const [plan, setPlan] = useState<ReadyVote | null>(null);
  const [running, setRunning] = useState(false);
  const [voteTx, setVoteTx] = useState<Hex | null>(null);

  const [authorized, setAuthorized] = useState(false);

  // The step this panel sent to a contract wallet's queue, and the read it was built from. Keep
  // reading until it runs; meanwhile Continue doesn't send it again, only "Send again" does.
  const [queuedStep, setQueuedStep] = useState<{
    kind: VoteStepKind;
    from: ReadyVote | null;
  } | null>(null);
  const queued = queuedStep !== null;
  // Kept across runs for one chain, account, delegate and voter: the next run's first read can
  // still predate what the last run mined.
  const seen = useRef<{
    scope: string;
    /** The block of the last receipt: a read from an older head may still list that step. */
    minedAt: bigint;
    /**
     * Steps seen mined successfully. A read still stale after its retries can list one as
     * missing; sending it again would only revert, so it counts as done.
     */
    mined: Map<string, { hash: Hex; data: Hex }>;
  } | null>(null);
  // A run outlives a render; once the panel unmounts it must not prompt the wallet again.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A step queued, and the rows shown, for one delegate and voter say nothing about another pair:
  // a new pair starts with none.
  const runFor = forDelegate && voter ? `${forDelegate}:${voter}` : null;
  const [runShownFor, setRunShownFor] = useState(runFor);
  if (runFor && runFor !== runShownFor) {
    setRunShownFor(runFor);
    setQueuedStep(null);
    setRows([]);
    setPlan(null);
  }

  /** `resend`: send again the step that waits in a contract wallet's queue, and nothing else. */
  async function runVote(refetch: () => void, resend = false) {
    if (!address || !voter || !forDelegate || !l1 || !deployment) return;
    if (voterIsContract === undefined) return;
    const delegate = forDelegate;
    // A contract wallet queues each step; the run sends one and then waits for the chain.
    const queues = !!voterIsContract;
    setRunning(true);
    setVoteTx(null);
    // The step being sent now, for a contract wallet's queue.
    let sending: { kind: VoteStepKind; from: ReadyVote | null } | null = null;
    const live = () => {
      if (!mounted.current) throw new RunCancelledError();
    };
    const setRow = (kind: VoteStepKind, status: RowStatus, tx?: Hex) =>
      setRows((current) => {
        const next = current.some((r) => r.kind === kind)
          ? current.map((r) =>
              r.kind === kind ? { ...r, status, tx: tx ?? r.tx } : r
            )
          : [...current, { kind, status, tx }];
        return next.sort(
          (a, b) => STEP_ORDER.indexOf(a.kind) - STEP_ORDER.indexOf(b.kind)
        );
      });
    const scope = [chainId, address, delegate, voter].join(":").toLowerCase();
    if (seen.current?.scope !== scope)
      seen.current = { scope, minedAt: BigInt(0), mined: new Map() };
    const history = seen.current;
    const { mined } = history;
    const fresh = async () => {
      for (let attempt = 1; ; attempt++) {
        live();
        // Every read is made at one block: a node that doesn't have the block of a step just
        // mined yet fails it.
        const next = await read(delegate, voter).catch((error: unknown) => {
          if (history.minedAt === BigInt(0) || attempt >= STALE_READ_ATTEMPTS)
            throw error;
          return null;
        });
        if (
          next &&
          (next.head >= history.minedAt || attempt >= STALE_READ_ATTEMPTS)
        )
          return next;
        await new Promise((r) => setTimeout(r, STALE_READ_DELAY_MS));
      }
    };
    // Send once per chain, account, target and calldata (or the given key), and wait for the
    // receipt. After a wait that timed out the transaction may still be pending, so the hash is
    // kept and waited on again. Returns the hash, and the calldata of the transaction waited on.
    const sendOnce = async (
      tx: EncodedTx,
      send: () => Promise<Hex>,
      onSent: (hash: Hex) => void,
      key = [chainId, address, tx.to, tx.data].join(":").toLowerCase()
    ) => {
      const done = mined.get(key);
      if (done) return done;
      if (queues) {
        // Continue never sends a step that waits in the queue; "Send again" sends only that one.
        const waiting = !!queuedStep && queuedStep.kind === sending?.kind;
        if (waiting !== resend) throw new QueuedInWalletError(false);
        // A Safe answers with its own safeTxHash: nothing to wait on here.
        live();
        await send();
        throw new QueuedInWalletError(true);
      }
      const pending = unmined.get(key);
      const data = pending?.data ?? tx.data;
      let hash = pending?.hash;
      if (!hash) {
        live();
        hash = await send();
        unmined.set(key, { hash, data });
      }
      onSent(hash);
      live();
      try {
        const receipt = await waitForSentTx(l1, hash, (block) => {
          unmined.delete(key);
          if (block > history.minedAt) history.minedAt = block;
          live();
        });
        if (receipt.status !== "success")
          throw new Error("The transaction failed on Ethereum.");
        const minedTx = { hash: receipt.transactionHash, data };
        mined.set(key, minedTx);
        return minedTx;
      } catch (error) {
        if (!(error instanceof WaitForTransactionReceiptTimeoutError))
          unmined.delete(key);
        throw error;
      }
    };
    // The choice of the vote sent or waited on, once the run gets to the vote.
    let voteChoice: string | null = null;
    // The delegate's signed claim, for the assertion it was signed over.
    const signed: { current: { assertionHash: Hex; value: Hex } | null } = {
      current: null,
    };
    const proofsFor = (v: LaterVote) =>
      v.status === "ready"
        ? proofTransaction(
            deployment,
            v,
            delegate,
            voter,
            signed.current?.assertionHash === v.assertionHash
              ? signed.current.value
              : undefined
          )
        : null;
    // One permissionless or voter step. If it fails but a re-read shows it is no longer needed
    // (another account proved the same values first), the run goes on.
    const step = async (
      kind: VoteStepKind,
      tx: EncodedTx,
      stillNeeded: (v: LaterVote) => boolean
    ) => {
      setRow(kind, "wallet");
      try {
        const { hash } = await sendOnce(
          tx,
          () =>
            sendTransactionAsync({
              account: address,
              to: tx.to,
              data: tx.data,
              chainId,
            }),
          (h) => setRow(kind, "confirming", h)
        );
        setRow(kind, "done", hash);
      } catch (error) {
        if (
          isUserRejectedError(error) ||
          error instanceof RunCancelledError ||
          error instanceof QueuedInWalletError
        )
          throw error;
        const again = await fresh();
        // A smaller proofs bundle means another account proved part of it first: the next round
        // sends the rest. After a timed-out wait the bundle may still be pending, so not then.
        const rest = kind === "proofs" ? proofsFor(again) : null;
        if (
          rest &&
          (rest.to !== tx.to || rest.data !== tx.data) &&
          !(error instanceof WaitForTransactionReceiptTimeoutError)
        ) {
          setRow(kind, "todo");
          return;
        }
        if (stillNeeded(again)) throw error;
        setRow(kind, "done");
      }
    };

    try {
      await ensure();
      let v = await fresh();
      if (v.status === "ready") {
        setPlan(v);
        setRows(voteSteps(v).map((kind) => ({ kind, status: "todo" })));
      }
      for (let round = 0; ; round++) {
        if (v.status === "blocked")
          throw new VoteBlockedError(
            blockerCopy(v.blocker, {
              chainId,
              head: v.head,
              delegate,
              voter,
              connected: address,
            }).body
          );
        if (round >= MAX_ROUNDS)
          throw new Error(
            "Ethereum still lists a step as missing after it was mined. Try again in a minute."
          );
        if (v.signer && signed.current?.assertionHash !== v.assertionHash) {
          // Only the delegate's own key can sign (claimL1AddressBySig recovers it), and only
          // with ECDSA: a contract wallet's signature would revert.
          if (!isAddressEqual(v.signer, address) || queues)
            throw new VoteBlockedError(
              `${shortenAddress(delegate)} has to sign for ${shortenAddress(voter)} on this proposal. Send ${shortenAddress(delegate)} the signing link from this panel.`
            );
          setRow("sign", "wallet");
          live();
          // Built here from the pinned mirror, the locked assertion and the voting address.
          const value = await signTypedDataAsync({
            ...claimTypedData(
              deployment.l1ChainId,
              deployment.stateMirror,
              v.assertionHash,
              voter
            ),
            account: address,
          });
          signed.current = { assertionHash: v.assertionHash, value };
          setRow("sign", "done");
          live();
        }
        const proofs = proofsFor(v);
        if (proofs) {
          sending = { kind: "proofs", from: v };
          await step("proofs", proofs, (again) => proofsFor(again) !== null);
          v = await fresh();
          continue;
        }
        if (authorizing) break;
        if (v.l1Claim) {
          sending = { kind: "claim", from: v };
          await step(
            "claim",
            l1ClaimTransaction(deployment, delegate),
            (again) => again.status === "ready" && again.l1Claim !== null
          );
          v = await fresh();
          continue;
        }
        break;
      }

      if (authorizing) {
        setAuthorized(true);
        toast.success(
          `${shortenAddress(voter)} can now vote with these votes on this proposal`
        );
        return;
      }

      // The pinned governor, this page's proposal, the voter's choice.
      const args = [BigInt(proposalId), support] as const;
      const castVote = {
        to: deployment.governor,
        data: encodeFunctionData({
          abi: L1ArbitrumGovernorAbi,
          functionName: "castVote",
          args,
        }),
      };
      // One vote per proposal: after a wait that timed out, a click with another choice waits on
      // the vote already sent instead of sending a second one.
      const voteKey = [chainId, address, deployment.governor, proposalId]
        .join(":")
        .toLowerCase();
      const pendingVote = unmined.get(voteKey);
      voteChoice = choiceOf(pendingVote?.data ?? castVote.data);
      if (pendingVote && pendingVote.data !== castVote.data)
        toast.info(
          `Your ${voteChoice} vote is still pending on Ethereum. Waiting for it instead of sending another.`,
          { id: "l1-vote" }
        );
      sending = { kind: "vote", from: v.status === "ready" ? v : null };
      setRow("vote", "wallet");
      const sent = await sendOnce(
        castVote,
        () =>
          writeContractAsync({
            account: address,
            address: deployment.governor,
            abi: L1ArbitrumGovernorAbi,
            functionName: "castVote",
            args,
            chainId,
          }),
        (h) => setRow("vote", "confirming", h),
        voteKey
      );
      setRow("vote", "done", sent.hash);
      if (sent.data !== castVote.data) {
        // The panel's done message would name the choice shown now, not the one recorded.
        toast.success(
          `Your ${choiceOf(sent.data)} vote is recorded on Ethereum`,
          { id: "l1-vote" }
        );
        return;
      }
      setVoteTx(sent.hash);
      toast.success("Vote recorded on Ethereum");
    } catch (error) {
      if (error instanceof RunCancelledError) return;
      if (error instanceof QueuedInWalletError) {
        // The step shows as queued until the chain says it ran; the next click goes on from there.
        // Without the run's plan the rows follow the polled reads, so a step that ran shows done.
        const waitingKind = error.sent ? sending?.kind : queuedStep?.kind;
        setPlan(null);
        setRows((current) =>
          current.map((r) =>
            r.status === "wallet"
              ? { ...r, status: r.kind === waitingKind ? "queued" : "todo" }
              : r
          )
        );
        if (error.sent) setQueuedStep(sending);
        else
          toast.info(
            resend
              ? "The queued step already ran. Continue with the next step."
              : "The queued step hasn't run yet. Once its owners execute it, continue with the next step.",
            { id: "l1-vote" }
          );
        return;
      }
      // What is left is re-read from the chain; the next run starts from that.
      setRows([]);
      setPlan(null);
      if (error instanceof VoteBlockedError)
        toast.error(error.message, { id: "l1-vote" });
      else if (
        error instanceof WaitForTransactionReceiptTimeoutError &&
        voteChoice
      )
        toast.error(
          `Your ${voteChoice} vote is still pending on Ethereum. Voting again waits for it instead of sending another.`,
          { id: "l1-vote" }
        );
      else if (!isUserRejectedError(error))
        toast.error(getErrorMessage(error, "vote"), { id: "l1-vote" });
    } finally {
      setRunning(false);
      void refetch();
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
    queued,
    runVote,
    cancelAuthorization,
  };
}
