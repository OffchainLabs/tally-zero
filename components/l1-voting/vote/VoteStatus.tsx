import { Check, Loader2 } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { type Address, isAddressEqual } from "viem";

import { Button } from "@/components/ui/Button";
import { type AddressFormat, useAddressFormat } from "@/lib/address-format";
import { shortenAddress } from "@/lib/format-utils";
import { estimateL1BlockDate } from "@/lib/l1-proposal";
import {
  ENDED_UNLOCKED,
  type LaterVoteBlocker,
} from "@/lib/l1-voting/later-vote";
import { REGISTRATION_PATH, registrationHref } from "@/lib/l1-voting/pairing";
import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
  PAIRING_WINDOW_DAYS,
} from "@/lib/l1-voting/timing";
import { cn } from "@/lib/utils";
import { addressExplorerHref } from "../registration/AddressName";

/**
 * An address, short or in full as the page's address format says, linked to the block explorer of
 * the chain it's about: Etherscan for an Ethereum address, Arbiscan for an Arbitrum One delegate.
 * The local chains link there too (they have no explorer of their own), so those pages show
 * mainnet data, not the local state.
 */
export function Addr({
  value,
  on,
  full: always,
}: {
  value: Address;
  on: "ethereum" | "arbitrum";
  /** Every character whatever the address format: where someone is about to act on it. */
  full?: boolean;
}) {
  const format = useAddressFormat();
  const full = always || format === "full";
  return (
    <a
      href={addressExplorerHref(value, on)}
      target="_blank"
      rel="noopener noreferrer"
      title={value}
      className={cn(
        "font-mono underline underline-offset-2",
        full && "break-all"
      )}
    >
      {full ? value : shortenAddress(value)}
    </a>
  );
}

/** A step's number, a spinner while it runs, or a check once done: a progress marker, not a control. */
export function StepMarker({
  n,
  state,
}: {
  n: number;
  state: "todo" | "active" | "done";
}) {
  const base =
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold";
  if (state === "done")
    return (
      <span className={cn(base, "bg-green-600 text-white")} aria-label="Done">
        <Check className="h-3.5 w-3.5" strokeWidth={3} />
      </span>
    );
  if (state === "active")
    return (
      <span
        className={cn(base, "bg-primary text-primary-foreground")}
        aria-label="In progress"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      </span>
    );
  return (
    <span className={cn(base, "bg-muted text-muted-foreground")} aria-hidden>
      {n}
    </span>
  );
}

export type CopyCtx = {
  chainId: number;
  head: bigint;
  delegate: Address;
  /** The Ethereum address the vote is for: the connected one, or (authorizing) another. */
  voter: Address;
  /** The connected wallet. */
  connected: Address;
  /** The Ethereum address the delegate names on Arbitrum One now, once read. */
  namesNow?: Address | null;
  /** How addresses print in the text: the page's address format. Short when not given. */
  format?: AddressFormat;
  /**
   * The visitor can change the Arbitrum One RPC in the settings sheet (dev mode only). Else the
   * reads went through the node this site uses.
   */
  rpcSettings?: boolean;
};

export const short = (a: Address) => shortenAddress(a);
/** An address in text, short or in full as the page's address format says. */
export const addressText = (a: Address, format: AddressFormat | undefined) =>
  format === "full" ? a : short(a);
/** How long a pairing made on Arbitrum One takes to count on Ethereum. */
export const PAIRING_WAIT = `about ${ARBITRUM_CONFIRMATION_DAYS} days`;
export const named = (a: Address, ctx: CopyCtx) =>
  isAddressEqual(a, ctx.connected)
    ? "this address"
    : addressText(a, ctx.format);

/** One sentence for each proposal state that ends voting. */
const CLOSED_BODY: Partial<Record<string, string>> = {
  Canceled: "This proposal was canceled.",
  Defeated: "This proposal was defeated.",
  Succeeded: "This proposal passed.",
  Queued: "This proposal passed and is queued for execution.",
  Expired: "This proposal expired before it was executed.",
  Executed: "This proposal passed and was executed.",
};

