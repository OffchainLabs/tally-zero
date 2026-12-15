"use client";

import { ExternalLink } from "lucide-react";
import { type Address, zeroAddress } from "viem";

import { Button } from "@/components/ui/Button";
import { SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";

import { AddressName } from "./AddressName";

/**
 * Step 1 for a Safe, seen by one of its signers: the Safe sends it, from its own queue in
 * Safe{Wallet}, so the signers check the decoded call there. This page signs nothing for it; it
 * says how to connect the Safe and spells out the call to expect.
 */
export function SafeHandoff({
  safe,
  ethereum,
  l2MappingAddress,
  l2ChainId,
  onConnect,
}: {
  safe: Address;
  /** The Ethereum address the Safe names; zero to remove its current one. */
  ethereum: Address;
  l2MappingAddress: Address;
  l2ChainId: number;
  onConnect: () => void;
}) {
  const home = safeAppHref(l2ChainId, safe, "home");
  return (
    <div className="space-y-3 text-sm" data-testid="l1-reg-safe-handoff">
      <p>
        <AddressName address={safe} on="arbitrum" /> is a Safe, so the Safe
        sends this step and its signers sign it in {SAFE_WALLET}. This page
        doesn&apos;t collect Safe signatures.
      </p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          Open the Safe in{" "}
          {home ? (
            <a
              href={home}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 underline underline-offset-2"
            >
              {SAFE_WALLET} <ExternalLink className="h-3 w-3" />
            </a>
          ) : (
            SAFE_WALLET
          )}
          .
        </li>
        <li>
          In {SAFE_WALLET}, open WalletConnect and connect the Safe to this
          page.
        </li>
        <li>Send this step from here. It goes to the Safe&apos;s queue.</li>
      </ol>
      <div
        className="space-y-1 rounded-md border border-border/50 bg-muted/30 px-3 py-2 text-xs"
        data-testid="l1-reg-safe-call"
      >
        <p className="font-medium">
          What the signers should see in {SAFE_WALLET}
        </p>
        <p>
          A call on Arbitrum One to DelegateMapping{" "}
          <span className="break-all font-mono">{l2MappingAddress}</span>,
          function <code>claim(address)</code>, with{" "}
          <span className="break-all font-mono">{ethereum}</span>
          {ethereum === zeroAddress
            ? " (removes the Ethereum address the Safe names)"
            : ""}
          , and a value of 0.
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        data-testid="l1-reg-safe-connect"
        onClick={onConnect}
      >
        Connect the Safe
      </Button>
    </div>
  );
}
