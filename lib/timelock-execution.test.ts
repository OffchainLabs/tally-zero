import {
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import { describe, expect, it, vi } from "vitest";

import { ADDRESSES } from "@gzeoneth/gov-tracker";

import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";

import {
  encodeTimelockExecution,
  findKnownSalt,
  hasRetryableCalls,
  isKnownTimelock,
  matchEntryPoint,
  timelockExecutionValue,
  ZERO_BYTES32,
  type ExecutionValueClient,
  type TimelockExecution,
} from "./timelock-execution";

const TIMELOCK = "0x0000000000000000000000000000000000000Ae1";
const TARGET = getAddress("0x00000000000000000000000000000000000000a1");
const OTHER = getAddress("0x00000000000000000000000000000000000000b2");
const MAGIC = "0xa723C008e76E379c55599D2E4d93879BeaFDa79C";
const INBOX = "0x4Dbd4fc535Ac27206064B68FfCf827b0A60BAB3f";
const SALT = `0x${"22".repeat(32)}` as Hex;
const PREDECESSOR = ZERO_BYTES32 as Hex;
// The one timelock that turns a call to the magic address into a ticket
const CORE_L1 = {
  timelockAddress: ADDRESSES.L1_TIMELOCK,
  chainId: mainnet.id,
};

const TIMELOCK_ABI = parseAbi([
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);

// The ids as OpenZeppelin's TimelockController computes them
function singleId(target: string, value: bigint, data: Hex, salt: Hex) {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, uint256, bytes, bytes32, bytes32"),
      [target as Hex, value, data, PREDECESSOR, salt]
    )
  );
}

function batchId(targets: string[], values: bigint[], datas: Hex[], salt: Hex) {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
      [targets as Hex[], values, datas, PREDECESSOR, salt]
    )
  );
}

function execution(
  overrides: Partial<TimelockExecution> = {}
): TimelockExecution {
  return {
    operationId: singleId(TARGET, BigInt(5), "0x1234", SALT),
    timelockAddress: TIMELOCK,
    calls: [{ target: TARGET, value: "5", data: "0x1234" }],
    predecessor: PREDECESSOR,
    salt: SALT,
    ...overrides,
  };
}

describe("matchEntryPoint", () => {
  it("recognizes a single call scheduled with schedule", () => {
    expect(matchEntryPoint(execution(), SALT)).toBe("execute");
  });

  it("recognizes a single call a governor scheduled as a batch", () => {
    const op = execution({
      operationId: batchId([TARGET], [BigInt(5)], ["0x1234"], SALT),
    });
    expect(matchEntryPoint(op, SALT)).toBe("executeBatch");
  });

  it("recognizes a batch", () => {
    const op = execution({
      operationId: batchId(
        [TARGET, OTHER],
        [BigInt(5), BigInt(0)],
        ["0x1234", "0x"],
        SALT
      ),
      calls: [
        { target: TARGET, value: "5", data: "0x1234" },
        { target: OTHER, value: "0", data: "0x" },
      ],
    });
    expect(matchEntryPoint(op, SALT)).toBe("executeBatch");
  });

  it("rejects the wrong salt", () => {
    expect(matchEntryPoint(execution(), ZERO_BYTES32)).toBeNull();
  });
});

describe("findKnownSalt", () => {
  it("uses the known salt when it matches", () => {
    expect(findKnownSalt(execution())).toEqual({
      salt: SALT,
      entryPoint: "execute",
    });
  });

  it("falls back to the zero salt", () => {
    const op = execution({
      operationId: singleId(TARGET, BigInt(5), "0x1234", ZERO_BYTES32 as Hex),
      salt: SALT,
    });
    expect(findKnownSalt(op)?.salt).toBe(ZERO_BYTES32);
    expect(findKnownSalt({ ...op, salt: null })?.salt).toBe(ZERO_BYTES32);
  });

  it("finds nothing when neither salt matches", () => {
    expect(findKnownSalt(execution({ salt: null }))).toBeNull();
  });
});

