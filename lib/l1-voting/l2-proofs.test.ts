import {
  type Address,
  encodeAbiParameters,
  getAddress,
  keccak256,
  type PublicClient,
  toHex,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  arraySlot,
  getCheckpointProofs,
  getStorageProof,
  mappingSlot,
  UnprovableError,
} from "./l2-proofs";

const TOKEN = getAddress("0x912ce59144191c1204e64559fe8253a0e49e6548");
const ACCOUNT = getAddress(`0x${"d1".padStart(40, "0")}`);

function l2(opts: { length: bigint; last: bigint; slot?: bigint }) {
  return {
    getStorageAt: vi.fn(async () => toHex(opts.length, { size: 32 })),
    getProof: vi.fn(async ({ storageKeys }: { storageKeys: string[] }) => ({
      accountProof: ["0xaa"],
      storageProof:
        storageKeys.length === 2
          ? [
              { key: storageKeys[0], value: opts.length, proof: ["0x01"] },
              { key: storageKeys[1], value: opts.last, proof: ["0x02"] },
            ]
          : [
              {
                key: storageKeys[0],
                value: opts.slot ?? BigInt(0),
                proof: ["0x03"],
              },
            ],
    })),
  } as unknown as PublicClient & {
    getProof: ReturnType<typeof vi.fn>;
  };
}

describe("slots", () => {
  it("match Solidity's mapping and array layout", () => {
    expect(mappingSlot(BigInt(7), ACCOUNT)).toBe(
      BigInt(
        keccak256(
          encodeAbiParameters(
            [{ type: "address" }, { type: "uint256" }],
            [ACCOUNT, BigInt(7)]
          )
        )
      )
    );
    expect(arraySlot(BigInt(7), BigInt(2))).toBe(
      BigInt(
        keccak256(encodeAbiParameters([{ type: "uint256" }], [BigInt(7)]))
      ) + BigInt(2)
    );
  });
});

describe("getCheckpointProofs", () => {
  it("proves the length slot and the last checkpoint at the given block, and decodes its value", async () => {
    const value = BigInt(1000);
    const client = l2({
      length: BigInt(3),
      last: (value << BigInt(32)) | BigInt(42),
    });
    const slot = mappingSlot(BigInt(7), ACCOUNT);
    const proofs = await getCheckpointProofs(client, TOKEN, slot, BigInt(5000));
    expect(proofs).toEqual({
      value,
      lengthProof: ["0x01"],
      lastCheckpointProof: ["0x02"],
    });
    expect(client.getProof).toHaveBeenCalledWith({
      address: TOKEN,
      storageKeys: [
        toHex(slot, { size: 32 }),
        toHex(arraySlot(slot, BigInt(2)), { size: 32 }),
      ],
      blockNumber: BigInt(5000),
    });
  });

  it("calls an empty checkpoints array unprovable", async () => {
    await expect(
      getCheckpointProofs(
        l2({ length: BigInt(0), last: BigInt(0) }),
        TOKEN,
        BigInt(1),
        BigInt(1)
      )
    ).rejects.toBeInstanceOf(UnprovableError);
  });

  it("takes no answer for the array's length as a failed read, not an empty array", async () => {
    const client = l2({ length: BigInt(3), last: BigInt(1) << BigInt(32) });
    client.getStorageAt = (async () => null) as never;
    const read = getCheckpointProofs(client, TOKEN, BigInt(1), BigInt(1));
    await expect(read).rejects.toThrow(/no value for slot/);
    await expect(read).rejects.not.toBeInstanceOf(UnprovableError);
    expect(client.getProof).not.toHaveBeenCalled();
  });

  it("calls a last checkpoint of zero votes unprovable", async () => {
    await expect(
      getCheckpointProofs(
        l2({ length: BigInt(1), last: BigInt(42) }),
        TOKEN,
        BigInt(1),
        BigInt(1)
      )
    ).rejects.toBeInstanceOf(UnprovableError);
  });
});

describe("a getProof answer without the requested entries", () => {
  // The JSON-RPC answer has one entry per requested key, each with its key
  const answering = (storageProof: unknown[]) =>
    ({
      getStorageAt: async () => toHex(3, { size: 32 }),
      getProof: async () => ({ accountProof: ["0xaa"], storageProof }),
    }) as unknown as PublicClient;
  const slot = mappingSlot(BigInt(7), ACCOUNT);
  const keys = [
    toHex(slot, { size: 32 }),
    toHex(arraySlot(slot, BigInt(2)), { size: 32 }),
  ] as const;
  const value = BigInt(1000);
  const lengthEntry = { key: keys[0], value: BigInt(3), proof: ["0x01"] };
  const lastEntry = {
    key: keys[1],
    value: (value << BigInt(32)) | BigInt(42),
    proof: ["0x02"],
  };

  it("is a failed read, not an empty slot or a zero checkpoint", async () => {
    for (const read of [
      () => getStorageProof(answering([]), TOKEN, slot, BigInt(1)),
      () =>
        getStorageProof(
          answering([{ ...lastEntry, value: BigInt(9) }]),
          TOKEN,
          slot,
          BigInt(1)
        ),
      () =>
        getCheckpointProofs(answering([lengthEntry]), TOKEN, slot, BigInt(1)),
    ]) {
      await expect(read()).rejects.toThrow(/no entry for slot/);
      await expect(read()).rejects.not.toBeInstanceOf(UnprovableError);
    }
  });

  it("matches entries to the requested keys, not their order", async () => {
    await expect(
      getCheckpointProofs(
        answering([lastEntry, lengthEntry]),
        TOKEN,
        slot,
        BigInt(1)
      )
    ).resolves.toEqual({
      value,
      lengthProof: ["0x01"],
      lastCheckpointProof: ["0x02"],
    });
  });
});

describe("getStorageProof", () => {
  it("returns a nonzero slot's value and proof", async () => {
    const claimed = BigInt(
      getAddress(`0x${"a1".padStart(40, "0")}`) as Address
    );
    await expect(
      getStorageProof(
        l2({ length: BigInt(0), last: BigInt(0), slot: claimed }),
        TOKEN,
        BigInt(9),
        BigInt(1)
      )
    ).resolves.toEqual({ value: claimed, proof: ["0x03"] });
  });

  it("calls an empty slot unprovable", async () => {
    await expect(
      getStorageProof(
        l2({ length: BigInt(0), last: BigInt(0) }),
        TOKEN,
        BigInt(9),
        BigInt(1)
      )
    ).rejects.toBeInstanceOf(UnprovableError);
  });
});
