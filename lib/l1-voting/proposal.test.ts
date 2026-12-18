import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  numberToHex,
  parseAbi,
  parseAbiParameters,
  type PublicClient,
  stringToHex,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";

import {
  decodeActions,
  hashProposal,
  ProposalNotFoundError,
  scanBack,
  verifyProposal,
} from "./proposal";

// Ported with the code from the indexer repo's l1-voting-tooling (src/proposal.test.ts,
// src/contracts/logs.test.ts).

const n = (value: number) => BigInt(value);
const addr = (i: number) => getAddress(`0x${i.toString(16).padStart(40, "0")}`);
const deployment = { governor: addr(1), governorDeployBlock: n(0) };

const ACTIONS = parseAbi([
  "function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
  "function executeCall(address target, bytes targetCallData) payable",
  "function upgrade(address proxy, address implementation)",
]);
const proxyAdmin = addr(0x1a);
const coreGovernor = addr(0x2b);
const goodImpl = addr(0x3c);
const l2Executor = addr(0x4d);
const inbox = addr(0x5e);
const upgrade = encodeFunctionData({
  abi: ACTIONS,
  functionName: "upgrade",
  args: [coreGovernor, goodImpl],
});
const execute = encodeFunctionData({
  abi: ACTIONS,
  functionName: "executeCall",
  args: [proxyAdmin, upgrade],
});
const ticket = encodeFunctionData({
  abi: ACTIONS,
  functionName: "createRetryableTicket",
  args: [l2Executor, n(0), n(1), addr(9), addr(9), n(0), n(0), execute],
});

const content = {
  targets: [inbox],
  values: [n(5)],
  calldatas: [ticket] as Hex[],
  description: "# L1-AIP: restore the core governor",
};
const id = hashProposal(
  content.targets,
  content.values,
  content.calldatas,
  content.description
);

const CREATED = n(70_000);
const SCAN = { chunk: n(50_000) };

// ProposalCreated's fields, none indexed, so all in a log's data. The description goes in as raw
// bytes, which the ABI encodes the same way as a string.
const PROPOSAL_CREATED_DATA = parseAbiParameters(
  "uint256, address, address[], uint256[], string[], bytes[], uint256, uint256, bytes"
);

/** A log's data for these args, with the description's bytes (by default its UTF-8). */
function logData(
  a: {
    proposalId: bigint;
    proposer: Hex;
    targets: readonly Hex[];
    values: readonly bigint[];
    signatures: readonly string[];
    calldatas: readonly Hex[];
    startBlock: bigint;
    endBlock: bigint;
    description: string;
  },
  description: Hex = stringToHex(a.description)
) {
  return encodeAbiParameters(PROPOSAL_CREATED_DATA, [
    a.proposalId,
    a.proposer,
    a.targets,
    a.values,
    a.signatures,
    a.calldatas,
    a.startBlock,
    a.endBlock,
    description,
  ]);
}

/** The governor's id for `content` with these description bytes, computed without hashProposal. */
const idFor = (description: Hex) =>
  BigInt(
    keccak256(
      encodeAbiParameters(
        parseAbiParameters("address[], uint256[], bytes[], bytes32"),
        [
          content.targets,
          content.values,
          content.calldatas,
          keccak256(description),
        ]
      )
    )
  );

