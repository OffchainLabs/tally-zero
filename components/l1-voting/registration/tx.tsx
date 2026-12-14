"use client";

import { ReloadIcon } from "@radix-ui/react-icons";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import type { Hex } from "viem";

import { TxLink } from "@/components/l1-voting/TxLink";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";

export type TxPhase = "wallet" | "confirming" | "done";
export interface TxState {
  phase: TxPhase;
  chainName: string;
  chainId: number;
  hash?: Hex;
}

export type RunTx = (
  id: string,
  opts: { label: string; chainName: string; chainId: number },
  body: (sent: (hash: Hex) => void) => Promise<void>
) => Promise<void>;

/**
 * Wallet actions with visible progress: "wallet" while the wallet prompt is open, "confirming"
 * once a transaction is sent, "done" with its hash. A signature-only action goes straight from
 * "wallet" to "done". Errors toast, except a rejected prompt. Each action is recorded under the
 * key it ran for (the pair on screen), and `states` holds only the current key's; `busy` counts
 * every key, since a wallet prompt is open whichever pair it belongs to.
 */
export function useTxActions(onSettled: () => void, key: string) {
  const [states, setStates] = useState<Record<string, TxState>>({});
  const busy =
    Object.entries(states).find(([, s]) => s.phase !== "done")?.[0] ?? null;

  const run = useCallback<RunTx>(
    async (id, { label, chainName, chainId }, body) => {
      const set = (state: TxState | null) =>
        setStates((all) => {
          const { [id]: _, ...rest } = all;
          return state ? { ...rest, [id]: state } : rest;
        });
      set({ phase: "wallet", chainName, chainId });
      let hash: Hex | undefined;
      try {
        await body((sent) => {
          hash = sent;
          set({ phase: "confirming", chainName, chainId, hash: sent });
        });
        set({ phase: "done", chainName, chainId, hash });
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

/** A button that shows its action's progress, the chain it runs on, and its transaction once sent. */
export function TxButton({
  state,
  idle,
  note,
  disabled,
  ...props
}: Omit<ButtonProps, "children"> & {
  state: TxState | undefined;
  idle: ReactNode;
  /** Shown beside the button, e.g. "Arbitrum One transaction". */
  note?: ReactNode;
}) {
  const pending = state?.phase === "wallet" || state?.phase === "confirming";
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-3">
        <Button {...props} disabled={disabled || pending}>
          {pending && <ReloadIcon className="mr-2 h-4 w-4 animate-spin" />}
          {state?.phase === "wallet"
            ? "Confirm in your wallet…"
            : state?.phase === "confirming"
              ? `Confirming on ${state.chainName}…`
              : idle}
        </Button>
        {note && <span className="text-xs text-muted-foreground">{note}</span>}
      </div>
      {state?.hash && <TxLink hash={state.hash} chainId={state.chainId} />}
    </div>
  );
}
