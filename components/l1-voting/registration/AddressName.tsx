"use client";

import Link from "next/link";
import type { Address } from "viem";

import { useAddressDisplayRecord } from "@/lib/delegate-cache";
import { shortenAddress } from "@/lib/format-utils";

/** A delegate's display name with its short address, or the short address alone. */
export function AddressName({
  address,
  link = false,
}: {
  address: Address;
  /** Link to the delegate's page. */
  link?: boolean;
}) {
  const record = useAddressDisplayRecord(address);
  const short = shortenAddress(address);
  const body = record?.label ? (
    <>
      {record.label}{" "}
      <span className="font-mono text-xs text-muted-foreground">{short}</span>
    </>
  ) : (
    <span className="font-mono">{short}</span>
  );
  return link ? (
    <Link
      href={`/delegates/${address.toLowerCase()}`}
      className="text-primary hover:underline"
      title={address}
    >
      {body}
    </Link>
  ) : (
    <span title={address}>{body}</span>
  );
}
