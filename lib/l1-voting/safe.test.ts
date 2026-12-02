import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";

import {
  approvalsIfExecutedBy,
  prevalidatedSignatures,
  safeTxTypedData,
  type SafeTxState,
} from "./safe";

const A = "0x00000000000000000000000000000000000000aa" as const;
const B = "0x00000000000000000000000000000000000000bb" as const;

describe("Safe pre-validated signatures", () => {
  it("orders owners ascending and encodes r = owner, s = 0, v = 1", () => {
    const sigs = prevalidatedSignatures([B], A);
    expect(sigs.length).toBe(2 + 2 * 65 * 2);
    expect(sigs.slice(2, 66)).toBe(`${"0".repeat(62)}aa`);
    expect(sigs.slice(130, 132)).toBe("01");
    expect(sigs.slice(132, 196)).toBe(`${"0".repeat(62)}bb`);
  });

  it("counts the executor's own approval only if it is an owner", () => {
    const state = {
      owners: [A, B],
      approvedBy: [B],
      threshold: 2,
    } as unknown as SafeTxState;
    expect(approvalsIfExecutedBy(state, A)).toBe(2);
    expect(
      approvalsIfExecutedBy(state, "0x00000000000000000000000000000000000000cc")
    ).toBe(1);
  });
});

const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
const MAPPING = getAddress("0x00000000000000000000000000000000000d0e11");
const CHAIN_ID = 42161;

const call = {
  to: MAPPING,
  data: encodeFunctionData({
    abi: parseAbi(["function claim(address l1Address)"]),
    args: ["0x00000000000000000000000000000000000000e1"],
  }),
};

// Safe's own hashing (Safe.sol getTransactionHash), independent of viem's EIP-712 helper
function safeContractTxHash(nonce: bigint): Hex {
  const DOMAIN_TYPEHASH =
    "0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218";
  const SAFE_TX_TYPEHASH =
    "0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8";
  const domainSeparator = keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, uint256, address"), [
      DOMAIN_TYPEHASH,
      BigInt(CHAIN_ID),
      SAFE,
    ])
  );
  const structHash = keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        "bytes32, address, uint256, bytes32, uint8, uint256, uint256, uint256, address, address, uint256"
      ),
      [
        SAFE_TX_TYPEHASH,
        call.to,
        BigInt(0),
        keccak256(call.data),
        0,
        BigInt(0),
        BigInt(0),
        BigInt(0),
        zeroAddress,
        zeroAddress,
        nonce,
      ]
    )
  );
  return keccak256(concatHex(["0x1901", domainSeparator, structHash]));
}

describe("SafeTx typed data", () => {
  it("hashes to the Safe contract's transaction hash", () => {
    const nonce = BigInt(7);
    const state: SafeTxState = {
      safe: SAFE,
      call,
      nonce,
      safeTxHash: safeContractTxHash(nonce),
      threshold: 2,
      owners: [],
      approvedBy: [],
    };
    expect(hashTypedData(safeTxTypedData(state, CHAIN_ID))).toBe(
      state.safeTxHash
    );
  });
});
