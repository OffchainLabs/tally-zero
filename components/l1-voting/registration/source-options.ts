import { type Address, isAddressEqual } from "viem";

/** Keep the indexer's order, but only the live claim can label the selected source. */
export function sourceOptions(
  suggested: readonly Address[],
  selected: Address | null,
  claimedVoter: Address | null | undefined,
  wallet: Address
) {
  const sources = [...suggested];
  if (
    selected &&
    !isAddressEqual(selected, wallet) &&
    !sources.some((source) => isAddressEqual(source, selected))
  )
    sources.push(selected);

  return sources.map((source) => ({
    source,
    namesWallet:
      selected && isAddressEqual(source, selected)
        ? !!claimedVoter && isAddressEqual(claimedVoter, wallet)
        : true,
  }));
}
