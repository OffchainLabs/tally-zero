import { type Address, isAddressEqual } from "viem";

/**
 * How much voting power comes from the wallet’s own ARB when the wallet delegates to
 * itself. Undefined until the token is read. The rest was delegated to it by other holders.
 */
export function selfDelegatedVotes(
  ownVotes: bigint,
  delegation: { balance: bigint; delegatesTo: Address } | undefined,
  wallet: Address
): bigint | undefined {
  if (!delegation) return undefined;
  if (!isAddressEqual(delegation.delegatesTo, wallet)) return BigInt(0);
  return delegation.balance < ownVotes ? delegation.balance : ownVotes;
}

/**
 * What the wallet votes with on Ethereum today: its own voting power when it names no Arbitrum One
 * address there, else the address it names (`source`). That counts only once the address names it
 * back on Arbitrum One, or signs for it; undefined while read.
 */
export type EthereumToday = {
  source: Address;
  own: boolean;
  votes: bigint | undefined;
  counts: boolean | undefined;
};
