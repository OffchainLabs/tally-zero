"use client";

import { ReloadIcon } from "@radix-ui/react-icons";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  type Hex,
  isAddress,
  isAddressEqual,
  isHash,
  zeroAddress,
} from "viem";

import { type Chain, chainName } from "@/components/l1-voting/ChainLogo";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { cn } from "@/lib/utils";

interface TxState {
  phase: "wallet" | "confirming" | "done" | "queued";
  chainName: string;
  chainId: number;
  hash?: Hex;
  walletHash?: Hex;
  /** A mined claim: the address it names (zero for a removal) and what the claim read before. */
  names?: Address;
  replaced?: Address | null;
  /** A claim read has shown it, so any later read that differs is newer than its receipt. */
  seen?: true;
  /** When its receipt arrived, in ms. */
  at?: number;
}

type Claims = Partial<Record<Chain, TxState>>;
const SIDES = ["arbitrum", "ethereum"] as const;

// A mined claim no read has shown yet is kept for the session, per account and pair, so a reload
// inside a lagging read doesn't offer the same claim again.
// A claim read lags its receipt by a few blocks, never by minutes. A hold ends after this long, so
// a claim that was changed back elsewhere before any read showed it can't hold its step for good.
const HELD_MS = 3 * 60 * 1000;
const heldFor = (tx: TxState) => Date.now() - (tx.at ?? 0);
const heldKey = (account: Address) =>
  `l1-registration:${account}`.toLowerCase();

function loadHeld(account: Address): Record<string, Claims> {
  const all: Record<string, Claims> = {};
  try {
    const saved: unknown = JSON.parse(
      sessionStorage.getItem(heldKey(account)) ?? "{}"
    );
    for (const [pair, claims] of Object.entries(saved as object))
      for (const side of SIDES) {
        const tx = (claims as Claims | null)?.[side];
        if (
          tx?.phase === "done" &&
          typeof tx.chainId === "number" &&
          isHash(tx.hash ?? "") &&
          isAddress(tx.names ?? "") &&
          (tx.replaced === null || isAddress(tx.replaced ?? "")) &&
          typeof tx.at === "number" &&
          heldFor(tx) >= 0 &&
          heldFor(tx) < HELD_MS
        )
          all[pair] = {
            ...all[pair],
            [side]: { ...tx, chainName: chainName(side) },
          };
      }
  } catch {
    // Nothing kept, or an entry this page can't read.
  }
  return all;
}

function saveHeld(account: Address, byPair: Record<string, Claims>) {
  const held: Record<string, Claims> = {};
  for (const [pair, claims] of Object.entries(byPair))
    for (const side of SIDES) {
      const tx = claims[side];
      if (tx?.phase === "done" && tx.names && !tx.seen)
        held[pair] = { ...held[pair], [side]: tx };
    }
  try {
    if (Object.keys(held).length)
      sessionStorage.setItem(heldKey(account), JSON.stringify(held));
    else sessionStorage.removeItem(heldKey(account));
  } catch {
    // Private mode or storage full: a reload just doesn't hold it.
  }
}

/** Wallet prompts block both chains. A queued Safe waits for execution,
 * and only the original pair should ever display its queue or receipt. */
export function useTxActions(
  onSettled: () => void,
  pairKey: string,
  account: Address,
  /** What each side's claim reads now for the pair on screen: undefined until read, null for none. */
  reads: Partial<Record<Chain, Address | null | undefined>>
) {
  const [byPair, setByPair] = useState<Record<string, Claims>>(() =>
    loadHeld(account)
  );
  useEffect(() => saveHeld(account, byPair), [account, byPair]);
  // A hold ends HELD_MS after the receipt, whatever the reads show.
  useEffect(() => {
    const timers = Object.entries(byPair).flatMap(([pair, claims]) =>
      SIDES.flatMap((side) => {
        const tx = claims[side];
        if (tx?.phase !== "done" || !tx.names || tx.seen) return [];
        return setTimeout(
          () =>
            setByPair((all) =>
              all[pair]?.[side] === tx
                ? { ...all, [pair]: { ...all[pair], [side]: undefined } }
                : all
            ),
          Math.max(0, HELD_MS - heldFor(tx))
        );
      })
    );
    return () => timers.forEach(clearTimeout);
  }, [byPair]);
  const busy = Object.values(byPair).some((pair) =>
    Object.values(pair).some(
      (tx) => tx?.phase === "wallet" || tx?.phase === "confirming"
    )
  );
  // A mined claim holds its step until a claim read shows it. After that, or once a read shows
  // neither it nor the claim it replaced, the read is newer than the receipt and the step follows it.
  for (const side of SIDES) {
    const tx = byPair[pairKey]?.[side];
    const read = reads[side];
    if (tx?.phase !== "done" || !tx.names || read === undefined) continue;
    const shows = (a: Address | null | undefined) =>
      isAddressEqual(read ?? zeroAddress, a ?? zeroAddress);
    const next = shows(tx.names)
      ? { ...tx, seen: true as const }
      : tx.seen || !shows(tx.replaced)
        ? undefined
        : tx;
    if (next?.seen !== tx.seen || !next)
      setByPair((all) => ({
        ...all,
        [pairKey]: { ...all[pairKey], [side]: next },
      }));
  }

  async function run(
    side: Chain,
    chainId: number,
    label: string,
    /** The address the claim names. */
    names: Address,
    submit: (sent: (hash: Hex) => void) => Promise<{ walletHash: Hex } | void>
  ) {
    function set(state?: TxState) {
      setByPair((all) => ({
        ...all,
        [pairKey]: { ...all[pairKey], [side]: state },
      }));
    }
    const chain = { chainName: chainName(side), chainId };
    const replaced = reads[side] ?? null;
    set({ ...chain, phase: "wallet" });
    try {
      let hash: Hex | undefined;
      const queued = await submit((sent) => {
        hash = sent;
        set({ ...chain, phase: "confirming", hash });
      });
      if (queued) set({ ...chain, phase: "queued", ...queued });
      else if (hash) {
        const done: TxState = {
          ...chain,
          phase: "done",
          hash,
          names,
          replaced,
          at: Date.now(),
        };
        // The account's claim on that side changed, so what it sent for other pairs no longer holds.
        setByPair((all) =>
          Object.fromEntries(
            Object.entries({
              ...all,
              [pairKey]: { ...all[pairKey], [side]: done },
            }).map(([pair, claims]) => [
              pair,
              pair !== pairKey && claims[side]?.phase === "done"
                ? { ...claims, [side]: undefined }
                : claims,
            ])
          )
        );
      } else set(); // The form unmounted before it could send.
    } catch (error) {
      set();
      if (!isUserRejectedError(error))
        // viem's full message can carry the RPC URL and the request.
        toast.error(
          error instanceof Error
            ? readErrorText(error)
            : getErrorMessage(error, label),
          { id: "l1-registration" }
        );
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
