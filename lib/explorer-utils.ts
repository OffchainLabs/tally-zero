/**
 * Block explorer URL utilities
 * Centralized explorer URL generation for Ethereum, Arbitrum One, and Arbitrum Nova
 */

export type ChainId = "ethereum" | "arb1" | "nova";

const EXPLORER_BASE_URLS: Record<ChainId, string> = {
  ethereum: "https://etherscan.io",
  arb1: "https://arbiscan.io",
  nova: "https://arbitrum-nova.blockscout.com",
};

const EXPLORER_CHAINS_BY_ID: Record<number, ChainId> = {
  1: "ethereum",
  42161: "arb1",
  42170: "nova",
  // The local testnode chains (config/chains.ts) have no explorer of their
  // own. They link to the mainnet explorers, so a local setup whose state
  // mirrors real transactions can be checked there; a purely local hash 404s.
  1337: "ethereum",
  412346: "arb1",
};

/**
 * The explorer for a numeric chain id, or null for a chain without one, whose
 * hashes are shown without a link
 */
export function explorerChainForChainId(chainId: number): ChainId | null {
  return EXPLORER_CHAINS_BY_ID[chainId] ?? null;
}

/**
 * Get block explorer URL for an address
 * @param address - The Ethereum address
 * @param chain - The chain identifier (defaults to arb1)
 * @returns The full explorer URL for the address
 */
export function getAddressExplorerUrl(
  address: string,
  chain: ChainId = "arb1"
): string {
  return `${EXPLORER_BASE_URLS[chain]}/address/${address}`;
}

/**
 * Get block explorer URL for a transaction hash
 * @param hash - The transaction hash
 * @param chain - The chain identifier (defaults to arb1)
 * @returns The full explorer URL for the transaction
 */
export function getTxExplorerUrl(
  hash: string,
  chain: ChainId = "arb1"
): string {
  return `${EXPLORER_BASE_URLS[chain]}/tx/${hash}`;
}

/**
 * Get block explorer URL for a block number
 * @param blockNumber - The block number
 * @param chain - The chain identifier (defaults to arb1)
 * @param options - Set `countdown` for a block that is not mined yet; the
 *   explorer then shows its estimated-time countdown page instead of a
 *   "block not found" error
 * @returns The full explorer URL for the block
 */
export function getBlockExplorerUrl(
  blockNumber: number,
  chain: ChainId = "arb1",
  options?: { countdown?: boolean }
): string {
  return options?.countdown
    ? `${EXPLORER_BASE_URLS[chain]}/block/countdown/${blockNumber}`
    : `${EXPLORER_BASE_URLS[chain]}/block/${blockNumber}`;
}

/**
 * Get explorer name for a chain
 * @param chain - The chain identifier
 * @returns Human-readable explorer name
 */
export function getExplorerName(chain: ChainId): string {
  switch (chain) {
    case "ethereum":
      return "Etherscan";
    case "arb1":
      return "Arbiscan";
    case "nova":
      return "Nova Explorer";
  }
}
