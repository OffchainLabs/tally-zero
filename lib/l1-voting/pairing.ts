// One delegate's two addresses for L1 voting: the Arbitrum One address that holds the delegated
// votes (often a Safe) and the Ethereum address that casts them. They're paired when each names
// the other: DelegateMapping.claim on Arbitrum One from the Arbitrum address, and on Ethereum from
// the Ethereum address. Both sides are read from the chains, never from the indexer.

import { type Address, type Hex, isAddressEqual, zeroAddress } from "viem";

/**
 * - `same`: one EOA on both chains. Nothing to pair: it signs at vote time, and the vote panel
 *   names it on Ethereum with the first vote.
 * - `paired`: each side names the other.
 * - `signing`: the Ethereum side names an Arbitrum EOA that names nobody on Arbitrum One. Votes
 *   from the Ethereum address count when the EOA signs for it for a snapshot (the vote panel's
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
  /**
   * The Arbitrum address signs with its own key (no code, or EIP-7702): not a Safe. For another
   * Ethereum address, that holds on Ethereum too.
   */
  arbitrumSigns: boolean;
  arbitrumSideOk: boolean;
  ethereumSideOk: boolean;
  status: PairingStatus;
}

/** No code, or an EIP-7702 delegation: either way the account signs with its own key. */
export function signsWithOwnKey(code: Hex | undefined): boolean {
  return !code || code === "0x" || code.toLowerCase().startsWith("0xef0100");
}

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

export type PairingMethod = "register" | "signature";

/** A signature replaces only the Arbitrum claim, never the Ethereum claim.
 * Validate the preference against the current pair, even when it came from a link. */
export function registrationPlan(
  pair: Pairing | undefined,
  wallet: Address,
  method?: PairingMethod
) {
  const steps: {
    chain: "arbitrum" | "ethereum";
    state: "now" | "later" | "done";
  }[] = [];
  const removing = pair?.ethereum === zeroAddress;
  const removed = removing && !pair.arbitrumNames;
  const canChooseMethod =
    !!pair &&
    pair.arbitrumSigns &&
    !pair.arbitrumSideOk &&
    !removing &&
    pair.arbitrum !== zeroAddress &&
    !isAddressEqual(pair.arbitrum, pair.ethereum);
  const bySignature =
    canChooseMethod &&
    (method
      ? method === "signature"
      : pair.status === "signing" && isAddressEqual(pair.ethereum, wallet));
  const sameWallet =
    !!pair &&
    pair.arbitrumSigns &&
    isAddressEqual(pair.arbitrum, wallet) &&
    isAddressEqual(pair.ethereum, wallet);
  if (pair && pair.status !== "same" && !removed) {
    const arbDone = sameWallet
      ? noneOr(pair.arbitrumNames, wallet)
      : pair.arbitrumSideOk;
    const ethDone = sameWallet
      ? noneOr(pair.ethereumNames, wallet)
      : pair.ethereumSideOk;
    if (!bySignature && (!sameWallet || !arbDone))
      steps.push({ chain: "arbitrum", state: arbDone ? "done" : "now" });
    if (!removing && (!sameWallet || !ethDone))
      steps.push({
        chain: "ethereum",
        state: ethDone ? "done" : arbDone || bySignature ? "now" : "later",
      });
  }
  return {
    steps,
    canChooseMethod,
    bySignature,
    removed,
    sameWallet,
    replaces:
      !!pair && !bySignature && !noneOr(pair.arbitrumNames, pair.ethereum),
    handover:
      !!pair &&
      !bySignature &&
      !removing &&
      isAddressEqual(pair.arbitrum, wallet) &&
      !sameWallet,
  };
}

export const REGISTRATION_PATH = "/delegates/l1-registration";

/** Open a pair on the registration page, or on the prototype when sharing simulated addresses. */
export function registrationHref(
  pair: { arbitrum?: Address; ethereum?: Address; method?: PairingMethod },
  path = REGISTRATION_PATH
): string {
  const params = new URLSearchParams();
  if (pair.arbitrum) params.set("arbitrum", pair.arbitrum);
  if (pair.ethereum) params.set("ethereum", pair.ethereum);
  if (pair.method) params.set("method", pair.method);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
