import { Info } from "lucide-react";
import { type Hex, isAddressEqual } from "viem";

import { TxLink } from "@/components/l1-voting/TxLink";
import { Button } from "@/components/ui/Button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/Popover";
import { env } from "@/env";
import { useAddressFormat } from "@/lib/address-format";
import {
  type LaterVote,
  proofPlan,
  type VoteStepKind,
  voteSteps,
} from "@/lib/l1-voting/later-vote";

import {
  addressText,
  type CopyCtx,
  named,
  short,
  StepMarker,
} from "./VoteStatus";

export const SUPPORT = [
  { value: 1, label: "For" },
  { value: 0, label: "Against" },
  { value: 2, label: "Abstain" },
] as const;

export type ReadyVote = Extract<LaterVote, { status: "ready" }>;
export type RowStatus = "todo" | "wallet" | "confirming" | "done" | "queued";
export type RunRow = { kind: VoteStepKind; status: RowStatus; tx?: Hex };

/**
 * The spec's actions for a voter after the first (L1 voting user flow, steps 4 to 6, then the
 * vote), always all shown: each is either still to do or already on chain for this proposal.
 * The wallet prompts behind them are the run's rows (sign, proofs, claim, vote).
 */
type ActionKind = "votes" | "address" | "claim" | "vote";
type ActionStatus = RowStatus | "before";

function actionRows(
  plan: ReadyVote | null,
  rows: RunRow[],
  kinds: readonly ActionKind[]
): { kind: ActionKind; status: ActionStatus; tx?: Hex }[] {
  const run = (k: VoteStepKind) => rows.find((r) => r.kind === k);
  return kinds.map((kind) => {
    if (kind === "votes" && plan?.votesProven)
      return { kind, status: "before" };
    if (kind === "address" && plan?.addressProven)
      return { kind, status: "before" };
    if (kind === "claim" && plan && !plan.l1Claim)
      return { kind, status: "before" };
    const row =
      kind === "votes"
        ? run("proofs")
        : kind === "address"
          ? run("sign")?.status === "wallet"
            ? run("sign")
            : run("proofs")
          : run(kind);
    return { kind, status: row?.status ?? "todo", tx: row?.tx };
  });
}

function actionCopy(
  kind: ActionKind,
  plan: ReadyVote | null,
  ctx: CopyCtx
): { text: string; cost: string; before: string } {
  const delegate = isAddressEqual(ctx.delegate, ctx.connected)
    ? "this address"
    : addressText(ctx.delegate, ctx.format);
  const voter = named(ctx.voter, ctx);
  const together = plan && !plan.votesProven && proofPlan(plan).length > 1;
  // Signing as itself while its Arbitrum One claim names another wallet: that wallet's proof can
  // take the snapshot first.
  const race =
    !!plan?.signer &&
    isAddressEqual(ctx.delegate, ctx.voter) &&
    isAddressEqual(ctx.delegate, ctx.connected) &&
    !!ctx.namesNow &&
    !isAddressEqual(ctx.namesNow, ctx.voter)
      ? `. This address names ${addressText(ctx.namesNow, ctx.format)} on Arbitrum One. The signature authorizes this address only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts.`
      : "";
  switch (kind) {
    case "votes":
      return {
        text: `Prove the voting power delegated to ${delegate} at the snapshot`,
        cost: together
          ? "1 transaction, together with step 2"
          : "1 transaction",
        before: "Already proven for this proposal",
      };
    case "address":
      return {
        text: isAddressEqual(ctx.delegate, ctx.voter)
          ? "Prove that this address votes with its own voting power"
          : `Prove that ${voter} can vote with ${delegate}'s voting power`,
        cost: plan?.signer
          ? (together
              ? "Sign a free message, then sent with step 1"
              : "Sign a free message, then 1 transaction") + race
          : together
            ? "From its Arbitrum One pairing, sent with step 1"
            : "From its Arbitrum One pairing, 1 transaction",
        before: "Already proven for this proposal",
      };
    case "claim": {
      const replaces = plan?.l1Claim?.replaces;
      return {
        text: replaces
          ? `Re-pair this address on Ethereum from ${addressText(replaces, ctx.format)} to ${addressText(ctx.delegate, ctx.format)}`
          : isAddressEqual(ctx.delegate, ctx.voter)
            ? "Pair this address with the same address on Arbitrum One"
            : `Pair this address on Ethereum with the Arbitrum One address ${addressText(ctx.delegate, ctx.format)}`,
        cost: "1 transaction, one time",
        before: "Already paired on Ethereum",
      };
    }
    case "vote":
      return { text: "Cast your vote", cost: "1 transaction", before: "" };
  }
}

const MULTICALL_NOTE =
  "These calls are sent as one Multicall3.aggregate3 transaction. If any call fails, none of them apply.";
