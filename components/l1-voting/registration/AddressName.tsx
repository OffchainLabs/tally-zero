"use client";

import { ExternalLink } from "lucide-react";
import { type Address, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { useProfileName } from "@/hooks/use-profile-name";
import { useAddressFormat } from "@/lib/address-format";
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

/** What follows a display name, by where it came from, and the tooltip that explains it. */
export const NAME_FROM = {
  ens: { text: "ENS name", hint: "This address's ENS name." },
  profile: {
    text: "set by this address on its delegate profile",
    hint: "Whoever runs this address chose this name, so check the address itself.",
  },
} as const;

/**
 * An address linked to the block explorer of the chain it's about, then its display name in muted
 * text with where the name came from: its ENS name, or a name it set on its delegate profile. The
 * address prints short or in full as the page's address format says (the tooltip always has it in
 * full); `full` prints it in full regardless, where someone is about to act on it. The name comes
 * second, because each address's owner sets its own. The connected wallet shows as a "Connected
 * wallet" pill instead (its address is in the link and the tooltip).
 */
export function AddressName({
  address,
  on,
  link = true,
  full = false,
}: {
  address: Address;
  /** Which chain's explorer to link to. */
  on: "ethereum" | "arbitrum";
  /** False inside a control (a radio's label): the same, with no link. */
  link?: boolean;
  /** Every character, whatever the address format: for an address someone is about to act on. */
  full?: boolean;
}) {
  const { address: connected } = useAccount();
  const name = useProfileName(address);
  const format = useAddressFormat();
  const shown = full || format === "full" ? address : shortenAddress(address);
  const isConnected = !!connected && isAddressEqual(connected, address);
  const href = addressExplorerHref(address, on);
  const label = name && (
    <span
      className="text-muted-foreground"
      title={NAME_FROM[name.from].hint}
      data-address-label={name.from}
    >
      {" "}
      ({name.name}, {NAME_FROM[name.from].text})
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
        <span className="font-mono text-[0.9em]" title={address}>
          {shown}
        </span>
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
        {shown}
      </a>
      {label}
    </span>
  );
}
