// Made-up chains, wallet and indexer for the /dev registration prototype. The real registration
// page runs on them unchanged: every read is answered in the browser from one state's facts, the
// way a node would answer, and the wallet sends and signs nothing.

import {
  type Address,
  BaseError,
  type Chain,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Hex,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  parseAbi,
  zeroAddress,
} from "viem";
import { arbitrum, mainnet } from "viem/chains";
import { createConfig, createConnector } from "wagmi";

import {
  l1VotingChainId,
  l2ChainId,
  localArbitrum,
  localL1,
} from "@/config/chains";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import type { ClaimRecord, l1VotingApi } from "@/lib/l1-voting/api";
import { MULTICALL3, type PinnedDeployment } from "@/lib/l1-voting/deployment";
import { tokenVotesAbi } from "@/lib/l1-voting/later-vote";
import { SAFE_ABI } from "@/lib/l1-voting/safe";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";

export type Side = "arbitrum" | "ethereum";

/** DelegateMapping.claim on chain `on`: `by` names `names`, `daysAgo` days ago (30 if unset). */
export interface Claim {
  on: Side;
  by: Address;
  names: Address;
  daysAgo?: number;
}

/** Everything the fake chains know. Anything not listed reads as on an empty chain. */
export interface ChainFacts {
  claims: Claim[];
  /** Addresses with contract code, on each chain. */
  code: Record<Side, Address[]>;
  /** Owners of simulated Safes, on networks where each has code. */
  owners: Record<Address, Address[]>;
  /** On Arbitrum One: voting power, ARB balances, and who each holder delegates its ARB to. */
  votes: Record<Address, bigint>;
  balances: Record<Address, bigint>;
  delegates: Record<Address, Address>;
  /** A chain whose RPC fails every request. */
  down?: Side;
}

/** A made-up address that starts and ends with `tag`, so its short form reads 0x5afe…5afe. */
export const fakeAddress = (tag: string) =>
  getAddress(`0x${tag}${"0".repeat(40 - 2 * tag.length)}${tag}`);

export const PROTOTYPE_DEPLOYMENT: PinnedDeployment = {
  l1ChainId: l1VotingChainId(),
  l2ChainId: l2ChainId(),
  governor: fakeAddress("90"),
  votingTokenMirror: fakeAddress("91"),
  stateMirror: fakeAddress("92"),
  rollup: fakeAddress("93"),
  excludeAddress: fakeAddress("94"),
  l1DelegateMapping: fakeAddress("d1"),
  l2DelegateMapping: fakeAddress("d2"),
  l2Token: fakeAddress("a4b"),
  multicall3: MULTICALL3,
  governorDeployBlock: BigInt(0),
};

const chainIds = {
  arbitrum: PROTOTYPE_DEPLOYMENT.l2ChainId,
  ethereum: PROTOTYPE_DEPLOYMENT.l1ChainId,
};
const chainOf = (id: number): Chain =>
  [mainnet, arbitrum, localL1, localArbitrum].find((c) => c.id === id)!;

const tokenAbi = [
  ...tokenVotesAbi,
  ...parseAbi([
    "function balanceOf(address account) view returns (uint256)",
    "function delegates(address account) view returns (address)",
  ]),
];

/** A revert, as a JSON-RPC node reports one. */
const reverted = () =>
  Object.assign(new Error("execution reverted"), { code: 3, data: "0x" });

/** An EIP-1193 request function for one chain, answering from the facts. */
export function fakeRpc(facts: ChainFacts, side: Side) {
  const d = PROTOTYPE_DEPLOYMENT;
  const mapping =
    side === "arbitrum" ? d.l2DelegateMapping : d.l1DelegateMapping;
  const hasCode = (a: Address) =>
    facts.code[side].some((c) => isAddressEqual(c, a));
  const call = (to: Address, data: Hex): Hex => {
    if (isAddressEqual(to, d.multicall3)) {
      const { functionName, args } = decodeFunctionData({
        abi: multicall3Abi,
        data,
      });
      if (functionName !== "aggregate3") throw reverted();
      const result = args[0].map(({ target, callData }) => {
        try {
          return { success: true, returnData: call(target, callData) };
        } catch {
          return { success: false, returnData: "0x" as Hex };
        }
      });
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result,
      });
    }
    if (isAddressEqual(to, mapping)) {
      const { functionName, args } = decodeFunctionData({
        abi: DelegateMappingAbi,
        data,
      });
      if (functionName !== "claimed") throw reverted();
      const claim = facts.claims.find(
        (c) => c.on === side && isAddressEqual(c.by, args[0])
      );
      return encodeFunctionResult({
        abi: DelegateMappingAbi,
        functionName,
        result: claim?.names ?? zeroAddress,
      });
    }
    if (side === "arbitrum" && isAddressEqual(to, d.l2Token)) {
      const { functionName, args } = decodeFunctionData({
        abi: tokenAbi,
        data,
      });
      const who = getAddress(args[0]);
      return functionName === "delegates"
        ? encodeFunctionResult({
            abi: tokenAbi,
            functionName,
            result: facts.delegates[who] ?? zeroAddress,
          })
        : encodeFunctionResult({
            abi: tokenAbi,
            functionName,
            result:
              (functionName === "getVotes" ? facts.votes : facts.balances)[
                who
              ] ?? BigInt(0),
          });
    }
    const owners = hasCode(to) ? facts.owners[to] : undefined;
    if (owners) {
      const { functionName } = decodeFunctionData({ abi: SAFE_ABI, data });
      return functionName === "getOwners"
        ? encodeFunctionResult({ abi: SAFE_ABI, functionName, result: owners })
        : encodeFunctionResult({
            abi: SAFE_ABI,
            functionName,
            result: BigInt(1),
          });
    }
    // A contract without the function reverts; an address with no code returns nothing.
    if (hasCode(to)) throw reverted();
    return "0x";
  };

  return async ({ method, params }: { method: string; params?: unknown }) => {
    if (facts.down === side)
      throw new Error("The prototype's RPC for this chain is down");
    const [first] = (params ?? []) as [unknown];
    switch (method) {
      case "eth_chainId":
        return numberToHex(chainIds[side]);
      case "eth_getCode":
        return hasCode(first as Address) ? "0x6080604052" : "0x";
      case "eth_call": {
        const { to, data } = first as { to: Address; data: Hex };
        return call(getAddress(to), data);
      }
      default:
        throw new Error(`The prototype has no answer for ${method}`);
    }
  };
}

