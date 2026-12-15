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
        example which Ethereum address an Arbitrum One address names. This page
        builds that proof from Arbitrum One when you vote on Ethereum, so no one
        has to relay it.
      </p>
      <p className="text-muted-foreground">
        So step 1 counts on Ethereum once an assertion that includes it is
        confirmed: about {ARBITRUM_CONFIRMATION_DAYS} days after the
        transaction, up to {ARBITRUM_CONFIRMATION_WORST_DAYS} if someone delays
        confirmation. It counts for a proposal only if that happened before the
        proposal&apos;s snapshot, which is why a pairing made within{" "}
        {PAIRING_WINDOW_DAYS} days of a proposal&apos;s creation still counts
        for it.
      </p>
    </InfoPopover>
  );
}

/** Step 2: why it can wait for the first vote. */
export function WhyStepTwoIsOptional() {
  return (
    <InfoPopover
      label="Why step 2 is optional"
      testId="l1-reg-step2-optional-why"
    >
      <p>
        A vote from Ethereum needs this step: the Ethereum address has to name
        the Arbitrum One address before its vote counts. But the vote panel does
        it for you. If it isn&apos;t done yet, the panel adds it as one more
        Ethereum transaction before the vote.
      </p>
      <p>
        It can wait because Ethereum reads its own state directly. Unlike step
        1, there&apos;s no {ARBITRUM_CONFIRMATION_DAYS}-day wait and no snapshot
        deadline: doing it right before you vote on Ethereum counts.
      </p>
      <p className="text-muted-foreground">
        Doing it here now only saves that transaction when you vote on Ethereum.
        It&apos;s done once per address, not per proposal.
      </p>
    </InfoPopover>
  );
}