/** What to tell the voter when the chain says the vote can't go ahead. All of it is this app's text. */
export function blockerCopy(
  blocker: LaterVoteBlocker,
  ctx: CopyCtx
): { title: string; body: string; registration?: boolean; rpc?: boolean } {
  switch (blocker.code) {
    case "NOT_STARTED": {
      const at = estimateL1BlockDate(
        Number(blocker.snapshotBlock),
        Number(ctx.head),
        ctx.chainId
      );
      return {
        title: "Voting hasn't started",
        body: `Voting on this site opens after the first vote, which can be cast after Ethereum block ${blocker.snapshotBlock.toLocaleString()} (about ${at.toLocaleString()}).`,
      };
    }
    case "NOT_LOCKED":
      return {
        title: "Waiting for the first vote",
        body: "Voting on this site opens after the first vote. The first vote is cast by script and locks the snapshot that sets everyone's voting power. Check back later.",
      };
    case "CLOSED":
      return {
        title: "Voting has closed",
        body:
          blocker.state === ENDED_UNLOCKED
            ? "Voting ended without a first vote, so the snapshot was never locked and no votes count."
            : (CLOSED_BODY[blocker.state] ??
              `This proposal is ${blocker.state.toLowerCase()}.`),
      };
    case "ALREADY_VOTED": {
      const self = isAddressEqual(ctx.voter, ctx.connected);
      return {
        title: self ? "You've voted" : "Already voted",
        body: self
          ? "This address has already voted on this proposal."
          : `${addressText(ctx.voter, ctx.format)} has already voted on this proposal.`,
      };
    }
    case "OTHER_L1_ADDRESS":
      return {
        title: "Paired with another Ethereum address",
        // The connected delegate signing for another address: that address can't get these votes.
        body: isAddressEqual(ctx.voter, ctx.connected)
          ? `For this proposal, ${addressText(ctx.delegate, ctx.format)} votes from ${addressText(blocker.registered, ctx.format)}. Connect that wallet to vote.`
          : `For this proposal, your voting power already goes to ${named(blocker.registered, ctx)}, so ${addressText(ctx.voter, ctx.format)} can't vote with it.`,
      };
    case "NO_VOTING_POWER":
      return {
        title: "No voting power for this proposal",
        body: `${addressText(ctx.delegate, ctx.format)} had no delegated ARB at the snapshot (Arbitrum One block ${blocker.l2Block.toLocaleString()}).`,
      };
    case "NEEDS_L2_CLAIM": {
      const voter = named(ctx.voter, ctx);
      const namedSince =
        !!blocker.claimedNow &&
        isAddressEqual(blocker.claimedNow, ctx.voter) &&
        !(blocker.claimed && isAddressEqual(blocker.claimed, ctx.voter));
      if (namedSince)
        return {
          title: "Paired after this proposal's snapshot",
          body: `On Arbitrum One, ${addressText(ctx.delegate, ctx.format)} named ${voter} as its Ethereum address after this proposal's snapshot. The pairing applies to later proposals, not this one.`,
        };
      const why = `${addressText(ctx.delegate, ctx.format)} is a contract, so it can't sign for ${voter}. On Arbitrum One it has to name ${voter} as its Ethereum address.`;
      return {
        title: "Finish pairing your addresses first",
        body: `${why} Only a pairing Ethereum could see by this proposal's snapshot counts for it. A pairing takes ${PAIRING_WAIT} to count on Ethereum, so one made now applies to later proposals.`,
        registration: true,
      };
    }
    case "L2_UNREADABLE": {
      const why = `Your vote is proven against Arbitrum One state at block ${blocker.l2Block.toLocaleString()}, which needs an archive node.`;
      return {
        title: "Couldn't read Arbitrum One",
        // Not final (see blockerIsFinal), so the panel reads it again by itself.
        body: ctx.rpcSettings
          ? `${why} Your Arbitrum RPC couldn't serve it (${blocker.detail}).`
          : `${why} The Arbitrum One node this site uses couldn't serve it (${blocker.detail}). This panel keeps trying.`,
        rpc: ctx.rpcSettings,
      };
    }
  }
}