/** viem's own client over an RPC that serves one ProposalCreated log with this data at CREATED. */
const l1Logging = (data: Hex) =>
  createPublicClient({
    transport: custom(
      {
        request: async ({ method }: { method: string }) => {
          if (method === "eth_blockNumber") return numberToHex(120_000);
          if (method === "eth_getLogs")
            return [
              {
                address: deployment.governor,
                topics: encodeEventTopics({
                  abi: L1ArbitrumGovernorAbi,
                  eventName: "ProposalCreated",
                }),
                data,
                blockNumber: numberToHex(CREATED),
                blockHash: `0x${"22".repeat(32)}`,
                transactionHash: `0x${"11".repeat(32)}`,
                transactionIndex: "0x0",
                logIndex: "0x0",
                removed: false,
              },
            ];
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  }) as unknown as PublicClient;

/**
 * An L1 client that serves one ProposalCreated log at CREATED, as an RPC would (honest or not),
 * and records every eth_getLogs range it is asked for. `heads` are the block numbers it reports,
 * one per call, the last repeated.
 */
function l1Serving(args: Record<string, unknown>, heads = [n(120_000)]) {
  const ranges: [bigint, bigint][] = [];
  const headReads: unknown[] = [];
  const governorReads: unknown[] = [];
  const client = {
    getBlockNumber: async (opts?: unknown) => {
      headReads.push(opts);
      return heads[Math.min(headReads.length, heads.length) - 1]!;
    },
    // The governor knows the id (its snapshot block is 1), unless a test swaps this out.
    readContract: async ({
      address,
      functionName,
      args,
    }: {
      address: string;
      functionName: string;
      args: unknown[];
    }) => {
      governorReads.push({ address, functionName, args });
      return 1;
    },
    getContractEvents: async ({
      fromBlock,
      toBlock,
    }: {
      fromBlock: bigint;
      toBlock: bigint;
    }) => {
      ranges.push([fromBlock, toBlock]);
      return fromBlock <= CREATED && CREATED <= toBlock
        ? [
            {
              args,
              data: logData(args as Parameters<typeof logData>[0]),
              blockNumber: CREATED,
              transactionHash: `0x${"11".repeat(32)}`,
            },
          ]
        : [];
    },
  } as unknown as PublicClient;
  return Object.assign(client, { ranges, headReads, governorReads });
}

/** viem's readContract against a node that answers every eth_call with `error`. */
const callAnswering = (error: unknown) =>
  createPublicClient({
    transport: custom(
      {
        request: async () => {
          throw error;
        },
      },
      { retryCount: 0 }
    ),
  }).readContract as PublicClient["readContract"];

// How a node answers state(id) once voting has ended on a proposal whose snapshot was never
// locked: quorum() reads the state mirror, which has no assertion at that block
const NO_CHECKPOINT_REVERT = {
  code: 3,
  message: "execution reverted",
  data: encodeErrorResult({
    abi: parseAbi(["error NoAssertionCheckpoint()"]),
    errorName: "NoAssertionCheckpoint",
  }),
};
const event = (overrides: Record<string, unknown> = {}) => ({
  proposalId: id,
  proposer: addr(7),
  ...content,
  signatures: [""],
  startBlock: n(1),
  endBlock: n(2),
  ...overrides,
});

describe("verifyProposal", () => {
  it("returns the content when it hashes to the proposal id", async () => {
    const p = await verifyProposal(l1Serving(event()), deployment, id, SCAN);
    expect(p.description).toBe(content.description);
    expect(p.createdBlock).toBe(CREATED);
  });

  it("refuses a log whose description was swapped, and doesn't call it missing", async () => {
    const verifying = verifyProposal(
      l1Serving(event({ description: "# Harmless housekeeping" })),
      deployment,
      id,
      SCAN
    );
    await expect(verifying).rejects.toThrow(/not genuine/);
    await expect(verifying).rejects.not.toBeInstanceOf(ProposalNotFoundError);
  });

  it.each([
    ["bytes that are not UTF-8", "0x48ff49"],
    ["a leading zero byte", "0x004849"],
  ] as const)(
    "accepts a description with %s, hashing the bytes the log carries",
    async (_label, description) => {
      const proposalId = idFor(description);
      const p = await verifyProposal(
        l1Logging(logData(event({ proposalId }), description)),
        deployment,
        proposalId,
        { ...SCAN, createdBlockHint: CREATED }
      );
      expect(p.proposalId).toBe(proposalId);
      expect(p.createdBlock).toBe(CREATED);
    }
  );

  it("accepts a description that looks like hex, hashing it as text", async () => {
    const description = "0x1234";
    const proposalId = idFor(stringToHex(description));
    const p = await verifyProposal(
      l1Serving(event({ proposalId, description })),
      deployment,
      proposalId,
      SCAN
    );
    expect(p.description).toBe(description);
    expect(
      hashProposal(
        content.targets,
        content.values,
        content.calldatas,
        description
      )
    ).toBe(proposalId);
  });

  it("refuses a log whose actions were swapped", async () => {
    await expect(
      verifyProposal(l1Serving(event({ values: [n(0)] })), deployment, id, SCAN)
    ).rejects.toThrow(/not genuine/);
  });

  it("refuses a swapped log found at the hinted block too", async () => {
    await expect(
      verifyProposal(
        l1Serving(event({ description: "# Harmless housekeeping" })),
        deployment,
        id,
        { ...SCAN, createdBlockHint: CREATED }
      )
    ).rejects.toThrow(/not genuine/);
  });

  it("throws when no event exists", async () => {
    const miss = verifyProposal(
      l1Serving(event()),
      deployment,
      id + n(1),
      SCAN
    );
    await expect(miss).rejects.toThrow(/no ProposalCreated/);
    await expect(miss).rejects.toBeInstanceOf(ProposalNotFoundError);
  });

  it("ends as not found without a scan when the governor has no proposal with the id", async () => {
    for (const createdBlockHint of [undefined, CREATED - n(5)]) {
      const l1 = l1Serving(event());
      // proposalSnapshot(id) is 0 for an id the governor does not know
      l1.readContract = (async () => n(0)) as PublicClient["readContract"];
      const miss = verifyProposal(l1, deployment, id + n(1), {
        chunk: n(1_000),
        createdBlockHint,
      });
      await expect(miss).rejects.toBeInstanceOf(ProposalNotFoundError);
      await expect(miss).rejects.toMatchObject({ hintAboveHead: false });
      // Only the hinted block, if any, was read
      expect(l1.ranges).toEqual(
        createdBlockHint === undefined
          ? []
          : [[createdBlockHint, createdBlockHint]]
      );
    }
  });

  it.each([
    ["an unreachable RPC", new Error("fetch failed"), /fetch failed/],
    [
      "a rate limit",
      { code: -32005, message: "project ID request rate exceeded" },
      /rate exceeded/,
    ],
    [
      "an internal error",
      { code: -32603, message: "internal error" },
      /internal error/,
    ],
  ])(
    "keeps a governor read that failed on %s an error, not a missing proposal",
    async (_label, failure, message) => {
      const l1 = l1Serving(event());
      l1.readContract = callAnswering(failure);
      const read = verifyProposal(l1, deployment, id, { chunk: n(1_000) });
      await expect(read).rejects.toThrow(message);
      await expect(read).rejects.not.toBeInstanceOf(ProposalNotFoundError);
    }
  );

  it("finds a proposal whose state(id) reverts", async () => {
    const l1 = l1Serving(event());
    const reverting = callAnswering(NO_CHECKPOINT_REVERT);
    l1.readContract = (async (args: { functionName: string }) =>
      args.functionName === "state"
        ? reverting(args as never)
        : n(60_000)) as PublicClient["readContract"];
    const p = await verifyProposal(l1, deployment, id, { chunk: n(50_000) });
    expect(p.createdBlock).toBe(CREATED);
  });

  it("uses the governor schedule to locate a creation event without a full scan", async () => {
    const l1 = l1Serving(event());
    l1.readContract = (async ({ functionName }: { functionName: string }) =>
      functionName === "proposalDeadline"
        ? CREATED + n(2)
        : n(1)) as PublicClient["readContract"];
    const result = await verifyProposal(l1, deployment, id, { chunk: n(100) });
    expect(result.createdBlock).toBe(CREATED);
    expect(l1.ranges).toEqual([[CREATED, CREATED]]);
  });

  it("asks the governor about the id only when the hinted block misses", async () => {
    const hit = l1Serving(event());
    await verifyProposal(hit, deployment, id, {
      chunk: n(1_000),
      createdBlockHint: CREATED,
    });
    expect(hit.governorReads).toEqual([]);

    const miss = l1Serving(event());
    await verifyProposal(miss, deployment, id, {
      chunk: n(50_000),
      createdBlockHint: CREATED + n(5),
    });
    expect(miss.governorReads.slice(0, 1)).toEqual([
      {
        address: deployment.governor,
        functionName: "proposalSnapshot",
        args: [id],
      },
    ]);
  });

  it("reads the head again when the hint is above it, then reads only the hinted block", async () => {
    const l1 = l1Serving(event(), [CREATED - n(1), CREATED]);
    const p = await verifyProposal(l1, deployment, id, {
      chunk: n(1_000),
      createdBlockHint: CREATED,
    });
    expect(p.createdBlock).toBe(CREATED);
    expect(l1.headReads).toEqual([undefined, { cacheTime: 0 }]);
    expect(l1.ranges).toEqual([[CREATED, CREATED]]);
  });

  it("marks a miss as retryable only when the hint stayed above the head", async () => {
    const above = verifyProposal(
      l1Serving(event(), [CREATED - n(1)]),
      deployment,
      id,
      { chunk: n(1_000), createdBlockHint: CREATED }
    );
    await expect(above).rejects.toBeInstanceOf(ProposalNotFoundError);
    await expect(above).rejects.toMatchObject({ hintAboveHead: true });

    for (const createdBlockHint of [undefined, CREATED - n(5)]) {
      const miss = verifyProposal(l1Serving(event()), deployment, id + n(1), {
        chunk: n(50_000),
        createdBlockHint,
      });
      await expect(miss).rejects.toMatchObject({ hintAboveHead: false });
    }
  });

  it("with a retry to come, ends an attempt whose hint stayed above the head without a scan", async () => {
    const l1 = l1Serving(event(), [CREATED - n(1)]);
    const miss = verifyProposal(l1, deployment, id, {
      chunk: n(1_000),
      createdBlockHint: CREATED,
      willRetry: true,
    });
    await expect(miss).rejects.toBeInstanceOf(ProposalNotFoundError);
    await expect(miss).rejects.toMatchObject({ hintAboveHead: true });
    expect(l1.ranges).toEqual([]);
    expect(l1.governorReads).toEqual([]);
  });

  it("scans as before when the hint is at or below the head, or on the last attempt", async () => {
    // A hint that misses below the head, with a retry to come
    const below = l1Serving(event());
    const p = await verifyProposal(below, deployment, id, {
      chunk: n(50_000),
      createdBlockHint: CREATED + n(5),
      willRetry: true,
    });
    expect(p.createdBlock).toBe(CREATED);

    // A wrong hint far above the head, on the last attempt
    const last = l1Serving(event());
    const q = await verifyProposal(last, deployment, id, {
      chunk: n(50_000),
      createdBlockHint: n(500_000),
      willRetry: false,
    });
    expect(q.createdBlock).toBe(CREATED);
  });

  it("reads the head once when the hint is at or below it", async () => {
    const l1 = l1Serving(event());
    await verifyProposal(l1, deployment, id, {
      chunk: n(1_000),
      createdBlockHint: CREATED,
    });
    expect(l1.headReads).toHaveLength(1);
  });

  it("stops scanning once the signal is aborted", async () => {
    const controller = new AbortController();
    const l1 = l1Serving(event());
    const read = l1.getContractEvents.bind(l1);
    l1.getContractEvents = (async (...a: Parameters<typeof read>) => {
      controller.abort();
      return read(...a);
    }) as typeof read;
    await expect(
      verifyProposal(l1, deployment, id + n(1), {
        chunk: n(1_000),
        signal: controller.signal,
      })
    ).rejects.toThrow(/abort/i);
    expect(l1.ranges).toHaveLength(1);
  });

  it("resumes a failed scan below the settled windows it already read, and reads the newest blocks again", async () => {
    const l1 = l1Serving(event());
    const serve = l1.getContractEvents.bind(l1);
    let failures = 1;
    l1.getContractEvents = (async (...a: Parameters<typeof serve>) => {
      if (a[0]?.fromBlock === n(100_001) && failures-- > 0)
        throw new Error("HTTP request failed.");
      return serve(...a);
    }) as typeof serve;
    const scan = { chunk: n(1_000) };

    await expect(verifyProposal(l1, deployment, id, scan)).rejects.toThrow(
      "HTTP request failed."
    );
    const first = l1.ranges.length;
    expect(l1.ranges.at(-1)).toEqual([n(101_001), n(102_000)]);

    const p = await verifyProposal(l1, deployment, id, scan);
    expect(p.createdBlock).toBe(CREATED);
    const retry = l1.ranges.slice(first);
    // Blocks near the head again, then on from the window that failed
    expect(retry.slice(0, 2)).toEqual([
      [n(119_937), n(120_000)],
      [n(100_001), n(101_000)],
    ]);
    expect(
      retry.some(([from, to]) => from <= n(119_936) && to >= n(101_001))
    ).toBe(false);
    expect(retry.at(-1)).toEqual([n(69_001), n(70_000)]);

    // A finished check leaves nothing to resume: the next one scans from the head.
    const done = l1.ranges.length;
    await verifyProposal(l1, deployment, id, scan);
    expect(l1.ranges[done]).toEqual([n(119_001), n(120_000)]);
  });

  it("reads only the hinted block when the event is there", async () => {
    const l1 = l1Serving(event());
    const p = await verifyProposal(l1, deployment, id, {
      chunk: n(1_000),
      createdBlockHint: CREATED,
    });
    expect(p.createdBlock).toBe(CREATED);
    expect(l1.ranges).toEqual([[CREATED, CREATED]]);
  });

  it("scans in the given range size when the hint misses", async () => {
    const l1 = l1Serving(event());
    const p = await verifyProposal(l1, deployment, id, {
      chunk: n(10_000),
      createdBlockHint: CREATED + n(5),
    });
    expect(p.createdBlock).toBe(CREATED);
    expect(l1.ranges[0]).toEqual([CREATED + n(5), CREATED + n(5)]);
    const scanned = l1.ranges.slice(1);
    expect(scanned[0]).toEqual([n(110_001), n(120_000)]);
    expect(scanned.every(([from, to]) => to - from + n(1) <= n(10_000))).toBe(
      true
    );
    expect(scanned.at(-1)).toEqual([n(60_001), n(70_000)]);
  });

  it("ignores a hint past the head or before the governor existed", async () => {
    for (const hint of [n(500_000), n(5)]) {
      const l1 = l1Serving(event());
      await verifyProposal(
        l1,
        { ...deployment, governorDeployBlock: n(10) },
        id,
        { chunk: n(50_000), createdBlockHint: hint }
      );
      expect(l1.ranges[0]).toEqual([n(70_001), n(120_000)]);
    }
  });
});

describe("decodeActions", () => {
  it("follows a retryable through the executor to the proxy upgrade", () => {
    const [action] = decodeActions(content);
    expect(action?.functionName).toBe("createRetryableTicket");
    expect(action?.inner?.target).toBe(l2Executor);
    expect(action?.inner?.functionName).toBe("executeCall");
    expect(action?.inner?.inner?.target).toBe(proxyAdmin);
    expect(action?.inner?.inner?.functionName).toBe("upgrade");
    expect(action?.inner?.inner?.args).toEqual([coreGovernor, goodImpl]);
  });

  it("leaves unknown calldata raw", () => {
    const [action] = decodeActions({
      targets: [addr(1)],
      values: [n(0)],
      calldatas: ["0xdeadbeef"],
    });
    expect(action?.functionName).toBeUndefined();
    expect(action?.data).toBe("0xdeadbeef");
  });
});

describe("scanBack", () => {
  const CHUNK = n(50_000);

  it("returns the newest match from the newest window that has one, and stops there", async () => {
    const query = vi.fn(async (from: bigint, to: bigint) =>
      from <= n(30_000) && n(30_000) <= to ? [n(29_000), n(30_000)] : []
    );
    expect(
      await scanBack({ head: n(120_000), floor: n(0) }, CHUNK, query)
    ).toBe(n(30_000));
    expect(
      query.mock.calls
        .map(([from, to]) => to - from + n(1))
        .every((size) => size <= CHUNK)
    ).toBe(true);
    expect(query).toHaveBeenCalledTimes(2); // [70_001, 120_000], then [20_001, 70_000]
  });

  it("covers every block down to the floor, and gives up there", async () => {
    const seen: bigint[] = [];
    const found = await scanBack(
      { head: n(99_999), floor: n(10) },
      CHUNK,
      async (from: bigint, to: bigint) => {
        seen.push(from, to);
        return [];
      }
    );
    expect(found).toBeUndefined();
    expect(seen).toEqual([n(50_000), n(99_999), n(10), n(49_999)]);
  });

  it("uses the window size it is given", async () => {
    const seen: [bigint, bigint][] = [];
    await scanBack(
      { head: n(2_499), floor: n(0) },
      n(1_000),
      async (from: bigint, to: bigint) => {
        seen.push([from, to]);
        return [];
      }
    );
    expect(seen).toEqual([
      [n(1_500), n(2_499)],
      [n(500), n(1_499)],
      [n(0), n(499)],
    ]);
  });
});
