"use client";

import { ReloadIcon } from "@radix-ui/react-icons";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import type { Hex } from "viem";

import { TxLink } from "@/components/l1-voting/TxLink";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { cn } from "@/lib/utils";

export type TxPhase = "wallet" | "confirming" | "done" | "queued";
export interface TxState {
  phase: TxPhase;
  chainName: string;
  chainId: number;
  hash?: Hex;
}

export type RunTx = (
  id: string,
  opts: { label: string; chainName: string; chainId: number },
  body: (sent: (hash: Hex) => void, queued: () => void) => Promise<void>
) => Promise<void>;

/**
 * Wallet actions with visible progress: "wallet" while the wallet prompt is open, "confirming"
 * once a transaction is sent, "done" with its hash. A signature-only action goes straight from
 * "wallet" to "done". A contract wallet (a Safe) answers with its own queue's hash, not a
 * transaction: the action ends "queued", with no hash, until its signers execute it in their own
 * app. Errors toast, except a rejected prompt. Each action is recorded under the key it ran for
 * (the pair on screen), and `states` holds only the current key's; `busy` counts every key, since
 * a wallet prompt is open whichever pair it belongs to.
 */
export function useTxActions(onSettled: () => void, key: string) {
  const [states, setStates] = useState<Record<string, TxState>>({});
  const busy =
    Object.entries(states).find(
      ([, s]) => s.phase !== "done" && s.phase !== "queued"
    )?.[0] ?? null;

  const run = useCallback<RunTx>(
    async (id, { label, chainName, chainId }, body) => {
      const set = (state: TxState | null) =>
        setStates((all) => {
          const { [id]: _, ...rest } = all;
          return state ? { ...rest, [id]: state } : rest;
        });
      set({ phase: "wallet", chainName, chainId });
      let hash: Hex | undefined;
      let inQueue = false;
      try {
        await body(
          (sent) => {
            hash = sent;
            set({ phase: "confirming", chainName, chainId, hash: sent });
          },
          () => {
            inQueue = true;
          }
        );
        set(
          inQueue
            ? { phase: "queued", chainName, chainId }
            : { phase: "done", chainName, chainId, hash }
        );
      } catch (error) {
        set(null);
        if (!isUserRejectedError(error))
          toast.error(getErrorMessage(error, label), { id: "l1-registration" });
      } finally {
        onSettled();
      }
    },
    [onSettled]
  );

  const scoped = useMemo(() => scopeTx(run, states, key), [run, states, key]);
  return { states: scoped.states, busy, run: scoped.run };
}

/**
 * Narrows actions to one key, such as one Safe transaction hash: `run` records each action under
 * it, and `states` holds only the actions recorded under it.
 */
export function scopeTx(
  run: RunTx,
  states: Record<string, TxState>,
  key: string
): { run: RunTx; states: Record<string, TxState> } {
  const prefix = `${key}:`;
  return {
    run: (id, opts, body) => run(prefix + id, opts, body),
    states: Object.fromEntries(
      Object.entries(states)
        .filter(([id]) => id.startsWith(prefix))
        .map(([id, state]) => [id.slice(prefix.length), state])
    ),
  };
}

/**
 * A button that shows its action's progress, the chain it runs on, and its transaction once sent.
 * Once in a Safe's queue, it says so and sends again on a click (for when the signers rejected it).
 */
export function TxButton({
  state,
  idle,
  note,
  queueHref,
  disabled,
  ...props
}: Omit<ButtonProps, "children"> & {
  state: TxState | undefined;
  idle: ReactNode;
  /** Shown beside the button, e.g. "Arbitrum One transaction". */
  note?: ReactNode;
  /** The Safe's queue in Safe{Wallet}, linked once the action is in it. */
  queueHref?: string | null;
}) {
  const pending = state?.phase === "wallet" || state?.phase === "confirming";
  const queued = state?.phase === "queued";
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          {...props}
          // The label can hold a full address, which has to wrap on a narrow card.
          className={cn(
            "h-auto min-h-10 max-w-full whitespace-normal [overflow-wrap:anywhere]",
            props.className
          )}
          variant={queued ? "outline" : props.variant}
          disabled={disabled || pending}
        >
          {pending && <ReloadIcon className="mr-2 h-4 w-4 animate-spin" />}
          {state?.phase === "wallet"
            ? "Confirm in your wallet…"
            : state?.phase === "confirming"
              ? `Confirming on ${state.chainName}…`
              : queued
                ? "Send to the queue again"
                : idle}
        </Button>
        {note && <span className="text-xs text-muted-foreground">{note}</span>}
      </div>
      {queued && (
        <p className="text-xs text-muted-foreground" data-testid="tx-queued">
          In the Safe&apos;s queue. Its signers check and sign it in{" "}
          {SAFE_WALLET}, then one of them executes it. This step shows as done
          once it runs on {state.chainName}. If they rejected it, send it again.
          {queueHref && (
            <>
              {" "}
              <a
                href={queueHref}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2"
              >
                Open the queue in {SAFE_WALLET}
              </a>
            </>
          )}
        </p>
      )}
      {state?.hash && <TxLink hash={state.hash} chainId={state.chainId} />}
    </div>
  );
}
