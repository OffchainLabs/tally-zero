import {
  type Abi,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Hex,
  parseAbi,
  type PublicClient,
} from "viem";
import { describe, expect, it } from "vitest";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";

import {
  checkDeployment,
  MULTICALL3,
  pinDeployment,
  type PinnedDeployment,
} from "./deployment";

const addr = (i: number) => getAddress(`0x${i.toString(16).padStart(40, "0")}`);
const GOVERNOR = addr(1);
const TOKEN_MIRROR = addr(2);
const STATE_MIRROR = addr(3);
const L1_MAPPING = addr(4);
const L2_MAPPING = addr(5);
const ROLLUP = addr(6);
const EXCLUDE = addr(7);
const L2_TOKEN = addr(8);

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
      [`${STATE_MIRROR}.l2TokenAddress`]: L2_TOKEN,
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
      l2Token: L2_TOKEN,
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

describe("checkDeployment", () => {
  const pin: PinnedDeployment = {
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
    governorDeployBlock: BigInt(0),
    l2Token: L2_TOKEN,
  };
  const chain = (noCode: string[] = []) =>
    ({
      ...l1,
      getCode: async ({ address }: { address: string }) =>
        noCode.includes(getAddress(address)) ? "0x" : "0x60016000",
    }) as unknown as PublicClient;

  it("finds nothing when the chain agrees with the pin", async () => {
    expect(await checkDeployment(chain(), pin)).toEqual([]);
  });

  it("rejects a scan floor above deployment and a noncanonical Multicall3 pin", async () => {
    const problems = await checkDeployment(chain(), {
      ...pin,
      governorDeployBlock: BigInt(123),
      multicall3: addr(0x99),
    });
    expect(problems).toContain(
      "governor already deployed before governorDeployBlock"
    );
    expect(problems).toContain(
      "multicall3 differs from the canonical deployment"
    );
  });

  it("names each address the chain disagrees with", async () => {
    const problems = await checkDeployment(chain(), {
      ...pin,
      l1DelegateMapping: addr(0x44),
      l2Token: addr(0x88),
    });
    expect(problems).toEqual([
      `l1DelegateMapping: pinned ${addr(0x44)}, chain says ${L1_MAPPING}`,
      `l2Token: pinned ${addr(0x88)}, chain says ${L2_TOKEN}`,
    ]);
  });

  it("stops at a pinned contract with no code, or the wrong chain", async () => {
    expect(
      await checkDeployment(chain([MULTICALL3]), { ...pin, l1ChainId: 1 })
    ).toEqual([
      "chain id: pinned 1, RPC is 1337",
      `multicall3: no code at ${MULTICALL3}`,
    ]);
  });

  /** The same contracts behind a JSON-RPC node, which answers other reads with `revert`. */
  const node = (revert: object) => {
    const abi: Abi = [
      ...L1ArbitrumGovernorAbi,
      ...L2StateMirrorAbi,
      ...parseAbi([
        "function stateMirror() view returns (address)",
        "function l1DelegateMapping() view returns (address)",
      ]),
    ];
    return createPublicClient({
      transport: custom(
        {
          request: async ({
            method,
            params,
          }: {
            method: string;
            params: [{ to: string; data: Hex }];
          }) => {
            if (method === "eth_chainId") return "0x539";
            if (method === "eth_getCode") return "0x60016000";
            const { functionName } = decodeFunctionData({
              abi,
              data: params[0].data,
            });
            const answer = await l1
              .readContract({ address: params[0].to, functionName } as never)
              .catch(() => undefined);
            if (!answer) throw revert;
            return encodeFunctionResult({
              abi,
              functionName,
              result: answer as never,
            });
          },
        },
        { retryCount: 0 }
      ),
    }) as unknown as PublicClient;
  };

  it.each([
    [
      "with revert data",
      { code: 3, message: "execution reverted", data: "0x" },
    ],
    ["without revert data", { code: -32000, message: "execution reverted" }],
  ])(
    "names a pinned governor or state mirror that is another contract, on a node that reverts %s",
    async (_label, revert) => {
      expect(
        await checkDeployment(node(revert), {
          ...pin,
          stateMirror: TOKEN_MIRROR,
        })
      ).toEqual([
        `stateMirror: pinned ${TOKEN_MIRROR}, chain says ${STATE_MIRROR}`,
      ]);
      expect(
        await checkDeployment(node(revert), { ...pin, governor: STATE_MIRROR })
      ).toEqual([`token() reverted at ${STATE_MIRROR}`]);
    }
  );

  it("keeps an RPC's internal error a failed read, not a disagreement", async () => {
    await expect(
      checkDeployment(node({ code: -32603, message: "internal error" }), {
        ...pin,
        governor: STATE_MIRROR,
      })
    ).rejects.toThrow();
  });
});
