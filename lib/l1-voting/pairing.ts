// One delegate's two addresses for L1 voting: the Arbitrum One address that holds the delegated
// votes (often a Safe) and the Ethereum address that casts them. They're paired when each names
// the other: DelegateMapping.claim on Arbitrum One from the Arbitrum address, and on Ethereum from
// the Ethereum address. Both sides are read from the chains, never from the indexer.

import {
  type Address,
  getAddress,
  isAddressEqual,
  type PublicClient,
  zeroAddress,
} from "viem";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";

import { signsWithOwnKey } from "./later-vote";
import type { PinnedDeployment } from "./trust";

/**
 * - `same`: one EOA on both chains. Nothing to pair: it signs at vote time, and the vote panel
 *   names it on Ethereum with the first vote.
 * - `paired`: each side names the other.
 * - `signing`: the Ethereum side names an Arbitrum EOA that names nobody on Arbitrum One. Votes
 *   from the Ethereum address count when the EOA signs for it on each proposal (the vote panel's
 *   signing link). Step 1 on Arbitrum One turns it into `paired`.
 * - `broken`: the Ethereum side names the Arbitrum address, but the Arbitrum address names another
 *   Ethereum address, or it is a contract that names none.
 * - `half`: anything else; one side or both still to do.
 */
export type PairingStatus = "same" | "paired" | "signing" | "half" | "broken";

export interface Pairing {
  arbitrum: Address;
  ethereum: Address;
  /** The Ethereum address the Arbitrum address names on Arbitrum One, now. */
  arbitrumNames: Address | null;
  /** The Arbitrum address the Ethereum address names on Ethereum, now. */
  ethereumNames: Address | null;
  /** The Arbitrum address signs with its own key (no code, or EIP-7702): not a Safe. */
  arbitrumSigns: boolean;
  arbitrumSideOk: boolean;
  ethereumSideOk: boolean;
  status: PairingStatus;
}

const named = (value: Address): Address | null =>
  value === zeroAddress ? null : getAddress(value);

const noneOr = (value: Address | null, address: Address) =>
  !value || isAddressEqual(value, address);

export function pairingFrom(input: {
  arbitrum: Address;
  ethereum: Address;
  arbitrumNames: Address | null;
  ethereumNames: Address | null;
  arbitrumSigns: boolean;
}): Pairing {
  const { arbitrum, ethereum, arbitrumNames, ethereumNames, arbitrumSigns } =
    input;
  const same =
    isAddressEqual(arbitrum, ethereum) &&
    arbitrumSigns &&
    noneOr(arbitrumNames, ethereum) &&
    noneOr(ethereumNames, arbitrum);
  const arbitrumSideOk =
    same || (!!arbitrumNames && isAddressEqual(arbitrumNames, ethereum));
  const ethereumSideOk =
    !!ethereumNames && isAddressEqual(ethereumNames, arbitrum);
  const status: PairingStatus = same
    ? "same"
    : arbitrumSideOk && ethereumSideOk
      ? "paired"
      : ethereumSideOk
        ? !arbitrumNames && arbitrumSigns
          ? "signing"
          : "broken"
        : "half";
  return { ...input, arbitrumSideOk, ethereumSideOk, status };
}

export async function readPairing(
  deps: {
    l1: PublicClient;
    l2: PublicClient;
    deployment: Pick<
      PinnedDeployment,
      "l1DelegateMapping" | "l2DelegateMapping"
    >;
  },
  arbitrum: Address,
  ethereum: Address
): Promise<Pairing> {
  const [arbitrumClaim, ethereumClaim, code] = await Promise.all([
    deps.l2.readContract({
      address: deps.deployment.l2DelegateMapping,
      abi: DelegateMappingAbi,
      functionName: "claimed",
      args: [arbitrum],
    }) as Promise<Address>,
    deps.l1.readContract({
      address: deps.deployment.l1DelegateMapping,
      abi: DelegateMappingAbi,
      functionName: "claimed",
      args: [ethereum],
    }) as Promise<Address>,
    deps.l2.getCode({ address: arbitrum }),
  ]);
  return pairingFrom({
    arbitrum,
    ethereum,
    arbitrumNames: named(arbitrumClaim),
    ethereumNames: named(ethereumClaim),
    arbitrumSigns: signsWithOwnKey(code),
  });
}

export const REGISTRATION_PATH = "/delegates/l1-registration";

/** The registration page, opened on a given pair. */
export function registrationHref(pair: {
  arbitrum?: Address;
  ethereum?: Address;
}): string {
  const params = new URLSearchParams();
  if (pair.arbitrum) params.set("arbitrum", pair.arbitrum);
  if (pair.ethereum) params.set("ethereum", pair.ethereum);
  const query = params.toString();
  return query ? `${REGISTRATION_PATH}?${query}` : REGISTRATION_PATH;
}