/**
 * A blocker whose reads are all pinned to the proposal's snapshot, or a vote already cast: reading
 * again can't change it. NOT_STARTED, NOT_LOCKED and CLOSED read the governor's current state,
 * and L2_UNREADABLE can be a passing RPC failure, so those keep polling.
 */
export function blockerIsFinal(blocker: LaterVoteBlocker): boolean {
  switch (blocker.code) {
    case "ALREADY_VOTED":
    case "OTHER_L1_ADDRESS":
    case "NO_VOTING_POWER":
    case "NEEDS_L2_CLAIM":
      return true;
    default:
      return false;
  }
}

/** The pairing as it stands now, for a proposal whose snapshot isn't locked yet. */
export type PairingNow = {
  /** The Ethereum address the delegate names on Arbitrum One now. */
  arbitrumNames: Address | null;
  /** The delegate signs with its own key (an EOA, or an EIP-7702 account). */
  arbitrumSigns: boolean;
};

/**
 * Before the snapshot locks, what this delegate and voter will need when voting opens. A contract
 * delegate can't sign, so its Arbitrum One claim has to name the voter in time for the snapshot;
 * The first vote locks a checkpoint. Until then, advise allowing time for confirmation.
 */
export function readinessCopy(
  pairing: PairingNow,
  ctx: CopyCtx,
  code: "NOT_STARTED" | "NOT_LOCKED"
): { tone: "ok" | "warn"; text: string } {
  const voter = named(ctx.voter, ctx);
  const beforeLock =
    "The first vote locks the snapshot. A new pairing may not be confirmed in time.";
  // Read now, not at the snapshot: a claim made in the last few days may not count yet.
  if (pairing.arbitrumNames && isAddressEqual(pairing.arbitrumNames, ctx.voter))
    return {
      tone: "ok",
      text: `On Arbitrum One, ${addressText(ctx.delegate, ctx.format)} names ${voter} as its Ethereum address now. The first vote locks the snapshot. A pairing usually takes ${PAIRING_WAIT} to count on Ethereum and must be included in that snapshot.`,
    };
  if (pairing.arbitrumSigns && pairing.arbitrumNames) {
    const other = addressText(pairing.arbitrumNames, ctx.format);
    const delegate = isAddressEqual(ctx.delegate, ctx.connected)
      ? "This address"
      : addressText(ctx.delegate, ctx.format);
    return {
      tone: "warn",
      text: `${delegate} names ${other} on Arbitrum One. Its signature can authorize ${voter} instead only if it is recorded on Ethereum first. Only the first authorization recorded on Ethereum for a snapshot counts, for every proposal sharing that snapshot.`,
    };
  }
  if (pairing.arbitrumSigns && isAddressEqual(ctx.delegate, ctx.voter))
    return {
      tone: "ok",
      text: "Ready: this address signs a free message when you vote. Nothing to do before then.",
    };
  if (pairing.arbitrumSigns)
    return {
      tone: "ok",
      text: `When voting opens, ${addressText(ctx.delegate, ctx.format)} can sign a free message authorizing ${voter} for all proposals that share this snapshot. ${
        code === "NOT_LOCKED"
          ? beforeLock
          : `Pairing the two addresses on Arbitrum One within ${PAIRING_WINDOW_DAYS} days of this proposal's creation leaves time for confirmation before the first vote.`
      }`,
    };
  return {
    tone: "warn",
    text: `${addressText(ctx.delegate, ctx.format)} is a contract, so it can't sign. On Arbitrum One it has to name ${voter} as its Ethereum address${
      pairing.arbitrumNames
        ? ` (it names ${addressText(pairing.arbitrumNames, ctx.format)} now)`
        : ""
    }. ${
      code === "NOT_LOCKED"
        ? beforeLock
        : `A pairing takes ${PAIRING_WAIT} to count on Ethereum (up to ${ARBITRUM_CONFIRMATION_WORST_DAYS} if confirmation is delayed). Execute the Arbitrum One transaction within ${PAIRING_WINDOW_DAYS} days of this proposal's creation to allow time for confirmation.`
    }`,
  };
}

export function Blocked({
  blocker,
  ctx,
  pairing,
  contractOnEthereum,
  readFailure,
  onOpenRpcSettings,
}: {
  blocker: LaterVoteBlocker;
  ctx: CopyCtx;
  pairing: PairingNow | null;
  /** The connected address reads as a contract on Ethereum (not pending, not failed). */
  contractOnEthereum: boolean;
  /** A failed read the readiness line needs, shown before the first vote. */
  readFailure?: ReactNode;
  /**
   * Opens the RPC settings sheet. Given only where the sheet renders (dev mode); without it the
   * copy names the site's node and offers no button.
   */
  onOpenRpcSettings?: () => void;
}) {
  const text = {
    ...ctx,
    format: useAddressFormat(),
    rpcSettings: !!onOpenRpcSettings,
  };
  const copy = blockerCopy(blocker, text);
  const early = blocker.code === "NOT_STARTED" || blocker.code === "NOT_LOCKED";
  const ethereumOnly =
    contractOnEthereum &&
    pairing?.arbitrumSigns &&
    isAddressEqual(ctx.delegate, ctx.voter);
  const readiness =
    early && pairing
      ? ethereumOnly
        ? {
            tone: "warn",
            text: "This Ethereum contract cannot sign with a private key. Choose a voting power source on Arbitrum One that authorizes it for the snapshot.",
          }
        : readinessCopy(pairing, text, blocker.code)
      : null;
  // A contract on Arbitrum One voting as itself is sent to a pair with itself only when it's a
  // contract on Ethereum too (a Safe on both chains). Else, opened with no pair, the page starts
  // from the connected contract and asks for the Ethereum side.
  const pairHref =
    isAddressEqual(ctx.delegate, ctx.voter) &&
    !contractOnEthereum &&
    (blocker.code === "NEEDS_L2_CLAIM" || (!!pairing && !pairing.arbitrumSigns))
      ? REGISTRATION_PATH
      : registrationHref({ arbitrum: ctx.delegate, ethereum: ctx.voter });
  return (
    <div
      data-testid="l1-vote-blocked"
      data-code={blocker.code}
      className="space-y-2 [overflow-wrap:anywhere]"
    >
      <p className="text-sm font-medium">{copy.title}</p>
      <p className="text-sm text-muted-foreground">{copy.body}</p>
      {readiness && (
        <div
          data-testid="l1-vote-readiness"
          data-tone={readiness.tone}
          className={
            readiness.tone === "warn"
              ? "space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
              : "text-sm text-muted-foreground"
          }
        >
          <p>{readiness.text}</p>
          {readiness.tone === "warn" &&
            (blocker.code === "NOT_STARTED" || contractOnEthereum) && (
              <Button asChild size="sm" variant="outline">
                <Link href={ethereumOnly ? REGISTRATION_PATH : pairHref}>
                  {ethereumOnly
                    ? "Choose a voting power source"
                    : "Pair on Arbitrum One"}
                </Link>
              </Button>
            )}
        </div>
      )}
      {early && readFailure}
      {copy.registration && (
        <Button asChild variant="outline">
          <Link href={pairHref}>Finish pairing</Link>
        </Button>
      )}
      {copy.rpc && onOpenRpcSettings && (
        <Button variant="outline" onClick={onOpenRpcSettings}>
          Open RPC settings
        </Button>
      )}
    </div>
  );
}
