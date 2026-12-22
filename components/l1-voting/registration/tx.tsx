"use client";

import { ReloadIcon } from "@radix-ui/react-icons";
import {
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import {
  type Address,
  type Hex,
  isAddressEqual,
  isHash,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";

import { type Chain, chainName } from "@/components/l1-voting/ChainLogo";
import { TxLink } from "@/components/l1-voting/TxLink";
import {
  claimKey,
  promptOnce,
  readPending,
  savePending,
  watchVote,
} from "@/components/l1-voting/vote/pending-step";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import { cn } from "@/lib/utils";
import {
  CLAIM_HOLD_MS,
  claimReceipt,
  saveClaimReceipt,
} from "../vote/claim-receipt";
import {
  type ClaimClient,
  readClaim,
  rememberNonce,
  replacedClaim,
} from "./claim-recovery";

interface TxState {
  phase: "wallet" | "confirming" | "done" | "queued" | "check" | "held";
  dismiss?: () => void;
  checkReplacement?: (nonce: number, hash: Hex) => Promise<void>;
  mapping?: Address;
  chainName: string;
  chainId: number;
  hash?: Hex;
  walletHash?: Hex;
  /** The requested address (zero for a removal), and the prior claim for a mined transaction. */
  names?: Address;
  replaced?: Address | null;
  /** A claim read has shown it, so any later read that differs is newer than its receipt. */
  seen?: true;
  /** When its receipt arrived, in ms. */
  at?: number;
}

type Claims = Partial<Record<Chain, TxState>>;
const SIDES = ["arbitrum", "ethereum"] as const;

type ClaimChain = {
  chainId: number;
  mapping: Address;
  client?: ClaimClient;
  /** The connected account's own claim, even while previewing a different pair. */
  read: Address | null | undefined;
};

function pairFor(side: Chain, account: Address, names: Address) {
  return side === "arbitrum" ? `${account}-${names}` : `${names}-${account}`;
}

// Voting and registration can submit the same claim. Subscribe to the slot even
// if another page is still waiting for its wallet prompt to return a hash.
function usePendingClaim(
  slot: string | null,
  account: Address,
  { read, mapping, client }: ClaimChain,
  active: boolean
) {
  const hash = useSyncExternalStore(
    (sync) => (slot ? watchVote(slot, sync) : () => {}),
    () => (slot ? readPending(slot)?.hash : null),
    () => null
  );
  const entry = slot && hash ? readPending(slot) : null;
  const pending = entry?.kind === "claim" ? entry : null;
  const delegate = pending?.delegate;
  const queued = pending?.queued;
  // Voting can supply a hash without a nonce. Try to capture it while the
  // original is still visible, including after a reload.
  const needsNonce = pending && !pending.queued && pending.nonce === undefined;
  useEffect(() => {
    if (needsNonce && !active && client && slot && hash)
      void rememberNonce(client, slot, account, mapping, hash);
  }, [needsNonce, active, client, slot, account, mapping, hash]);
  useEffect(() => {
    if (
      !slot ||
      !hash ||
      !client ||
      !delegate ||
      active ||
      read === undefined ||
      !isAddressEqual(read ?? zeroAddress, delegate)
    )
      return;
    // The query cache can predate this send. A Safe reference is not a chain
    // hash, so confirm it with a new mapping read instead of a receipt.
    let current = true;
    const verify = async () => {
      if (queued) {
        if (
          !isAddressEqual(await readClaim(client, mapping, account), delegate)
        )
          return;
      } else {
        const receipt = await waitForSentTx(client, hash);
        if (receipt.status !== "success") return;
      }
      if (current && readPending(slot)?.hash === hash) savePending(slot, null);
    };
    void verify().catch(() => {}); // Keep unresolved claims available for a manual check.
    return () => {
      current = false;
    };
  }, [slot, hash, account, client, mapping, read, delegate, queued, active]);
  return pending;
}

/** Each wallet has one claim per mapping. Changing the target must neither
 * bypass an outstanding write nor prevent us observing its execution. */
export function useTxActions(
  onSettled: () => void,
  pairKey: string,
  account: Address,
  chains: Record<Chain, ClaimChain>,
  isolated = false
) {
  const [claims, setClaims] = useState<Record<string, TxState | undefined>>({});
  const slotFor = (side: Chain) =>
    isolated
      ? null
      : claimKey(chains[side].chainId, chains[side].mapping, account);
  const active = (side: Chain) => {
    const slot = slotFor(side);
    const phase = slot ? claims[slot]?.phase : undefined;
    return phase === "wallet" || phase === "confirming";
  };
  const pending = {
    arbitrum: usePendingClaim(
      slotFor("arbitrum"),
      account,
      chains.arbitrum,
      active("arbitrum")
    ),
    ethereum: usePendingClaim(
      slotFor("ethereum"),
      account,
      chains.ethereum,
      active("ethereum")
    ),
  };
  // Late callbacks close over the originating slot, including across wallet switches.
  const set = (side: Chain, tx?: TxState) => {
    const slot = slotFor(side);
    if (slot) setClaims((all) => ({ ...all, [slot]: tx }));
  };
  useEffect(() => {
    for (const side of SIDES) {
      const slot = slotFor(side);
      if (!slot) continue;
      const receipt = claimReceipt(slot);
      const read = chains[side].read;
      if (
        receipt &&
        read !== undefined &&
        (isAddressEqual(read ?? zeroAddress, receipt.names) ||
          !isAddressEqual(read ?? zeroAddress, receipt.replaced ?? zeroAddress))
      )
        saveClaimReceipt(slot, null);
    }
  });
  useEffect(() => {
    const timers = Object.entries(claims).flatMap(([slot, tx]) => {
      if (tx?.phase !== "done" || tx.seen) return [];
      return setTimeout(
        () =>
          setClaims((all) =>
            all[slot] === tx ? { ...all, [slot]: undefined } : all
          ),
        Math.max(0, CLAIM_HOLD_MS - (Date.now() - tx.at!))
      );
    });
    return () => timers.forEach(clearTimeout);
  }, [claims]);

  const states: Claims = {};
  let busy = false;
  for (const side of SIDES) {
    const { chainId, mapping, read } = chains[side];
    const slot = slotFor(side);
    const tx = slot ? claims[slot] : undefined;
    // The originating form or voting panel can unmount before the receipt.
    // Load its hold on mount and when the shared pending hash disappears.
    const held = !tx && slot && !pending[side] ? claimReceipt(slot) : null;
    if (
      held &&
      (read === undefined ||
        isAddressEqual(read ?? zeroAddress, held.replaced ?? zeroAddress) ||
        isAddressEqual(read ?? zeroAddress, held.names))
    )
      set(side, {
        ...held,
        phase: "done",
        chainId,
        mapping,
        chainName: chainName(side),
      });
    const forPair = (names: Address) =>
      pairFor(side, account, names).toLowerCase() === pairKey.toLowerCase();
    if (tx?.phase === "wallet" || tx?.phase === "confirming") {
      busy = true;
      states[side] = tx;
    } else if (tx?.phase === "done" && tx.names) {
      // A read showing neither the target nor its previous value is newer than the receipt.
      if (read !== undefined) {
        if (isAddressEqual(read ?? zeroAddress, tx.names)) {
          if (!tx.seen) set(side, { ...tx, seen: true });
        } else if (
          tx.seen ||
          !isAddressEqual(read ?? zeroAddress, tx.replaced ?? zeroAddress)
        ) {
          set(side);
        }
      }
      if (forPair(tx.names)) states[side] = tx;
      else if (!tx.seen) states[side] = { ...tx, phase: "held" };
    }
    const prior = pending[side];
    if (!prior || !slot || busy) continue;
    const chain = {
      chainId,
      mapping,
      chainName: chainName(side),
      names: prior.delegate,
    };
    // A queue received from voting, or for a different target, needs an
    // explicit rejection acknowledgement before the form can send again.
    states[side] = prior.queued
      ? {
          ...chain,
          phase: "queued",
          walletHash: prior.hash,
          dismiss:
            prior.proposal !== undefined || !forPair(prior.delegate)
              ? () => {
                  if (readPending(slot)?.hash === prior.hash)
                    savePending(slot, null);
                }
              : undefined,
        }
      : {
          ...chain,
          phase: "check",
          hash: prior.hash,
          checkReplacement:
            prior.nonce === undefined && chains[side].client
              ? (nonce, hash) =>
                  run(side, "check replacement", prior.delegate, {
                    nonce,
                    hash,
                  })
              : undefined,
        };
  }

  async function run(
    side: Chain,
    label: string,
    names: Address,
    action:
      | (() => Promise<{ hash: Hex; queued: boolean } | void>)
      | { nonce: number; hash: Hex }
  ) {
    const slot = slotFor(side);
    const state = states[side];
    if (!slot) {
      toast.error("The prototype sends nothing", { id: "l1-registration" });
      return;
    }
    if (
      claimReceipt(slot) ||
      busy ||
      state?.dismiss ||
      state?.phase === "done" ||
      state?.phase === "held"
    )
      return;
    const { chainId, mapping, client, read } = chains[side];
    const chain = { chainName: chainName(side), chainId, mapping };
    const prior = pending[side];
    const saved = readPending(slot);
    if (saved?.hash !== prior?.hash || !client) return;
    try {
      let hash: Hex;
      // A different page may recover the receipt while reads still show this address.
      let replaced = read ?? null;
      if (prior && !prior.queued) {
        hash = prior.hash;
        names = prior.delegate;
        if (prior.replaced !== undefined) replaced = prior.replaced;
        const manual = typeof action === "function" ? null : action;
        const nonce =
          saved?.kind === "claim" ? (saved.nonce ?? manual?.nonce) : undefined;
        if (nonce !== undefined) {
          set(side, { ...chain, phase: "confirming", hash });
          const wasReplaced = await replacedClaim(
            client,
            account,
            mapping,
            hash,
            nonce,
            manual?.hash
          );
          if (readPending(slot)?.hash !== hash) return set(side);
          if (wasReplaced) {
            savePending(slot, null);
            toast.success("Replacement confirmed. Review the updated pairing.");
            return set(side);
          }
          if (manual)
            throw new Error(
              "Could not confirm a mined replacement for this wallet and nonce."
            );
        }
      } else {
        if (typeof action !== "function") return;
        set(side, { ...chain, phase: "wallet" });
        const sent = await promptOnce(slot, async () => {
          const result = await action();
          if (result) {
            savePending(slot, {
              ...result,
              kind: "claim",
              delegate: names,
              replaced,
              support: 1,
            });
            if (!result.queued)
              void rememberNonce(client, slot, account, mapping, result.hash);
          }
          return result;
        });
        if (!sent || sent.queued) return set(side);
        hash = sent.hash;
      }
      set(side, { ...chain, phase: "confirming", hash });
      // A failed RPC leaves the hash available for a read-only retry after navigation.
      let mined = false;
      const wait = () =>
        waitForSentTx(client, hash, () => {
          mined = true;
        });
      try {
        const receipt = await wait().catch((error: unknown) => {
          if (error instanceof WaitForTransactionReceiptTimeoutError)
            return wait();
          throw error;
        });
        if (receipt.status !== "success")
          throw new Error("Transaction failed on chain");
        const confirmed = {
          hash: receipt.transactionHash,
          block: receipt.blockNumber,
          names,
          replaced,
          at: Date.now(),
        };
        if (readPending(slot)?.hash !== hash) return set(side);
        saveClaimReceipt(slot, confirmed);
        set(side, { ...chain, ...confirmed, phase: "done" });
      } finally {
        if (mined && readPending(slot)?.hash === hash) savePending(slot, null);
      }
      toast.success(
        side === "ethereum"
          ? "Named on Ethereum"
          : names === zeroAddress
            ? "Removed on Arbitrum One"
            : "Named on Arbitrum One"
      );
    } catch (error) {
      set(side);
      if (!isUserRejectedError(error))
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
  return { states, busy, run };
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
          disabled={
            disabled ||
            pending ||
            !!state?.dismiss ||
            state?.phase === "held" ||
            state?.phase === "done"
          }
        >
          {pending && <ReloadIcon className="mr-2 h-4 w-4 animate-spin" />}
          {state?.dismiss
            ? "Waiting for the previous queue entry"
            : state?.phase === "check"
              ? "Check transaction"
              : state?.phase === "held"
                ? "Waiting for your previous claim to update…"
                : state?.phase === "done"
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
      {(state?.dismiss ||
        state?.phase === "check" ||
        state?.phase === "held") && (
        <div className="break-all text-xs text-muted-foreground">
          Earlier claim on {state.chainName} for {state.names}.
          {state.dismiss && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={state.dismiss}
            >
              I checked the queue and this request was rejected
            </Button>
          )}
        </div>
      )}
      {state?.checkReplacement && !disabled && (
        <ReplacementCheck key={state.hash} check={state.checkReplacement} />
      )}
      {queued && (
        <p className="text-xs text-muted-foreground" data-testid="tx-queued">
          {queueHref ? (
            <>
              In the Safe&apos;s queue. Its signers check and sign it in{" "}
              {SAFE_WALLET}, then one of them executes it. This step shows as
              done once it runs on {state.chainName}.
              {!state.dismiss && " If they rejected it, send it again."}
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

function ReplacementCheck({
  check,
}: {
  check: (nonce: number, hash: Hex) => Promise<void>;
}) {
  const [nonce, setNonce] = useState("");
  const [hash, setHash] = useState("");
  return (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer">
        Cancelled or replaced this transaction?
      </summary>
      <p>
        Copy the original transaction’s nonce from your wallet and the hash of
        the mined cancellation or replacement. Both transactions must use the
        same nonce.
      </p>
      <Input
        aria-label="Original transaction nonce"
        placeholder="Original nonce"
        inputMode="numeric"
        value={nonce}
        onChange={(event) => setNonce(event.target.value.trim())}
      />
      <Input
        aria-label="Replacement transaction hash"
        placeholder="Replacement hash (0x…)"
        value={hash}
        onChange={(event) => setHash(event.target.value.trim().toLowerCase())}
      />
      <Button
        type="button"
        variant="outline"
        disabled={
          !/^\d+$/.test(nonce) ||
          !Number.isSafeInteger(Number(nonce)) ||
          !isHash(hash)
        }
        onClick={() => {
          if (isHash(hash)) void check(Number(nonce), hash);
        }}
      >
        Check replacement
      </Button>
    </details>
  );
}
