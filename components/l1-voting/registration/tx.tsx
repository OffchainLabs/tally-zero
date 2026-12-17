"use client";

import { ReloadIcon } from "@radix-ui/react-icons";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import type { Hex } from "viem";

import { type Chain, chainName } from "@/components/l1-voting/ChainLogo";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { cn } from "@/lib/utils";

interface TxState {
  phase: "wallet" | "confirming" | "done" | "queued";
  chainName: string;
  chainId: number;
  hash?: Hex;
  walletHash?: Hex;
}

type Claims = Partial<Record<Chain, TxState>>;

/** Wallet prompts block both chains. A queued Safe waits for execution,
 * and only the original pair should ever display its queue or receipt. */
export function useTxActions(onSettled: () => void, pairKey: string) {
  const [byPair, setByPair] = useState<Record<string, Claims>>({});
  const busy = Object.values(byPair).some((pair) =>
    Object.values(pair).some(
      (tx) => tx?.phase === "wallet" || tx?.phase === "confirming"
    )
  );

  async function run(
    side: Chain,
    chainId: number,
    label: string,
    submit: (sent: (hash: Hex) => void) => Promise<{ walletHash: Hex } | void>
  ) {
    function set(state?: TxState) {
      setByPair((all) => ({
        ...all,
        [pairKey]: { ...all[pairKey], [side]: state },
      }));
    }
    const chain = { chainName: chainName(side), chainId };
    set({ ...chain, phase: "wallet" });
    try {
      let hash: Hex | undefined;
      const queued = await submit((sent) => {
        hash = sent;
        set({ ...chain, phase: "confirming", hash });
      });
      if (queued) set({ ...chain, phase: "queued", ...queued });
      else if (hash) set({ ...chain, phase: "done", hash });
      else set(); // The form unmounted before it could send.
    } catch (error) {
      set();
      if (!isUserRejectedError(error))
        toast.error(getErrorMessage(error, label), { id: "l1-registration" });
    } finally {
      onSettled();
    }
  }
  return { states: byPair[pairKey] ?? {}, busy, run };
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
          disabled={disabled || pending || state?.phase === "done"}
        >
          {pending && <ReloadIcon className="mr-2 h-4 w-4 animate-spin" />}
          {state?.phase === "done"
            ? "Confirmed. Waiting for the updated pairing…"
            : state?.phase === "wallet"
              ? "Confirm in your wallet…"
              : state?.phase === "confirming"
                ? `Confirming on ${state.chainName}…`
                : queued
                  ? queueHref
                    ? "Send to the queue again"
                    : "Send to the wallet again"
                  : idle}
        </Button>
        {note && <span className="text-xs text-muted-foreground">{note}</span>}
      </div>
      {queued && (
        <p className="text-xs text-muted-foreground" data-testid="tx-queued">
          {queueHref ? (
            <>
              In the Safe&apos;s queue. Its signers check and sign it in{" "}
              {SAFE_WALLET}, then one of them executes it. This step shows as
              done once it runs on {state.chainName}. If they rejected it, send
              it again.
            </>
          ) : (
            <>
              Submitted to your contract wallet. Check its status there before
              sending again.
            </>
          )}
          {!queueHref && state.walletHash && (
            <span className="block break-all">
              Wallet reference {state.walletHash}
            </span>
          )}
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
