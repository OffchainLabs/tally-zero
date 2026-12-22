import { BaseError, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAccount,
  getPublicClient,
  switchChain,
  writeContract,
} from "wagmi/actions";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { tokenVotesAbi } from "@/lib/l1-voting/later-vote";
import { SAFE_ABI } from "@/lib/l1-voting/safe";

import {
  type ChainFacts,
  PROTOTYPE_DEPLOYMENT as D,
  fakeAddress,
  fakeIndexer,
  prototypeConfig,
} from "./fake-chain";

vi.mock("@/env", () => ({ env: {} }));

const WALLET = fakeAddress("a11ce");
const SAFE = fakeAddress("5afe");
const CONTRACT = fakeAddress("c0de");
const NOBODY = fakeAddress("0b0d1e");
const OWNERS = [fakeAddress("0a1"), fakeAddress("0a2")];
const FACTS: ChainFacts = {
  claims: [
    { on: "arbitrum", by: SAFE, names: WALLET, daysAgo: 1 },
    { on: "ethereum", by: WALLET, names: SAFE },
  ],
  code: { arbitrum: [SAFE, CONTRACT], ethereum: [] },
  owners: { [SAFE]: OWNERS },
  votes: { [SAFE]: BigInt(5) },
  balances: { [WALLET]: BigInt(3) },
  delegates: { [WALLET]: SAFE },
};

const clients = () => {
  const config = prototypeConfig(FACTS, WALLET, "arbitrum");
  return {
    config,
    l1: getPublicClient(config, { chainId: D.l1ChainId })!,
    l2: getPublicClient(config, { chainId: D.l2ChainId })!,
  };
};
const claimed = (client: ReturnType<typeof clients>["l1"], who: string) =>
  client.readContract({
    address:
      client.chain.id === D.l1ChainId
        ? D.l1DelegateMapping
        : D.l2DelegateMapping,
    abi: DelegateMappingAbi,
    functionName: "claimed",
    args: [who as `0x${string}`],
  });
const token = (functionName: "getVotes", who: string) =>
  ({
    address: D.l2Token,
    abi: tokenVotesAbi,
    functionName,
    args: [who as `0x${string}`],
  }) as const;

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

describe("the prototype's fake chains", () => {
  it("answers each chain's claims, and none for an address that made none", async () => {
    const { l1, l2 } = clients();
    expect(await claimed(l2, SAFE)).toBe(WALLET);
    expect(await claimed(l1, WALLET)).toBe(SAFE);
    expect(await claimed(l2, WALLET)).toBe(zeroAddress);
    expect(await claimed(l1, NOBODY)).toBe(zeroAddress);
  });

  it("answers the ARB token's reads, one by one and in a multicall", async () => {
    const { l2 } = clients();
    expect(await l2.readContract(token("getVotes", SAFE))).toBe(BigInt(5));
    expect(
      await l2.multicall({
        multicallAddress: D.multicall3,
        contracts: [token("getVotes", SAFE), token("getVotes", NOBODY)],
      })
    ).toEqual([
      { status: "success", result: BigInt(5) },
      { status: "success", result: BigInt(0) },
    ]);
  });

  it("answers code and Safe owners, and reverts getOwners on another contract", async () => {
    const { l1, l2 } = clients();
    expect(await l2.getCode({ address: SAFE })).toMatch(/^0x60/);
    expect(await l1.getCode({ address: SAFE })).toBeUndefined();
    const owners = (address: `0x${string}`) =>
      l2.readContract({ address, abi: SAFE_ABI, functionName: "getOwners" });
    expect(await owners(SAFE)).toEqual(OWNERS);
    await expect(owners(CONTRACT)).rejects.toThrow(/revert/);
    await expect(owners(NOBODY)).rejects.toThrow(/returned no data/);
  });

  it("works out the indexer's records from the claims", async () => {
    const indexer = fakeIndexer(FACTS);
    expect(await indexer.registrations()).toMatchObject([
      { l2Delegate: SAFE, l1Address: WALLET, provable: false },
    ]);
    expect(await indexer.registration(SAFE)).toMatchObject({
      l2Claim: { l1Address: WALLET, revoked: false },
      l2ClaimProvable: false,
      l1Claimers: [{ l1Address: WALLET, l2Delegate: SAFE }],
    });
    expect((await indexer.registration(WALLET)).l2Claim).toBeNull();
  });
});

describe("the prototype's wallet", () => {
  it("is connected, switches chains in place, and sends nothing", async () => {
    const { config } = clients();
    expect(getAccount(config)).toMatchObject({
      address: WALLET,
      chainId: D.l2ChainId,
      isConnected: true,
    });
    await switchChain(config, { chainId: D.l1ChainId });
    expect(getAccount(config).chainId).toBe(D.l1ChainId);
    const sent = writeContract(config, {
      address: D.l1DelegateMapping,
      abi: DelegateMappingAbi,
      functionName: "claim",
      args: [SAFE],
      chainId: D.l1ChainId,
    });
    await expect(sent).rejects.toThrow(BaseError);
    await expect(sent).rejects.toThrow(/The prototype sends nothing/);
  });
});
