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
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";

import { type Chain, chainName } from "@/components/l1-voting/ChainLogo";
import { DroppedTx } from "@/components/l1-voting/DroppedTx";
import { TxLink } from "@/components/l1-voting/TxLink";
import {
  claimKey,
  promptBusy,
  promptOnce,
  readPending,
  savePending,
  watchVote,
} from "@/components/l1-voting/vote/pending-step";
import { Button, type ButtonProps } from "@/components/ui/Button";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import { cn } from "@/lib/utils";
import {
  CLAIM_HOLD_MS,
  type ClaimReceipt,
  claimReceipt,
  saveClaimReceipt,
} from "../vote/claim-receipt";
import {
  type ClaimClient,
  readClaim,
  recoverClaim,
  rememberNonce,
} from "./claim-recovery";

interface TxState {
  phase: "wallet" | "confirming" | "done" | "queued" | "check" | "held";
  dismiss?: () => void;
  /** Lets go of a sent claim that never landed. The button can still check it. */
  forget?: () => void;
  mapping?: Address;
  chainName: string;
  chainId: number;
  hash?: Hex;
  walletHash?: Hex;
  names?: Address;
}

type Claims = Partial<Record<Chain, TxState>>;
const SIDES = ["arbitrum", "ethereum"] as const;
/** As often as the page reads the pairing. */
const RECHECK_MS = 15_000;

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
  const replaced = pending?.replaced;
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
    let retry: ReturnType<typeof setTimeout> | undefined;
    const verify = async () => {
      if (queued) {
        // The read can fail or reach a node that is behind. Nothing else asks again.
        const names = await readClaim(client, mapping, account).catch(
          () => null
        );
        if (!names || !isAddressEqual(names, delegate)) {
          if (current) retry = setTimeout(() => void verify(), RECHECK_MS);
          return;
        }
      } else {
        const receipt = await waitForSentTx(client, hash);
        if (
          !current ||
          receipt.status !== "success" ||
          readPending(slot)?.hash !== hash
        )
          return;
        saveClaimReceipt(slot, {
          names: delegate,
          replaced,
          hash: receipt.transactionHash,
          block: receipt.blockNumber,
          at: Date.now(),
        });
      }
      if (current && readPending(slot)?.hash === hash) savePending(slot, null);
    };
    void verify().catch(() => {}); // Keep unresolved claims available for a manual check.
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [
    slot,
    hash,
    account,
    client,
    mapping,
    read,
    delegate,
    queued,
    replaced,
    active,
  ]);
  return pending;
}

// One panel catching up must not release another panel still reading the old
// delegate. Keep the shared evidence until expiry and apply it to each read.
function claimPhase(
  receipt: ClaimReceipt,
  read: ClaimChain["read"],
  samePair: boolean
) {
  if (read !== undefined) {
    if (isAddressEqual(read ?? zeroAddress, receipt.names))
      return samePair ? "done" : undefined;
    // A third delegate supersedes the receipt when we know both endpoints.
    if (
      receipt.replaced !== undefined &&
      !isAddressEqual(read ?? zeroAddress, receipt.replaced ?? zeroAddress)
    )
      return undefined;
  }
  return samePair ? "done" : "held";
}

