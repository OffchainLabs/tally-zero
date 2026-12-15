"use client";

import { ExternalLink, Wallet } from "lucide-react";
import type { Address } from "viem";

import { Button } from "@/components/ui/Button";
import { SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";

import { AddressName } from "./AddressName";

/**
 * Step 1 for a Safe that isn't the connected wallet. Only the Safe itself sets up its voting, from
 * Safe{Wallet} through WalletConnect, so this says to connect it, as for any other address.
 */
export function SafeHandoff({
  safe,
  l2ChainId,
  onConnect,
}: {
  safe: Address;
  l2ChainId: number;
  onConnect: () => void;
}) {
  const home = safeAppHref(l2ChainId, safe, "home");
  return (
    <div
      className="flex flex-wrap items-center gap-3"
      data-testid="l1-reg-safe-handoff"
    >
      <p className="flex-1 text-sm text-muted-foreground">
        Next: connect <AddressName address={safe} on="arbitrum" /> from{" "}
        {home ? (
          <a
            href={home}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline underline-offset-2"
            data-testid="l1-reg-safe-open"
          >
            {SAFE_WALLET} <ExternalLink className="h-3 w-3" />
          </a>
        ) : (
          SAFE_WALLET
        )}
        . It&apos;s a Safe: in {SAFE_WALLET}, open WalletConnect and connect it
        to this page.
      </p>
      <Button
        variant="outline"
        data-testid="l1-reg-safe-connect"
        onClick={onConnect}
      >
        <Wallet className="mr-2 h-4 w-4" />
        Connect the Safe
      </Button>
    </div>
  );
}
