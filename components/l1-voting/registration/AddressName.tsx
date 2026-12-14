"use client";

import { ExternalLink } from "lucide-react";
import { type Address, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { useAddressDisplayRecord } from "@/lib/delegate-cache";
import { getAddressExplorerUrl } from "@/lib/explorer-utils";
import { shortenAddress } from "@/lib/format-utils";

/**
 * The explorer page for an address on the chain it's about: Etherscan for an Ethereum address,
 * Arbiscan for an Arbitrum One address. The local chains link there too (they have no explorer
 * of their own), so those pages show mainnet data, not the local state.
 */
export function addressExplorerHref(
  address: Address,
  on: "ethereum" | "arbitrum"
): string {
  return getAddressExplorerUrl(
    address,
    on === "ethereum" ? "ethereum" : "arb1"
  );
}

/**
 * A delegate's display name with its short address, or the short address alone, linked to the
 * block explorer of the chain it's about. The connected wallet shows as a "Connected wallet"
 * pill instead (its address is in the link and the tooltip).
 */
export function AddressName({
  address,
  on,
  link = true,
}: {
  address: Address;
  /** Which chain's explorer to link to. */
  on: "ethereum" | "arbitrum";
  /** False inside a control (a radio's label): the name only, with the address as its tooltip. */
  link?: boolean;
}) {
  const { address: connected } = useAccount();
  const record = useAddressDisplayRecord(address);
  const short = shortenAddress(address);
  const isConnected = !!connected && isAddressEqual(connected, address);
  const href = addressExplorerHref(address, on);
  if (!link)
    return isConnected ? (
      <span
        title={address}
        data-connected-wallet=""
        className="inline-flex items-center rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 align-middle text-xs font-medium text-primary"
      >
        Connected wallet
      </span>
    ) : (
      <span title={address}>
        {record?.label ? (
          <>
            {record.label}{" "}
            <span className="font-mono text-xs text-muted-foreground">
              {short}
            </span>
          </>
        ) : (
          <span className="font-mono">{short}</span>
        )}
      </span>
    );
  if (isConnected)
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={address}
        data-connected-wallet=""
        className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 align-middle text-xs font-medium text-primary hover:bg-primary/20"
      >
        Connected wallet
        <ExternalLink className="h-3 w-3" aria-hidden />
      </a>
    );
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={address}
      className="underline underline-offset-2"
    >
      {record?.label ? (
        <>
          {record.label}{" "}
          <span className="font-mono text-xs text-muted-foreground">
            {short}
          </span>
        </>
      ) : (
        <span className="font-mono">{short}</span>
      )}
    </a>
  );
}