/** The shared root proof is the one call sent with allowFailure (see proofTransaction). */
const MULTICALL_ROOT_NOTE =
  "These calls are sent as one Multicall3.aggregate3 transaction. If a call fails, none of them apply. The one exception is proveDelegateMappingStorageRoot: if someone else has already sent it for this snapshot, the other calls still apply.";
const BEFORE_NOTE =
  "Already on chain for this proposal's snapshot, sent by you or anyone else. Sending it again would revert (AlreadyProven).";

function actionCalls(
  kind: ActionKind,
  plan: ReadyVote | null
): { calls: string[]; note?: string } {
  switch (kind) {
    case "votes":
    case "address": {
      if (kind === "votes" && plan?.votesProven)
        return { calls: ["L2StateMirror.proveVotes"], note: BEFORE_NOTE };
      if (kind === "address" && plan?.addressProven)
        return {
          calls: [
            "L2StateMirror.claimL1AddressBySig or L2StateMirror.proveL1Address",
          ],
          note: BEFORE_NOTE,
        };
      const proofs = plan ? proofPlan(plan) : [];
      const calls = proofs
        .filter((c) =>
          kind === "votes"
            ? c.functionName === "proveVotes"
            : c.functionName !== "proveVotes"
        )
        .map((c) => `L2StateMirror.${c.functionName}`);
      if (kind === "address" && plan?.signer)
        calls.unshift("ClaimL1Address (EIP-712 signature, no transaction)");
      const note =
        proofs.length < 2
          ? undefined
          : proofs.some(
                (c) => c.functionName === "proveDelegateMappingStorageRoot"
              )
            ? MULTICALL_ROOT_NOTE
            : MULTICALL_NOTE;
      return { calls, note };
    }
    case "claim":
      return {
        calls: ["DelegateMapping.claim"],
        note:
          plan && !plan.l1Claim
            ? "Already done: this address names the delegate on Ethereum."
            : "On Ethereum, once per address.",
      };
    case "vote":
      return { calls: ["L1ArbitrumGovernor.castVote"] };
  }
}

