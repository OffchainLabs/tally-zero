import { getAddress, type PublicClient } from "viem";
import { describe, expect, it } from "vitest";

import { knownDeployment, MULTICALL3, pinDeployment } from "./deployment";

const addr = (i: number) => getAddress(`0x${i.toString(16).padStart(40, "0")}`);
const GOVERNOR = addr(1);
const TOKEN_MIRROR = addr(2);
const STATE_MIRROR = addr(3);
const L1_MAPPING = addr(4);
const L2_MAPPING = addr(5);
const ROLLUP = addr(6);
const EXCLUDE = addr(7);

/** An L1 whose contracts answer the reads pinDeployment walks, by contract and function. */
const l1 = {
  getChainId: async () => 1337,
  readContract: async ({
    address,
    functionName,
  }: {
    address: string;
    functionName: string;
  }) => {
    const answers: Record<string, string> = {
      [`${GOVERNOR}.token`]: TOKEN_MIRROR,
      [`${GOVERNOR}.EXCLUDE_ADDRESS`]: EXCLUDE,
      [`${TOKEN_MIRROR}.stateMirror`]: STATE_MIRROR,
      [`${TOKEN_MIRROR}.l1DelegateMapping`]: L1_MAPPING,
      [`${STATE_MIRROR}.l2DelegateMappingAddress`]: L2_MAPPING,
      [`${STATE_MIRROR}.rollup`]: ROLLUP,
    };
    const answer = answers[`${getAddress(address)}.${functionName}`];
    if (!answer) throw new Error(`unexpected read ${address}.${functionName}`);
    return answer;
  },
} as unknown as PublicClient;

describe("pinDeployment", () => {
  it("reads the whole deployment from the governor", async () => {
    expect(
      await pinDeployment(l1, GOVERNOR, {
        l2ChainId: 412346,
        governorDeployBlock: BigInt(12),
      })
    ).toEqual({
      governor: GOVERNOR,
      votingTokenMirror: TOKEN_MIRROR,
      stateMirror: STATE_MIRROR,
      l1DelegateMapping: L1_MAPPING,
      l2DelegateMapping: L2_MAPPING,
      l1ChainId: 1337,
      l2ChainId: 412346,
      rollup: ROLLUP,
      multicall3: MULTICALL3,
      excludeAddress: EXCLUDE,
      governorDeployBlock: BigInt(12),
    });
  });

  it("takes a Multicall3 address where the chain has its own", async () => {
    const pinned = await pinDeployment(l1, GOVERNOR, {
      l2ChainId: 412346,
      governorDeployBlock: BigInt(0),
      multicall3: addr(0x99),
    });
    expect(pinned.multicall3).toBe(addr(0x99));
  });
});

describe("knownDeployment", () => {
  it("has nothing pinned for a chain without L1 voting", () => {
    expect(knownDeployment(1337)).toBeUndefined();
  });
});
