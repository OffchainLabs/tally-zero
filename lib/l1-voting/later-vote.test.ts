import {
  type Address,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeErrorResult,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";

import { arraySlot, mappingSlot } from "./l2-proofs";

import {
  claimTypedData,
  ENDED_UNLOCKED,
  l1ClaimTransaction,
  type LaterVote,
  multicall3Abi,
  proofTransaction,
  readCurrentVotes,
  readLaterVote,
  voteSteps,
} from "./later-vote";

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
const DELEGATE = addr(0xd1);
const OTHER = addr(0xb2);
const ASSERTION = keccak256(toHex("assertion"));
const L2_BLOCK = BigInt(5000);
const SNAPSHOT = BigInt(90);
const deployment = {
  l1ChainId: 1,
  governor: addr(1),
  stateMirror: addr(3),
  l1DelegateMapping: addr(4),
  multicall3: addr(5),
};
const TOKEN = addr(0x70);
const L2_MAPPING = addr(0x71);
const PROPOSAL = BigInt(7);
const slotHex = (slot: bigint) => toHex(slot, { size: 32 });

const revert = (errorName: "VotesNotProven" | "L1AddressNotProven") =>
  new ContractFunctionRevertedError({
    abi: L2StateMirrorAbi,
    data: encodeErrorResult({ abi: L2StateMirrorAbi, errorName }),
    functionName: "getVotesAt",
  });

/** What the chains say; each test changes what it needs. */
let chain: {
  state: number;
  locked: boolean;
  voted: boolean;
  mappingRoot: Hex;
  provenVotes: bigint | null;
  registered: Address | null;
  claimedOnL1: Address;
  checkpoints: bigint;
  lastCheckpoint: bigint;
  l2Claim: Address | null;
  /** DelegateMapping.claimed on Arbitrum One now; undefined fails the read. */
  l2ClaimNow: Address | null | undefined;
  delegateCode: Hex;
  l2Down: boolean;
  stateReverts: boolean;
  deadline: bigint;
};

/** The delegate and voting address of the current read, so the mocks can check every target. */
let asked: { delegate: Address; l1Voter: Address };

/** The contract and arguments each Ethereum read must use. */
const l1Targets = (): Record<string, [Address, unknown[]?]> => ({
  state: [deployment.governor, [PROPOSAL]],
  proposalDeadline: [deployment.governor, [PROPOSAL]],
  proposalSnapshot: [deployment.governor, [PROPOSAL]],
  proposalSnapshotLocked: [deployment.governor, [PROPOSAL]],
  hasVoted: [deployment.governor, [PROPOSAL, asked.l1Voter]],
  getAssertionHashAt: [deployment.stateMirror, [SNAPSHOT]],
  snapshotOf: [deployment.stateMirror, [ASSERTION]],
  l2TokenAddress: [deployment.stateMirror],
  l2DelegateCheckpointsSlot: [deployment.stateMirror],
  l2DelegateMappingAddress: [deployment.stateMirror],
  l2DelegateMappingL1AddressSlot: [deployment.stateMirror],
  getVotesAt: [deployment.stateMirror, [asked.delegate, SNAPSHOT]],
  getL1AddressAt: [deployment.stateMirror, [asked.delegate, SNAPSHOT]],
  claimed: [deployment.l1DelegateMapping, [asked.l1Voter]],
});

beforeEach(() => {
  chain = {
    state: 1,
    locked: true,
    voted: false,
    mappingRoot: zeroHash,
    provenVotes: null,
    registered: null,
    claimedOnL1: zeroAddress,
    checkpoints: BigInt(2),
    lastCheckpoint: (BigInt(1000) << BigInt(32)) | BigInt(7),
    l2Claim: null,
    l2ClaimNow: null,
    delegateCode: "0x",
    l2Down: false,
    stateReverts: false,
    deadline: BigInt(200),
  };
});

const l1 = {
  getBlockNumber: vi.fn(async () => BigInt(100)),
  readContract: async ({
    address,
    functionName,
    args,
  }: {
    address: Address;
    functionName: string;
    args?: unknown[];
  }) => {
    const target = l1Targets()[functionName];
    if (!target) throw new Error(`unexpected read ${functionName}`);
    expect({ address, args }, functionName).toEqual({
      address: target[0],
      args: target[1],
    });
    switch (functionName) {
      case "state":
        if (chain.stateReverts) throw revert("VotesNotProven");
        return chain.state;
      case "proposalDeadline":
        return chain.deadline;
      case "proposalSnapshot":
        return SNAPSHOT;
      case "proposalSnapshotLocked":
        return chain.locked;
      case "hasVoted":
        return chain.voted;
      case "getAssertionHashAt":
        return ASSERTION;
      case "snapshotOf":
        return [
          true,
          keccak256(toHex("root")),
          L2_BLOCK,
          keccak256(toHex("token")),
          chain.mappingRoot,
          BigInt(1),
        ];
      case "l2TokenAddress":
        return TOKEN;
      case "l2DelegateCheckpointsSlot":
        return BigInt(8);
      case "l2DelegateMappingAddress":
        return L2_MAPPING;
      case "l2DelegateMappingL1AddressSlot":
        return BigInt(0);
      case "getVotesAt":
        if (chain.provenVotes === null) throw revert("VotesNotProven");
        return chain.provenVotes;
      case "getL1AddressAt":
        if (chain.registered === null) throw revert("L1AddressNotProven");
        return chain.registered;
      case "claimed":
        return chain.claimedOnL1;
    }
    throw new Error(`unexpected read ${functionName}`);
  },
} as unknown as PublicClient;

/** The delegate's checkpoints array on the token, and its L1 address slot on DelegateMapping. */
const votesSlot = () => mappingSlot(BigInt(8), asked.delegate);
const claimSlot = () => mappingSlot(BigInt(0), asked.delegate);

const getProof = vi.fn(
  async ({
    address,
    storageKeys,
    blockNumber,
  }: {
    address: Address;
    storageKeys: Hex[];
    blockNumber: bigint;
  }) => {
    if (chain.l2Down) throw new Error("fetch failed");
    expect(blockNumber, "proof block").toBe(L2_BLOCK);
    if (storageKeys.length === 2) {
      expect({ address, storageKeys }, "votes proof").toEqual({
        address: TOKEN,
        storageKeys: [
          slotHex(votesSlot()),
          slotHex(arraySlot(votesSlot(), chain.checkpoints - BigInt(1))),
        ],
      });
      return {
        accountProof: [],
        storageProof: [
          { key: storageKeys[0], value: chain.checkpoints, proof: ["0x01"] },
          { key: storageKeys[1], value: chain.lastCheckpoint, proof: ["0x02"] },
        ],
      };
    }
    if (storageKeys.length === 1) {
      expect({ address, storageKeys }, "claim proof").toEqual({
        address: L2_MAPPING,
        storageKeys: [slotHex(claimSlot())],
      });
      return {
        accountProof: [],
        storageProof: [
          {
            key: storageKeys[0],
            value: chain.l2Claim ? BigInt(chain.l2Claim) : BigInt(0),
            proof: ["0x03"],
          },
        ],
      };
    }
    expect({ address, storageKeys }, "account proof").toEqual({
      address: L2_MAPPING,
      storageKeys: [],
    });
    return { accountProof: ["0x04"], storageProof: [] };
  }
);
const l2 = {
  getProof,
  getStorageAt: async (read: {
    address: Address;
    slot: Hex;
    blockNumber: bigint;
  }) => {
    if (chain.l2Down) throw new Error("fetch failed");
    expect(read, "checkpoints length").toEqual({
      address: TOKEN,
      slot: slotHex(votesSlot()),
      blockNumber: L2_BLOCK,
    });
    return toHex(chain.checkpoints, { size: 32 });
  },
  getCode: async ({ address }: { address: Address }) => {
    expect(address, "delegate code").toBe(asked.delegate);
    return chain.delegateCode;
  },
  // DelegateMapping.claimed on Arbitrum One as of now: no block, unlike the proofs.
  readContract: async (read: {
    address: Address;
    functionName: string;
    args?: unknown[];
    blockNumber?: bigint;
  }) => {
    expect(
      {
        address: read.address,
        functionName: read.functionName,
        args: read.args,
        blockNumber: read.blockNumber,
      },
      "claim now"
    ).toEqual({
      address: L2_MAPPING,
      functionName: "claimed",
      args: [asked.delegate],
      blockNumber: undefined,
    });
    if (chain.l2ClaimNow === undefined) throw new Error("fetch failed");
    return chain.l2ClaimNow ?? zeroAddress;
  },
} as unknown as PublicClient;

const read = (delegate: Address = DELEGATE, l1Voter: Address = DELEGATE) => {
  asked = { delegate, l1Voter };
  return readLaterVote(
    { l1, l2, deployment },
    { proposalId: PROPOSAL, delegate, l1Voter }
  );
};

function ready(vote: LaterVote) {
  if (vote.status !== "ready")
    throw new Error(
      `blocked: ${JSON.stringify(vote.blocker, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`
    );
  return vote;
}

describe("readLaterVote: when voting can't go ahead", () => {
  it.each([
    ["Pending", { state: 0 }, "NOT_STARTED"],
    ["already voted", { voted: true }, "ALREADY_VOTED"],
    ["Defeated", { state: 3 }, "CLOSED"],
    ["Active with no first vote", { locked: false }, "NOT_LOCKED"],
  ] as const)("%s", async (_, change, code) => {
    Object.assign(chain, change);
    const vote = await read(DELEGATE, VOTER);
    expect(l1.getBlockNumber).toHaveBeenLastCalledWith({ cacheTime: 0 });
    expect(vote.status).toBe("blocked");
    expect(vote.status === "blocked" && vote.blocker.code).toBe(code);
    expect(getProof).not.toHaveBeenCalled();
  });

  it("reads an unlocked proposal whose state() reverts from its snapshot and deadline blocks", async () => {
    Object.assign(chain, { stateReverts: true, locked: false });
    expect(await read()).toMatchObject({ blocker: { code: "NOT_LOCKED" } });
    chain.deadline = BigInt(99);
    expect(await read()).toMatchObject({
      blocker: { code: "CLOSED", state: ENDED_UNLOCKED },
    });
  });

  it("keeps a state() error on a locked proposal a failed read, not an ended vote", async () => {
    // The lock proved quorum()'s inputs, so the governor's state() does not revert for it. viem
    // files an RPC's -32603 internal error as this same revert error.
    Object.assign(chain, { stateReverts: true, locked: true });
    await expect(read(DELEGATE, VOTER)).rejects.toBeInstanceOf(
      ContractFunctionRevertedError
    );
    chain.deadline = BigInt(99);
    await expect(read(DELEGATE, VOTER)).rejects.toBeInstanceOf(
      ContractFunctionRevertedError
    );
  });

  it("keeps a proof answer without the requested entries a failed Arbitrum read", async () => {
    getProof.mockImplementationOnce(async () => ({
      accountProof: [],
      storageProof: [],
    }));
    expect(await read()).toMatchObject({
      blocker: { code: "L2_UNREADABLE", l2Block: L2_BLOCK },
    });
  });

  it("refuses a delegate already registered to another L1 address for this snapshot", async () => {
    chain.registered = OTHER;
    expect(await read()).toMatchObject({
      blocker: { code: "OTHER_L1_ADDRESS", registered: OTHER },
    });
  });

  it("reports no voting power for an empty or zero checkpoint, or a proven zero", async () => {
    chain.checkpoints = BigInt(0);
    expect(await read()).toMatchObject({
      blocker: { code: "NO_VOTING_POWER", l2Block: L2_BLOCK },
    });
    chain.checkpoints = BigInt(1);
    chain.lastCheckpoint = BigInt(7);
    expect(await read()).toMatchObject({
      blocker: { code: "NO_VOTING_POWER" },
    });
    chain.provenVotes = BigInt(0);
    expect(await read()).toMatchObject({
      blocker: { code: "NO_VOTING_POWER" },
    });
  });

  it("says the Arbitrum RPC failed rather than that there is no power", async () => {
    chain.l2Down = true;
    expect(await read()).toMatchObject({
      blocker: { code: "L2_UNREADABLE", l2Block: L2_BLOCK },
    });
  });
});

describe("readLaterVote: an EOA delegate voting from its own address", () => {
  beforeEach(() => vi.clearAllMocks());

  it("proves its votes at the snapshot's Arbitrum block, signs, then claims itself on Ethereum", async () => {
    const vote = ready(await read());
    expect(vote).toMatchObject({
      snapshotBlock: SNAPSHOT,
      assertionHash: ASSERTION,
      l2Block: L2_BLOCK,
      votingPower: BigInt(1000),
      signer: DELEGATE,
      votesProven: false,
      addressProven: false,
      l1Claim: { replaces: null },
    });
    expect(vote.proofCalls).toEqual([
      {
        functionName: "proveVotes",
        args: [ASSERTION, DELEGATE, ["0x01"], ["0x02"]],
      },
    ]);
    for (const [args] of getProof.mock.calls)
      expect(args.blockNumber).toBe(L2_BLOCK);
    expect(voteSteps(vote)).toEqual(["sign", "proofs", "claim", "vote"]);
  });

  it("makes every Ethereum read at the head it returns", async () => {
    const reads = vi.spyOn(l1, "readContract");
    try {
      expect(ready(await read()).head).toBe(BigInt(100));
      expect(reads).toHaveBeenCalled();
      for (const [args] of reads.mock.calls)
        expect(args.blockNumber, String(args.functionName)).toBe(BigInt(100));
    } finally {
      reads.mockRestore();
    }
  });

  it("skips what is already proven and claimed", async () => {
    chain.provenVotes = BigInt(5);
    chain.registered = DELEGATE;
    chain.claimedOnL1 = DELEGATE;
    const vote = ready(await read());
    expect(vote).toMatchObject({
      votingPower: BigInt(5),
      proofCalls: [],
      signer: null,
      votesProven: true,
      addressProven: true,
      l1Claim: null,
    });
    expect(voteSteps(vote)).toEqual(["vote"]);
    expect(getProof).not.toHaveBeenCalled();
  });

  it("treats an EIP-7702 delegated account as an EOA that signs", async () => {
    chain.delegateCode = `0xef0100${"ab".repeat(20)}`;
    expect(ready(await read()).signer).toBe(DELEGATE);
  });

  it("names the delegate a new claim replaces", async () => {
    chain.claimedOnL1 = OTHER;
    expect(ready(await read()).l1Claim).toEqual({ replaces: OTHER });
  });
});

describe("readLaterVote: the delegate's Arbitrum One claim", () => {
  it("proves the DelegateMapping root and the claim when the claim names the voter", async () => {
    chain.l2Claim = VOTER;
    const vote = ready(await read(DELEGATE, VOTER));
    expect(vote.signer).toBeNull();
    const tx = proofTransaction(deployment, vote, DELEGATE, VOTER)!;
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    const decoded = calls.map((c) =>
      decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
    );
    expect(decoded.map((c) => c.functionName)).toEqual([
      "proveVotes",
      "proveDelegateMappingStorageRoot",
      "proveL1Address",
    ]);
    expect(decoded[2]!.args).toEqual([ASSERTION, DELEGATE, ["0x03"]]);
  });

  it("leaves out the root once it is proven", async () => {
    chain.l2Claim = VOTER;
    chain.mappingRoot = keccak256(toHex("mapping"));
    expect(
      ready(await read(DELEGATE, VOTER)).proofCalls.map((c) => c.functionName)
    ).toEqual(["proveVotes", "proveL1Address"]);
  });

  it("asks Ethereum's DelegateMapping which delegate the voting address names", async () => {
    chain.l2Claim = VOTER;
    chain.claimedOnL1 = OTHER;
    expect(ready(await read(DELEGATE, VOTER)).l1Claim).toEqual({
      replaces: OTHER,
    });
    chain.claimedOnL1 = DELEGATE;
    expect(ready(await read(DELEGATE, VOTER)).l1Claim).toBeNull();
  });

  it("has an EOA delegate sign for a separate voting address its claim doesn't name", async () => {
    for (const l2Claim of [null, OTHER]) {
      chain.l2Claim = l2Claim;
      const vote = ready(await read(DELEGATE, VOTER));
      expect(vote.signer).toBe(DELEGATE);
      expect(vote.proofCalls.map((c) => c.functionName)).toEqual([
        "proveVotes",
      ]);
    }
  });

  it("asks a separate voting address to register when its contract delegate has no claim", async () => {
    chain.delegateCode = "0x6080";
    expect(await read(DELEGATE, VOTER)).toMatchObject({
      blocker: {
        code: "NEEDS_L2_CLAIM",
        claimed: null,
        claimedNow: null,
      },
    });
  });

  it("names the address a contract delegate's claim points at when it isn't this voter", async () => {
    chain.delegateCode = "0x6080";
    chain.l2Claim = OTHER;
    chain.l2ClaimNow = OTHER;
    expect(await read(DELEGATE, VOTER)).toMatchObject({
      blocker: {
        code: "NEEDS_L2_CLAIM",
        claimed: OTHER,
        claimedNow: OTHER,
      },
    });
  });

  it("asks a contract delegate voting from its own address to register, since it can't sign", async () => {
    chain.delegateCode = "0x6080";
    expect(await read()).toMatchObject({
      blocker: {
        code: "NEEDS_L2_CLAIM",
        claimed: null,
        claimedNow: null,
        // Read before the claim, so the panel can still show it.
        votingPower: BigInt(1000),
        l2Block: L2_BLOCK,
      },
    });
  });

  it("tells a claim made after the snapshot from none", async () => {
    chain.delegateCode = "0x6080";
    chain.l2ClaimNow = VOTER;
    expect(await read(DELEGATE, VOTER)).toMatchObject({
      blocker: { code: "NEEDS_L2_CLAIM", claimed: null, claimedNow: VOTER },
    });
  });

  it("reports a failed Arbitrum read when the claim as it stands now can't be read", async () => {
    chain.delegateCode = "0x6080";
    chain.l2ClaimNow = undefined;
    expect(await read(DELEGATE, VOTER)).toMatchObject({
      blocker: {
        code: "L2_UNREADABLE",
        l2Block: L2_BLOCK,
        detail: "fetch failed",
      },
    });
  });

  it("reports what is already proven for this snapshot", async () => {
    chain.provenVotes = BigInt(5);
    chain.l2Claim = VOTER;
    expect(ready(await read(DELEGATE, VOTER))).toMatchObject({
      votesProven: true,
      addressProven: false,
      signer: null,
    });
  });
});

describe("transactions", () => {
  it("sends a single proof straight to the mirror", async () => {
    chain.registered = DELEGATE;
    const tx = proofTransaction(
      deployment,
      ready(await read()),
      DELEGATE,
      DELEGATE
    );
    expect(tx?.to).toBe(deployment.stateMirror);
    expect(
      decodeFunctionData({ abi: L2StateMirrorAbi, data: tx!.data }).functionName
    ).toBe("proveVotes");
  });

  it("bundles several proofs and the signed claim into one aggregate3 that fails as a whole", async () => {
    const vote = ready(await read());
    expect(proofTransaction(deployment, vote, DELEGATE, DELEGATE)).toBeNull();
    const signature = `0x${"11".repeat(65)}` as Hex;
    const tx = proofTransaction(
      deployment,
      vote,
      DELEGATE,
      DELEGATE,
      signature
    )!;
    expect(tx.to).toBe(deployment.multicall3);
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    const inner = args[0].map((c) => {
      expect(c.target).toBe(deployment.stateMirror);
      expect(c.allowFailure).toBe(false);
      return decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData });
    });
    expect(inner.map((c) => c.functionName)).toEqual([
      "proveVotes",
      "claimL1AddressBySig",
    ]);
    expect(inner[1]!.args).toEqual([ASSERTION, DELEGATE, DELEGATE, signature]);
  });

  it("lets only the shared DelegateMapping root fail in a bundle, since anyone may prove it first", async () => {
    chain.l2Claim = VOTER;
    const tx = proofTransaction(
      deployment,
      ready(await read(DELEGATE, VOTER)),
      DELEGATE,
      VOTER
    )!;
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    expect(
      calls.map((c) => [
        decodeFunctionData({ abi: L2StateMirrorAbi, data: c.callData })
          .functionName,
        c.allowFailure,
      ])
    ).toEqual([
      ["proveVotes", false],
      ["proveDelegateMappingStorageRoot", true],
      ["proveL1Address", false],
    ]);
  });

  it("claims the delegate on the pinned L1 DelegateMapping", () => {
    const tx = l1ClaimTransaction(deployment, DELEGATE);
    expect(tx.to).toBe(deployment.l1DelegateMapping);
    expect(
      decodeFunctionData({ abi: DelegateMappingAbi, data: tx.data })
    ).toEqual({
      functionName: "claim",
      args: [DELEGATE],
    });
  });

  it("builds the claim signature for the pinned mirror and chain", () => {
    expect(
      claimTypedData(1, deployment.stateMirror, ASSERTION, VOTER)
    ).toMatchObject({
      domain: {
        name: "L2StateMirror",
        version: "1",
        chainId: 1,
        verifyingContract: deployment.stateMirror,
      },
      primaryType: "ClaimL1Address",
      message: { assertionHash: ASSERTION, l1Address: VOTER },
    });
  });
});

describe("readCurrentVotes", () => {
  it("reads current votes directly from the verified token on Arbitrum", async () => {
    const l2Read = vi.fn(async () => BigInt(42));
    const votes = await readCurrentVotes(
      {
        l2: { readContract: l2Read } as unknown as PublicClient,
        deployment: { l2Token: TOKEN },
      },
      DELEGATE
    );
    expect(votes).toBe(BigInt(42));
    expect(l2Read).toHaveBeenCalledWith(
      expect.objectContaining({
        address: TOKEN,
        functionName: "getVotes",
        args: [DELEGATE],
      })
    );
    // Now, not at a past block.
    expect(l2Read.mock.calls[0]).not.toHaveProperty("0.blockNumber");
  });
});