/** The connected wallet: it gives its address and switches chains. It refuses everything else. */
function prototypeWallet(account: Address, initialChainId: number) {
  let chainId = initialChainId;
  const provider = {
    request: async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return numberToHex(chainId);
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [account];
      throw new BaseError("The prototype sends nothing");
    },
  };
  return createConnector((config) => ({
    id: "prototype",
    name: "Prototype wallet",
    type: "prototype",
    // @ts-expect-error -- wagmi withCapabilities conditional type not satisfiable from plain objects
    async connect() {
      return { accounts: [account], chainId };
    },
    async disconnect() {},
    async getAccounts() {
      return [account];
    },
    async getChainId() {
      return chainId;
    },
    async getProvider() {
      return provider;
    },
    async isAuthorized() {
      return true;
    },
    async switchChain({ chainId: next }: { chainId: number }) {
      chainId = next;
      config.emitter.emit("change", { chainId });
      return chainOf(next);
    },
    onAccountsChanged() {},
    onChainChanged() {},
    onDisconnect() {},
  }));
}

/** A wagmi config over the fake chains, with the fake wallet connected as `wallet` on `on`. */
export function prototypeConfig(facts: ChainFacts, wallet: Address, on: Side) {
  const transport = (side: Side) =>
    custom({ request: fakeRpc(facts, side) }, { retryCount: 0 });
  const config = createConfig({
    chains: [chainOf(chainIds.arbitrum), chainOf(chainIds.ethereum)],
    connectors: [prototypeWallet(wallet, chainIds[on])],
    transports: {
      [chainIds.arbitrum]: transport("arbitrum"),
      [chainIds.ethereum]: transport("ethereum"),
    },
    // Nothing of the prototype's wallet is kept, and no browser wallet joins it.
    storage: null,
    multiInjectedProviderDiscovery: false,
  });
  config.connectors[0]!.emitter.emit("connect", {
    accounts: [wallet],
    chainId: chainIds[on],
  });
  return config;
}

/** The indexer's answers about registrations, worked out from the same claims. */
export function fakeIndexer(
  facts: ChainFacts
): Pick<typeof l1VotingApi, "registration" | "registrations"> {
  const now = Math.floor(Date.now() / 1000);
  const record = (c: Claim): ClaimRecord & { provable: boolean } => {
    const days = c.daysAgo ?? 30;
    const n = facts.claims.indexOf(c) + 1;
    return {
      source: "prototype",
      l2Delegate: c.on === "arbitrum" ? c.by : c.names,
      l1Address: c.on === "arbitrum" ? c.names : c.by,
      assertionHash: null,
      blockNumber: n,
      timestamp: now - days * 86_400,
      txHash: numberToHex(n, { size: 32 }),
      provable: days >= ARBITRUM_CONFIRMATION_DAYS,
    };
  };
  const onArbitrum = facts.claims.filter((c) => c.on === "arbitrum");
  return {
    registrations: async () => onArbitrum.map(record),
    registration: async (delegate) => {
      const claim = onArbitrum.find((c) => isAddressEqual(c.by, delegate));
      const l2Claim = claim ? { ...record(claim), revoked: false } : null;
      return {
        delegate,
        l2Claim,
        l2ClaimProvable: l2Claim?.provable ?? null,
        confirmedL2Block: null,
        l1Claimers: facts.claims
          .filter(
            (c) => c.on === "ethereum" && isAddressEqual(c.names, delegate)
          )
          .map(record),
        registrations: [],
      };
    },
  };
}
