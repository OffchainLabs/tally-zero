import type { ClaimRecord, DelegateRegistration } from "@/lib/l1-voting/api";
import { type Address, isAddress, isAddressEqual } from "viem";

// Even a valid voter can appear in another delegate's history. Only link records
// for the requested source. The live pairing determines the voter below.
export function checkedRegistration(
  body: DelegateRegistration | null,
  source: Address | null
) {
  const matches = (value: unknown) =>
    !!source &&
    typeof value === "string" &&
    isAddress(value) &&
    isAddressEqual(value, source);
  if (!body || !matches(body.delegate)) return null;
  const belongs = (claim: ClaimRecord) =>
    matches(claim?.l2Delegate) &&
    typeof claim.l1Address === "string" &&
    isAddress(claim.l1Address);
  return {
    ...body,
    l2Claim: body.l2Claim && belongs(body.l2Claim) ? body.l2Claim : null,
    l2ClaimProvable:
      typeof body.l2ClaimProvable === "boolean" ? body.l2ClaimProvable : null,
    l1Claimers: Array.isArray(body.l1Claimers)
      ? body.l1Claimers.filter(belongs)
      : [],
  };
}