describe("encodeTimelockExecution", () => {
  it("encodes execute for a single call", () => {
    const { to, data } = encodeTimelockExecution(execution(), SALT, "execute");
    expect(to.toLowerCase()).toBe(TIMELOCK.toLowerCase());
    const decoded = decodeFunctionData({ abi: TIMELOCK_ABI, data });
    expect(decoded.functionName).toBe("execute");
    expect(decoded.args).toEqual([
      TARGET,
      BigInt(5),
      "0x1234",
      PREDECESSOR,
      SALT,
    ]);
  });

  it("encodes executeBatch for a batch", () => {
    const op = execution({
      calls: [
        { target: TARGET, value: "5", data: "0x1234" },
        { target: OTHER, value: "0", data: "0x" },
      ],
    });
    const { data } = encodeTimelockExecution(op, SALT, "executeBatch");
    const decoded = decodeFunctionData({ abi: TIMELOCK_ABI, data });
    expect(decoded.functionName).toBe("executeBatch");
    expect(decoded.args).toEqual([
      [TARGET, OTHER],
      [BigInt(5), BigInt(0)],
      ["0x1234", "0x"],
      PREDECESSOR,
      SALT,
    ]);
  });
});

describe("hasRetryableCalls", () => {
  const withTarget = (
    target: string,
    on: Pick<TimelockExecution, "timelockAddress" | "chainId"> = CORE_L1
  ): TimelockExecution => ({
    operationId: ZERO_BYTES32,
    calls: [{ target, value: "0", data: "0x" }],
    predecessor: PREDECESSOR,
    ...on,
  });

  it("recognizes the magic address in any letter case", () => {
    expect(hasRetryableCalls(withTarget(MAGIC.toLowerCase()))).toBe(true);
    expect(hasRetryableCalls(withTarget(TARGET))).toBe(false);
  });

  it("treats a target that is not an address as an ordinary call", () => {
    expect(hasRetryableCalls(withTarget("0x1234"))).toBe(false);
  });

  it.each([
    ["an L2 timelock", ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK, ARBITRUM_CHAIN_ID],
    ["another timelock on Ethereum", TIMELOCK, mainnet.id],
    [
      "the Core L1 timelock's address on Arbitrum",
      ADDRESSES.L1_TIMELOCK,
      ARBITRUM_CHAIN_ID,
    ],
    ["an operation that names no chain", ADDRESSES.L1_TIMELOCK, undefined],
  ])(
    "creates no ticket from the magic address on %s",
    (_label, timelockAddress, chainId) => {
      expect(
        hasRetryableCalls(withTarget(MAGIC, { timelockAddress, chainId }))
      ).toBe(false);
    }
  );
});

describe("isKnownTimelock", () => {
  it("knows each governance timelock on its own chain", () => {
    expect(isKnownTimelock(ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK, 42161)).toBe(
      true
    );
    expect(
      isKnownTimelock(ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK, 42161)
    ).toBe(true);
    expect(isKnownTimelock(ADDRESSES.L1_TIMELOCK, 1)).toBe(true);
  });

  it("does not know a timelock on another chain", () => {
    expect(isKnownTimelock(ADDRESSES.L1_TIMELOCK, 42161)).toBe(false);
    expect(isKnownTimelock(ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK, 1)).toBe(
      false
    );
    expect(
      isKnownTimelock(ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK, 412346)
    ).toBe(false);
  });

  it("does not know any other address", () => {
    expect(isKnownTimelock(TIMELOCK, 42161)).toBe(false);
    expect(isKnownTimelock(TIMELOCK, 1)).toBe(false);
  });

  it("also knows the governor's timelock it is given, on its own chain only", () => {
    const governorTimelock = { address: TIMELOCK, chainId: 1 };
    expect(isKnownTimelock(TIMELOCK.toLowerCase(), 1, governorTimelock)).toBe(
      true
    );
    expect(isKnownTimelock(TIMELOCK, 42161, governorTimelock)).toBe(false);
    expect(isKnownTimelock(ADDRESSES.L1_TIMELOCK, 1, governorTimelock)).toBe(
      true
    );
    expect(isKnownTimelock(OTHER, 1, governorTimelock)).toBe(false);
  });

  it("ignores letter case", () => {
    expect(isKnownTimelock(ADDRESSES.L1_TIMELOCK.toLowerCase(), 1)).toBe(true);
    expect(
      isKnownTimelock(
        `0x${ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK.slice(2).toUpperCase()}`,
        42161
      )
    ).toBe(true);
  });
});

