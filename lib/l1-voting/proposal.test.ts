import {
  encodeFunctionData,
  getAddress,
  type Hex,
  parseAbi,
  type PublicClient,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  decodeActions,
  hashProposal,
  LOG_CHUNK,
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

/** An L1 client that serves one ProposalCreated log, as an RPC would (honest or not). */
function l1Serving(args: Record<string, unknown>) {
  return {
    getBlockNumber: async () => n(120_000),
    getContractEvents: async ({ fromBlock }: { fromBlock: bigint }) =>
      fromBlock <= n(70_000) && n(70_000) <= fromBlock + n(49_999)
        ? [
            {
              args,
              blockNumber: n(70_000),
              transactionHash: `0x${"11".repeat(32)}`,
            },
          ]
        : [],
  } as unknown as PublicClient;
}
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
    const p = await verifyProposal(l1Serving(event()), deployment, id);
    expect(p.description).toBe(content.description);
    expect(p.createdBlock).toBe(n(70_000));
  });

  it("refuses a log whose description was swapped", async () => {
    await expect(
      verifyProposal(
        l1Serving(event({ description: "# Harmless housekeeping" })),
        deployment,
        id
      )
    ).rejects.toThrow(/not genuine/);
  });

  it("refuses a log whose actions were swapped", async () => {
    await expect(
      verifyProposal(l1Serving(event({ values: [n(0)] })), deployment, id)
    ).rejects.toThrow(/not genuine/);
  });

  it("throws when no event exists", async () => {
    await expect(
      verifyProposal(l1Serving(event()), deployment, id + n(1))
    ).rejects.toThrow(/no ProposalCreated/);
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
  it("returns the newest match from the newest window that has one, and stops there", async () => {
    const query = vi.fn(async (from: bigint, to: bigint) =>
      from <= n(30_000) && n(30_000) <= to ? [n(29_000), n(30_000)] : []
    );
    expect(await scanBack({ head: n(120_000), floor: n(0) }, query)).toBe(
      n(30_000)
    );
    expect(
      query.mock.calls
        .map(([from, to]) => to - from + n(1))
        .every((size) => size <= LOG_CHUNK)
    ).toBe(true);
    expect(query).toHaveBeenCalledTimes(2); // [70_001, 120_000], then [20_001, 70_000]
  });

  it("covers every block down to the floor, and gives up there", async () => {
    const seen: bigint[] = [];
    const found = await scanBack(
      { head: n(99_999), floor: n(10) },
      async (from, to) => {
        seen.push(from, to);
        return [];
      }
    );
    expect(found).toBeUndefined();
    expect(seen).toEqual([n(50_000), n(99_999), n(10), n(49_999)]);
  });

  it("treats a negative floor as genesis", async () => {
    const query = vi.fn(async () => []);
    await scanBack({ head: n(10), floor: n(-5) }, query);
    expect(query).toHaveBeenCalledWith(n(0), n(10));
  });
});
