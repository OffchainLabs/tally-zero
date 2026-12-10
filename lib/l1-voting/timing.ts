/**
 * How long a pairing made on Arbitrum One takes to count on Ethereum. Ethereum reads Arbitrum One
 * through confirmed assertions, so a claim counts once an assertion that includes it is confirmed.
 * Source: l1-voting-tooling docs/l1-voting-system.md ("Censorship", "Voting Delay - 17 days").
 */

/** Usual days from an Arbitrum One transaction until Ethereum can use it. */
export const ARBITRUM_CONFIRMATION_DAYS = 7;
/** Worst case, if someone delays confirmation (the BoLD censorship budget adds 7 days). */
export const ARBITRUM_CONFIRMATION_WORST_DAYS = 14;
/**
 * A claim made this many days after a proposal's creation still counts for it: the L1 voting
 * delay (17 days) minus the worst case confirmation time.
 */
export const PAIRING_WINDOW_DAYS = 3;
