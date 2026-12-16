// The states the /dev registration prototype can show, each as chain facts. The page under the
// picker works out everything else itself.

import type { Address } from "viem";

import {
  type ChainFacts,
  type Claim,
  fakeAddress,
  type Side,
} from "./fake-chain";

export const WALLET = fakeAddress("a11ce");
/** A Safe on Arbitrum One, with no code on Ethereum. */
export const SAFE = fakeAddress("5afe");
/** A Safe with code on both chains. */
export const SAFE_BOTH = fakeAddress("c0de");
/** An address with its own key, holding voting power on Arbitrum One. */
export const OTHER = fakeAddress("b0b");
/** Another Ethereum wallet. */
export const VOTER = fakeAddress("e1e1");

export interface PrototypeState {
  id: string;
  label: string;
  /** The connected wallet, and the chain it's on (Arbitrum One if unset). */
  wallet: Address;
  on?: Side;
  claims: Claim[];
  /** A pair the page opens from a link (?arbitrum=…&ethereum=…). */
  link?: { arbitrum: Address; ethereum: Address };
  down?: Side;
}

const named = (on: Side, by: Address, names: Address, daysAgo?: number) => ({
  on,
  by,
  names,
  daysAgo,
});

export const STATES: PrototypeState[] = [
  { id: "nobody", label: "Names nobody", wallet: WALLET, claims: [] },
  {
    id: "named-by-safe",
    label: "A Safe named this wallet",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET)],
  },
  {
    id: "paired",
    label: "Paired with a Safe",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET), named("ethereum", WALLET, SAFE)],
  },
  {
    id: "not-named-back",
    label: "Names an address that doesn't name it back",
    wallet: WALLET,
    claims: [named("ethereum", WALLET, OTHER), named("arbitrum", OTHER, VOTER)],
  },
  {
    id: "signing",
    label: "Names an address that signs for each proposal",
    wallet: WALLET,
    claims: [named("ethereum", WALLET, OTHER)],
  },
  {
    id: "names-voter",
    label: "Named another Ethereum wallet",
    wallet: WALLET,
    claims: [named("arbitrum", WALLET, VOTER)],
  },
  {
    id: "safe-nobody",
    label: "Connected as a Safe that names nobody",
    wallet: SAFE,
    claims: [],
  },
  {
    id: "safe-waiting",
    label: "Connected as a Safe, step 1 done yesterday",
    wallet: SAFE,
    claims: [named("arbitrum", SAFE, WALLET, 1)],
  },
  {
    id: "contract-self",
    label: "A Safe on both chains pairing with its own address",
    wallet: SAFE_BOTH,
    on: "ethereum",
    claims: [named("arbitrum", SAFE_BOTH, SAFE_BOTH, 10)],
  },
  {
    id: "link",
    label: "A pair from a link",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET)],
    link: { arbitrum: SAFE, ethereum: WALLET },
  },
  {
    id: "link-other",
    label: "A link with neither side this wallet",
    wallet: WALLET,
    claims: [],
    link: { arbitrum: SAFE, ethereum: VOTER },
  },
  {
    id: "rpc-down",
    label: "Arbitrum One reads fail",
    wallet: WALLET,
    claims: [],
    down: "arbitrum",
  },
];

/** Where the connected wallet's voting power comes from: ARB it holds, or others' delegations. */
export type Holding = "held" | "delegated" | "mixed";
export const HOLDINGS: { id: Holding; label: string }[] = [
  { id: "held", label: "Holds 100M ARB" },
  { id: "delegated", label: "All 100M delegated to it by others" },
  { id: "mixed", label: "Holds 80M ARB, 20M delegated by others" },
];

const MILLION_ARB = BigInt(10) ** BigInt(24);

/** A state's chain facts, with the connected wallet's 100M of voting power split as `holding` says. */
export function factsFor(state: PrototypeState, holding: Holding): ChainFacts {
  const held =
    holding === "held" ? BigInt(100) : holding === "mixed" ? BigInt(80) : null;
  return {
    claims: state.claims,
    code: { arbitrum: [SAFE, SAFE_BOTH], ethereum: [SAFE_BOTH] },
    owners: {
      [SAFE]: [fakeAddress("0a1"), fakeAddress("0a2")],
      [SAFE_BOTH]: [fakeAddress("0a1"), fakeAddress("0a2")],
    },
    votes: {
      [SAFE]: BigInt(5) * MILLION_ARB,
      [OTHER]: BigInt(7) * MILLION_ARB,
      [state.wallet]: BigInt(100) * MILLION_ARB,
    },
    balances: held ? { [state.wallet]: held * MILLION_ARB } : {},
    delegates: held ? { [state.wallet]: state.wallet } : {},
    down: state.down,
  };
}
