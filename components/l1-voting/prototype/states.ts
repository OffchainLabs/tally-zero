// The states the /dev registration prototype can show, each as chain facts. The registration
// page works out everything else itself. Each label says which chain every claim is on: a claim on
// Ethereum is the sender's own statement, and the address it names hasn't agreed to it.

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
  name: string;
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
  {
    id: "nobody",
    name: "No claims",
    label: "Wallet A has made no claims on either chain.",
    wallet: WALLET,
    claims: [],
  },
  {
    id: "named-by-safe",
    name: "Chosen by a Safe",
    label: "On Arbitrum One, a Safe chose Wallet A to cast its votes.",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET)],
  },
  {
    id: "paired",
    name: "Paired with a Safe",
    label:
      "On Arbitrum One, the Safe chose Wallet A to vote. On Ethereum, Wallet A chose the Safe as its source of voting power.",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET), named("ethereum", WALLET, SAFE)],
  },
  {
    id: "not-named-back",
    name: "Not named back",
    label:
      "On Ethereum, Wallet A wants to use Wallet B’s voting power. On Arbitrum One, Wallet B chose Wallet C to vote instead.",
    wallet: WALLET,
    claims: [named("ethereum", WALLET, OTHER), named("arbitrum", OTHER, VOTER)],
  },
  {
    id: "signing",
    name: "Signature per vote",
    label:
      "On Ethereum, Wallet A wants to use Wallet B’s voting power. Wallet B hasn’t chosen a voting wallet on Arbitrum One, so it must sign for each proposal.",
    wallet: WALLET,
    claims: [named("ethereum", WALLET, OTHER)],
  },
  {
    id: "names-voter",
    name: "Chose Wallet C",
    label:
      "On Arbitrum One, Wallet A chose Wallet C to cast its votes on Ethereum.",
    wallet: WALLET,
    claims: [named("arbitrum", WALLET, VOTER)],
  },
  {
    id: "safe-nobody",
    name: "Safe with no claims",
    label: "The connected Safe hasn’t chosen a voting wallet on Arbitrum One.",
    wallet: SAFE,
    claims: [],
  },
  {
    id: "safe-waiting",
    name: "Chose A yesterday",
    label:
      "Yesterday on Arbitrum One, the connected Safe chose Wallet A to cast its votes.",
    wallet: SAFE,
    claims: [named("arbitrum", SAFE, WALLET, 1)],
  },
  {
    id: "contract-self",
    name: "Safe chose itself",
    label:
      "The Safe exists on both chains. On Arbitrum One, it chose its own address to vote on Ethereum.",
    wallet: SAFE_BOTH,
    on: "ethereum",
    claims: [named("arbitrum", SAFE_BOTH, SAFE_BOTH, 10)],
  },
  {
    id: "link",
    name: "Link to Wallet A",
    label:
      "You’re connected as Wallet A. On Arbitrum One, the Safe in the link chose Wallet A to cast its votes.",
    wallet: WALLET,
    claims: [named("arbitrum", SAFE, WALLET)],
    link: { arbitrum: SAFE, ethereum: WALLET },
  },
  {
    id: "link-other",
    name: "Unrelated pair",
    label:
      "You’re connected as Wallet A. The link is for a Safe and Wallet C. Neither has made a claim on either chain.",
    wallet: WALLET,
    claims: [],
    link: { arbitrum: SAFE, ethereum: VOTER },
  },
  {
    id: "named-on-ethereum",
    name: "Named on Ethereum",
    label:
      "On Ethereum, Wallet C wants to use the connected Safe’s voting power. The Safe hasn’t chosen Wallet C on Arbitrum One.",
    wallet: SAFE,
    claims: [named("ethereum", VOTER, SAFE)],
  },
  {
    id: "link-named-on-ethereum",
    name: "Link to this Safe",
    label:
      "The link is for the connected Safe and Wallet C. Only Wallet C has made a claim, naming the Safe on Ethereum.",
    wallet: SAFE,
    claims: [named("ethereum", VOTER, SAFE)],
    link: { arbitrum: SAFE, ethereum: VOTER },
  },
  {
    id: "rpc-down",
    name: "RPC unavailable",
    label: "The page can’t read claims from Arbitrum One.",
    wallet: WALLET,
    claims: [],
    down: "arbitrum",
  },
];

/** Where the connected wallet's voting power comes from: ARB it holds, or others' delegations. */
export type Holding = "held" | "delegated" | "mixed";
export const HOLDINGS: { id: Holding; label: string }[] = [
  { id: "held", label: "100M held" },
  { id: "delegated", label: "100M from others" },
  { id: "mixed", label: "80M held + 20M from others" },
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
