"use client";

import { Info } from "lucide-react";

import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
  PAIRING_WINDOW_DAYS,
} from "@/lib/l1-voting/timing";
import type { ReactNode } from "react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/Popover";

function InfoPopover({
  label,
  testId,
  children,
}: {
  label: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-testid={testId}
          className="inline-flex rounded-full align-middle text-muted-foreground hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          <Info className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="max-w-sm space-y-2 bg-popover/90 text-xs backdrop-blur-xl"
        data-testid={`${testId}-content`}
      >
        <p className="font-medium">{label}</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function SafeRegistrationTiming() {
  return (
    <p
      className="my-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
      data-testid="l1-reg-safe-timing"
    >
      <strong className="font-medium">
        Ask the Arbitrum One Safe’s signers to execute the transaction before a
        proposal is created or within {PAIRING_WINDOW_DAYS} days of creation.
      </strong>{" "}
      Queuing it alone won’t count. A later transaction counts for that proposal
      only if Ethereum confirms it before the first vote. Confirmation usually
      takes {ARBITRUM_CONFIRMATION_DAYS} days and can take up to{" "}
      {ARBITRUM_CONFIRMATION_WORST_DAYS} days.
    </p>
  );
}

/** Step 1: how Ethereum reads a claim made on Arbitrum One. */
export function HowEthereumReads() {
  return (
    <InfoPopover
      label="How Ethereum reads Arbitrum One"
      testId="l1-reg-how-ethereum-reads"
    >
      <p>
        Ethereum can&apos;t look into Arbitrum One directly. Instead, Arbitrum
        One regularly posts a commitment to its state (an assertion) to its
        rollup contract on Ethereum.
      </p>
      <p>
        Anyone can challenge an assertion for about a week (6.4 days on
        mainnet). Once that time passes unchallenged, it&apos;s confirmed.
      </p>
      <p>
        The voting contract on Ethereum then checks a value from that Arbitrum
        One state against the confirmed assertion with a Merkle proof, for
        example which Ethereum address an Arbitrum One address names. The vote
        panel builds that proof from Arbitrum One when you vote on Ethereum, so
        no one has to relay it.
      </p>
      <p className="text-muted-foreground">
        So step 1 counts on Ethereum once an assertion that includes it is
        confirmed: about {ARBITRUM_CONFIRMATION_DAYS} days after the
        transaction, up to {ARBITRUM_CONFIRMATION_WORST_DAYS} if someone delays
        confirmation. The first vote locks the Arbitrum One state the proposal
        uses. The pairing must be included in that state. Aim to execute it
        within {PAIRING_WINDOW_DAYS} days of creation to leave time for
        confirmation.
      </p>
    </InfoPopover>
  );
}

export function WhyEthereumClaimCanWait() {
  return (
    <InfoPopover
      label="Why the Ethereum claim can wait"
      testId="l1-reg-claim-can-wait-why"
    >
      <p>
        Before voting or proposing, the Ethereum wallet must claim its Arbitrum
        One voting power source. If it waits, it chooses that source in the vote
        panel, which asks it to confirm this transaction before voting.
      </p>
      <p>
        Ethereum reads its own state directly, so this claim has no snapshot
        deadline or {ARBITRUM_CONFIRMATION_DAYS}-day confirmation period.
      </p>
      <p className="text-muted-foreground">
        The Ethereum wallet only needs to repeat the claim if it changes its
        voting power source.
      </p>
    </InfoPopover>
  );
}