describe("timelockExecutionValue", () => {
  function client(
    fee: bigint,
    balance = BigInt(0)
  ): ExecutionValueClient & {
    readContract: ReturnType<typeof vi.fn>;
    getBalance: ReturnType<typeof vi.fn>;
  } {
    return {
      getGasPrice: vi.fn(async () => BigInt(7)),
      readContract: vi.fn(async () => fee),
      getBalance: vi.fn(async () => balance),
    };
  }

  const plainCall = (value: string) =>
    execution({ calls: [{ target: TARGET, value, data: "0x" }] });

  it("sends nothing when the timelock's balance covers the calls", async () => {
    const c = client(BigInt(0), BigInt(10));
    expect(await timelockExecutionValue(plainCall("5"), c)).toBe(BigInt(0));
    expect(c.getBalance).toHaveBeenCalledWith({ address: TIMELOCK });
  });

  it("sends the full value from an empty timelock", async () => {
    const c = client(BigInt(0), BigInt(0));
    expect(await timelockExecutionValue(plainCall("5"), c)).toBe(BigInt(5));
  });

  it("sends the part a partly funded timelock lacks", async () => {
    const c = client(BigInt(0), BigInt(2));
    expect(await timelockExecutionValue(plainCall("5"), c)).toBe(BigInt(3));
  });

  it("reads no balance when the calls carry no value", async () => {
    const c = client(BigInt(0), BigInt(10));
    expect(await timelockExecutionValue(plainCall("0"), c)).toBe(BigInt(0));
    expect(c.getBalance).not.toHaveBeenCalled();
  });

  it("sends the scheduled values when no call creates a retryable", async () => {
    const c = client(BigInt(0));
    const op = execution({
      calls: [
        { target: TARGET, value: "5", data: "0x" },
        { target: OTHER, value: "3", data: "0x" },
      ],
    });
    expect(await timelockExecutionValue(op, c)).toBe(BigInt(8));
    expect(c.readContract).not.toHaveBeenCalled();
  });

  it("prices a retryable call at twice the submission fee plus L2 gas and value", async () => {
    const innerData = "0xdeadbeef" as Hex;
    const retryable = encodeAbiParameters(
      parseAbiParameters("address, address, uint256, uint256, uint256, bytes"),
      [INBOX, TARGET, BigInt(11), BigInt(100), BigInt(3), innerData]
    );
    const c = client(BigInt(1000));
    const op = execution({
      ...CORE_L1,
      calls: [
        { target: MAGIC, value: "0", data: retryable },
        { target: OTHER, value: "4", data: "0x" },
      ],
    });

    // 2 * 1000 + 100 * 3 + 11, plus the plain call's 4
    expect(await timelockExecutionValue(op, c)).toBe(BigInt(2315));
    // The same price, less what the timelock already holds
    expect(
      await timelockExecutionValue(op, client(BigInt(1000), BigInt(15)))
    ).toBe(BigInt(2300));
    expect(c.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: INBOX,
        functionName: "calculateRetryableSubmissionFee",
        args: [BigInt(4), BigInt(7)],
      })
    );
  });

  it("refuses to price a retryable through an inbox it does not know", async () => {
    const UNKNOWN_INBOX = getAddress(
      "0x000000000000000000000000000000000000bad1"
    );
    const retryable = encodeAbiParameters(
      parseAbiParameters("address, address, uint256, uint256, uint256, bytes"),
      [UNKNOWN_INBOX, TARGET, BigInt(11), BigInt(100), BigInt(3), "0x"]
    );
    const c = client(BigInt(1000));
    const op = execution({
      ...CORE_L1,
      calls: [{ target: MAGIC, value: "0", data: retryable }],
    });

    await expect(timelockExecutionValue(op, c)).rejects.toThrow(/inbox/i);
    expect(c.readContract).not.toHaveBeenCalled();
  });

  it("prices a magic-address call on any other timelock at its scheduled value", async () => {
    const retryable = encodeAbiParameters(
      parseAbiParameters("address, address, uint256, uint256, uint256, bytes"),
      [INBOX, TARGET, BigInt(11), BigInt(100), BigInt(3), "0x"]
    );
    const c = client(BigInt(1000));
    const op = execution({
      timelockAddress: TIMELOCK,
      chainId: mainnet.id,
      calls: [{ target: MAGIC, value: "6", data: retryable }],
    });

    // A plain ArbitrumTimelock sends the 6 wei to the magic address and
    // creates no ticket, so nothing is read from an inbox.
    expect(await timelockExecutionValue(op, c)).toBe(BigInt(6));
    expect(c.getGasPrice).not.toHaveBeenCalled();
    expect(c.readContract).not.toHaveBeenCalled();
  });
});
