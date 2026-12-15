"use client";

import { ExternalLink } from "lucide-react";
import { type Address, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { useAddressDisplayRecord } from "@/lib/delegate-cache";
import { getAddressExplorerUrl } from "@/lib/explorer-utils";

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

/** Why a name beside an address is only a hint. */
export const NAME_HINT =
  "From this address's profile or ENS name. Whoever runs the address picks it, so check the address itself.";

/**
 * An address in full, linked to the block explorer of the chain it's about, then its display name
 * in muted text. Full, because two addresses can share their first and last characters; the name
 * second, because each address's owner sets its own. The connected wallet shows as a "Connected
 * wallet" pill instead (its address is in the link and the tooltip).
 */
export function AddressName({
  address,
  on,
  link = true,
}: {
  address: Address;
  /** Which chain's explorer to link to. */
  on: "ethereum" | "arbitrum";
  /** False inside a control (a radio's label): the same, with no link. */
  link?: boolean;
}) {
  const { address: connected } = useAccount();
  const record = useAddressDisplayRecord(address);
  const isConnected = !!connected && isAddressEqual(connected, address);
  const href = addressExplorerHref(address, on);
  const label = record?.label && (
    <span
      className="text-muted-foreground"
      title={NAME_HINT}
      data-address-label=""
    >
      {" "}
      ({record.label})
    </span>
  );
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
      <span className="break-all">
        <span className="font-mono text-[0.9em]">{address}</span>
        {label}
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
    <span className="break-all">
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={address}
        className="font-mono text-[0.9em] underline underline-offset-2"
      >
        {address}
      </a>
      {label}
    </span>
  );
}