function useClaimHold(slot: string | null) {
  const receipt = slot ? claimReceipt(slot) : null;
  const at = receipt?.at;
  const [, refresh] = useState(0);
  useEffect(() => {
    if (at === undefined) return;
    const timer = setTimeout(
      () => refresh((n) => n + 1),
      Math.max(0, at + CLAIM_HOLD_MS - Date.now())
    );
    return () => clearTimeout(timer);
  }, [at]);
  return receipt;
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
    return !!slot && !!claims[slot];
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
  const holds = {
    arbitrum: useClaimHold(slotFor("arbitrum")),
    ethereum: useClaimHold(slotFor("ethereum")),
  };

  const states: Claims = {};
  let busy = false;
  for (const side of SIDES) {
    const { chainId, mapping, read } = chains[side];
    const slot = slotFor(side);
    const tx = slot ? claims[slot] : undefined;
    const forPair = (names: Address) =>
      pairFor(side, account, names).toLowerCase() === pairKey.toLowerCase();
    const held = holds[side];
    if (tx) {
      busy = true;
      states[side] = tx;
    } else if (held && !pending[side]) {
      const phase = claimPhase(held, read, forPair(held.names));
      if (phase) {
        states[side] = {
          phase,
          names: held.names,
          hash: held.hash ?? undefined,
          chainId,
          mapping,
          chainName: chainName(side),
        };
      }
    }
    const prior = pending[side];
    if (!prior || !slot || busy) continue;
    const chain = {
      chainId,
      mapping,
      chainName: chainName(side),
      names: prior.delegate,
    };
    const release = () => {
      if (readPending(slot)?.hash === prior.hash) savePending(slot, null);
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
              ? release
              : undefined,
        }
      : { ...chain, phase: "check", hash: prior.hash, forget: release };
  }

  async function run(
    side: Chain,
    label: string,
    names: Address,
    submit: () => Promise<{ hash: Hex; queued: boolean } | void>
  ) {
    const slot = slotFor(side);
    const state = states[side];
    if (!slot) {
      toast.error("The prototype sends nothing", { id: "l1-registration" });
      return;
    }
    const { chainId, mapping, client, read } = chains[side];
    const held = claimReceipt(slot);
    if (
      (!pending[side] &&
        held &&
        claimPhase(held, read, isAddressEqual(names, held.names))) ||
      busy ||
      state?.dismiss
    )
      return;
    const chain = { chainName: chainName(side), chainId, mapping };
    const prior = pending[side];
    const saved = readPending(slot);
    if (saved?.hash !== prior?.hash || !client) return;
    try {
      let hash: Hex;
      // A different page may recover the receipt while reads still show this address.
      let replaced = read;
      if (prior && !prior.queued) {
        hash = prior.hash;
        names = prior.delegate;
        replaced = prior.replaced;
      } else {
        set(side, { ...chain, phase: "wallet" });
        const sent = await promptOnce(slot, async () => {
          const result = await submit();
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
        if (sent === null) toast.error(promptBusy, { id: "l1-registration" });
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
        // Only use a nonce captured from the original transaction. A user-supplied
        // nonce and hash could both belong to an unrelated older transfer.
        const nonce =
          saved?.kind === "claim" && !saved.queued ? saved.nonce : undefined;
        const recovered =
          nonce === undefined
            ? null
            : await recoverClaim(client, account, mapping, hash, nonce);
        if (recovered) {
          const latest = readPending(slot);
          if (
            latest?.kind !== "claim" ||
            latest.hash !== hash ||
            latest.nonce !== nonce
          )
            return set(side);
          mined = true;
          if ("observed" in recovered) {
            if (isAddressEqual(recovered.observed, names)) {
              saveClaimReceipt(slot, {
                hash: null,
                names,
                replaced,
                block: recovered.blockNumber,
                at: Date.now(),
              });
              toast.success("Claim confirmed on chain.");
            } else {
              toast.error(
                "The earlier transaction did not go through. Check the pairing below and send it again if you still need it.",
                { id: "l1-registration" }
              );
            }
            return set(side);
          }
        }
        const receipt =
          recovered ??
          (await wait().catch((error: unknown) => {
            if (error instanceof WaitForTransactionReceiptTimeoutError)
              return wait();
            throw error;
          }));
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
        set(side);
      } catch (error) {
        // The user can let go of a claim and send another while a page they left
        // still waits for it. Its end must not read as the newer claim's.
        const stored = readPending(slot)?.hash;
        if (stored ? stored !== hash : !mined) return set(side);
        throw error;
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
          {state.names === zeroAddress
            ? `Earlier removal on ${state.chainName}. `
            : `Earlier claim on ${state.chainName} for ${state.names}. `}
          {state.phase === "check" && "Checking only reads the chain."}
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
      {queued && (
        <p className="text-xs text-muted-foreground" data-testid="tx-queued">
          {queueHref ? (
            <>
              In the Safe&apos;s queue. Its signers check and sign it in{" "}
              {SAFE_WALLET}, then one of them executes it.
              {!state.dismiss &&
                ` This step shows as done once it runs on ${state.chainName}. If they rejected it, send it again.`}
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
      {state?.forget && (
        <div className="text-xs text-muted-foreground">
          <DroppedTx onForget={state.forget} />
        </div>
      )}
    </div>
  );
}