function ActionCalls({
  n,
  kind,
  plan,
}: {
  n: number;
  kind: ActionKind;
  plan: ReadyVote | null;
}) {
  const { calls, note } = actionCalls(kind, plan);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Contract calls for step ${n}`}
          data-testid={`l1-vote-step-calls-${kind}`}
          className="mt-0.5 rounded-full text-muted-foreground hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          <Info className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={`Contract calls for step ${n}`}
        className="w-auto max-w-sm space-y-2 bg-popover/90 text-xs backdrop-blur-xl"
        data-testid={`l1-vote-step-calls-${kind}-content`}
      >
        <ul className="space-y-1 font-mono">
          {calls.map((call) => (
            <li key={call}>{call}</li>
          ))}
        </ul>
        {note && <p className="text-muted-foreground">{note}</p>}
      </PopoverContent>
    </Popover>
  );
}

const VOTER_ACTIONS: readonly ActionKind[] = [
  "votes",
  "address",
  "claim",
  "vote",
];
/** A delegate letting another address vote does the proofs only; pairing and voting are the voter's. */
const AUTHORIZE_ACTIONS: readonly ActionKind[] = ["votes", "address"];

export function Ready({
  vote,
  plan,
  rows,
  running,
  authorize,
  authorizeChecked,
  codePending,
  inputInvalid,
  queued,
  queuedPlan,
  onResend,
  onForget,
  support,
  queuedVote,
  waitingForTx,
  supportLabel,
  onSupport,
  onVote,
  ctx,
}: {
  vote: ReadyVote | null;
  /** The vote as read when the run started, so steps it does aren't shown as done before. */
  plan: ReadyVote | null;
  rows: RunRow[];
  running: boolean;
  /** Proving for another Ethereum address instead of voting. */
  authorize: boolean;
  /** The delegate ticked that it knows the address it proves for: proving waits for it. */
  authorizeChecked: boolean;
  /** Whether this address is a contract on Ethereum isn't known yet; a Safe runs differently. */
  codePending: boolean;
  /** The Change box holds something that isn't an address. */
  inputInvalid: boolean;
  /** A step went to a contract wallet's queue (a Safe) and hasn't run yet. */
  queued: boolean;
  /** The read the queued step was built from, while it waits: its calls are what was queued. */
  queuedPlan: ReadyVote | null;
  /** Sends the queued step again, for when its owners rejected it. */
  onResend?: () => void;
  /** Drops the queued step, for when its owners rejected it or won't execute it. */
  onForget?: () => void;
  support: number;
  queuedVote: boolean;
  waitingForTx: boolean;
  supportLabel: string;
  onSupport: (value: number) => void;
  onVote: () => void;
  ctx: CopyCtx;
}) {
  const format = useAddressFormat();
  const shownPlan = plan ?? vote;
  const actions = actionRows(
    shownPlan,
    rows,
    authorize ? AUTHORIZE_ACTIONS : VOTER_ACTIONS
  );
  const prompts = shownPlan
    ? voteSteps(shownPlan).filter(
        (k) => !authorize || k === "sign" || k === "proofs"
      )
    : [];
  const showCalls =
    env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO === "true";
  const signatures = prompts.filter((k) => k === "sign").length;
  const transactions = prompts.length - signatures;

  return (
    <div className="space-y-4">
      {!authorize && (
        <div className="flex gap-2" role="radiogroup" aria-label="Support">
          {SUPPORT.map((s) => (
            <Button
              key={s.value}
              type="button"
              role="radio"
              aria-checked={support === s.value}
              data-testid={`l1-vote-support-${s.label.toLowerCase()}`}
              variant={support === s.value ? "default" : "outline"}
              onClick={() => onSupport(s.value)}
              disabled={running || queuedVote}
            >
              {s.label}
            </Button>
          ))}
        </div>
      )}

      <div className="space-y-3 rounded-md border bg-muted/30 p-3 [overflow-wrap:anywhere]">
        <p className="text-sm text-muted-foreground">
          {authorize
            ? `What ${addressText(ctx.voter, format)} needs from you for this proposal:`
            : "What a vote here takes for this proposal:"}
        </p>
        <ol className="text-sm" data-testid="l1-vote-steps">
          {actions.map((row, i) => {
            const copy = actionCopy(row.kind, shownPlan, { ...ctx, format });
            const active =
              row.status === "wallet" || row.status === "confirming";
            const done = row.status === "done" || row.status === "before";
            return (
              <li
                key={row.kind}
                data-kind={row.kind}
                data-status={row.status}
                className="relative flex items-start gap-3 pb-4 last:pb-0"
              >
                {i < actions.length - 1 && (
                  <span
                    aria-hidden
                    className="absolute left-3 top-7 bottom-1 w-px -translate-x-1/2 bg-border"
                  />
                )}
                <StepMarker
                  n={i + 1}
                  state={done ? "done" : active ? "active" : "todo"}
                />
                <span className="flex-1 space-y-0.5 pt-0.5">
                  <span
                    className={done ? "block text-muted-foreground" : "block"}
                  >
                    {copy.text}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {row.status === "before"
                      ? copy.before
                      : row.status === "wallet"
                        ? "Confirm in your wallet…"
                        : row.status === "confirming"
                          ? "Confirming on Ethereum…"
                          : row.status === "queued"
                            ? "Sent to your wallet's queue (for a Safe, its owners sign and execute it)"
                            : copy.cost}
                  </span>
                  {row.tx && row.status !== "queued" && (
                    <TxLink hash={row.tx} chainId={ctx.chainId} />
                  )}
                </span>
                {showCalls && (
                  <ActionCalls
                    n={i + 1}
                    kind={row.kind}
                    plan={queuedPlan ?? shownPlan}
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>

      {queued && (
        <p
          data-testid="l1-vote-queued"
          className="text-sm text-muted-foreground"
        >
          This address is a contract on Ethereum, so each step waits in its
          queue. Once it runs, this panel updates; then continue with the next
          step.
        </p>
      )}

      {onResend && !running && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>
            If its owners rejected the queued transaction, send this step to the
            queue again.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="l1-vote-send-again"
            onClick={onResend}
          >
            Send again
          </Button>
        </div>
      )}

      {onForget && !running && (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">
            Rejected, or won&apos;t be executed?
          </summary>
          <div className="space-y-2 pt-2">
            <p>
              Check your wallet&apos;s queue first. While the transaction is
              there, its owners can still execute it.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="l1-vote-forget-queued"
              onClick={onForget}
            >
              Its owners rejected it or won&apos;t execute it
            </Button>
          </div>
        </details>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="l1-vote-submit"
          onClick={onVote}
          disabled={
            running ||
            codePending ||
            inputInvalid ||
            (authorize && !authorizeChecked) ||
            !vote ||
            prompts.length === 0
          }
        >
          {running
            ? authorize
              ? "Submitting…"
              : "Voting…"
            : waitingForTx
              ? "Check transaction"
              : authorize
                ? `Sign and submit for ${short(ctx.voter)}`
                : queued
                  ? "Continue"
                  : `Vote ${supportLabel}`}
        </Button>
        {!running && (
          <span
            data-testid="l1-vote-count"
            className="text-xs text-muted-foreground"
          >
            {signatures ? "1 signature and " : ""}
            {transactions} transaction{transactions === 1 ? "" : "s"}
          </span>
        )}
      </div>

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Why several steps?</summary>
        <p className="pt-2">
          Votes on Ethereum count Arbitrum One voting power as of the
          proposal&apos;s snapshot. Your delegate&apos;s power, and which
          Ethereum address votes for it, are proven to a contract the governor
          reads: the power with a Merkle proof of Arbitrum state, the address
          with another such proof or the delegate&apos;s signature. Each is
          stored once per delegate per snapshot: if you, or anyone else, already
          sent it for this proposal, its step shows as already proven. Pairing
          this address with its delegate on Ethereum is needed once per address.
        </p>
      </details>
    </div>
  );
}
