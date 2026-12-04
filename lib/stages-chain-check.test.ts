import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import type {
  IndexerProposalStage,
  IndexerProposalStages,
} from "@/lib/tally-data/types";
import type { ProposalStage } from "@/types/proposal-stage";

import {
  compareL1Stages,
  compareWithTrace,
  l1OperationFromCreation,
  lastingMismatches,
  nextIndexerReadAt,
  type L1ChainFacts,
} from "./stages-chain-check";

const GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const TARGET = "0x0000000000000000000000000000000000000001";
const TX = `0x${"ab".repeat(32)}`;
const OPERATION_ID = `0x${"11".repeat(32)}` as Hex;

function stage(
  overrides: Partial<IndexerProposalStage> & Pick<IndexerProposalStage, "type">
): IndexerProposalStage {
  return {
    status: "COMPLETED",
    chain: "ethereum",
    startedAt: null,
    completedAt: null,
    etaAt: null,
    txHash: null,
    detail: null,
    ...overrides,
  };
}

function response(stages: IndexerProposalStage[]): IndexerProposalStages {
  return {
    proposalId: "42",
    governorAddress: GOVERNOR.toLowerCase(),
    governorType: "L1_VOTING",
    executionPhase: null,
    executionCancelled: false,
    stages,
  };
}

const VOTING = stage({
  type: "VOTING_ACTIVE",
  status: "PENDING",
  detail: {
    result: "ACTIVE",
    forVotes: "300",
    againstVotes: "100",
    abstainVotes: "0",
    quorum: "250",
    startBlock: "150",
    endBlock: "400",
    snapshotLocked: true,
  },
});

const ACTIVE_ON_CHAIN: L1ChainFacts = {
  state: "Active",
  quorum: BigInt(250),
  snapshotBlock: BigInt(150),
  deadlineBlock: BigInt(400),
  snapshotLocked: true,
};

describe("compareL1Stages", () => {
  it("finds nothing when every field agrees", () => {
    expect(compareL1Stages(response([VOTING]), ACTIVE_ON_CHAIN)).toEqual([]);
  });

  it("skips what the chain has not answered yet", () => {
    expect(compareL1Stages(response([VOTING]), {})).toEqual([]);
  });

  it("lists every voting field that differs", () => {
    const mismatches = compareL1Stages(response([VOTING]), {
      ...ACTIVE_ON_CHAIN,
      quorum: BigInt(251),
      deadlineBlock: BigInt(450),
      snapshotLocked: false,
    });
    expect(mismatches).toEqual([
      {
        stage: "VOTING_ACTIVE",
        field: "quorum",
        indexer: "250",
        chain: "251",
      },
      {
        stage: "VOTING_ACTIVE",
        field: "endBlock",
        indexer: "400",
        chain: "450",
      },
      {
        stage: "VOTING_ACTIVE",
        field: "snapshotLocked",
        indexer: "true",
        chain: "false",
      },
    ]);
  });

  it("leaves the vote counts to the Voters tab", () => {
    // The indexed counts differ from anything the governor holds, and nothing
    // in the chain facts carries votes, so nothing is reported.
    const voting = stage({
      type: "VOTING_ACTIVE",
      status: "PENDING",
      detail: { ...VOTING.detail, forVotes: "1", againstVotes: "2" },
    });
    expect(compareL1Stages(response([voting]), ACTIVE_ON_CHAIN)).toEqual([]);
  });

  it("flags a voting status or state the governor does not report", () => {
    const mismatches = compareL1Stages(response([VOTING]), {
      ...ACTIVE_ON_CHAIN,
      state: "Succeeded",
    });
    expect(mismatches.map((m) => m.field)).toEqual(["status", "state"]);
  });

  it("accepts a completed vote on a proposal canceled after queueing", () => {
    const voting = stage({ type: "VOTING_ACTIVE", status: "COMPLETED" });
    expect(compareL1Stages(response([voting]), { state: "Canceled" })).toEqual(
      []
    );
  });

  it("checks the queued stage against the governor's state", () => {
    const queued = stage({ type: "PROPOSAL_QUEUED", status: "NOT_STARTED" });
    expect(compareL1Stages(response([queued]), { state: "Queued" })).toEqual([
      {
        stage: "PROPOSAL_QUEUED",
        field: "status",
        indexer: "NOT_STARTED",
        chain: "Queued",
      },
    ]);
    expect(compareL1Stages(response([queued]), { state: "Succeeded" })).toEqual(
      []
    );
  });

  it("flags a creation transaction without this proposal's log", () => {
    const created = stage({ type: "PROPOSAL_CREATED", txHash: TX });
    expect(compareL1Stages(response([created]), { creation: null })).toEqual([
      expect.objectContaining({ stage: "PROPOSAL_CREATED", field: "txHash" }),
    ]);
  });

  describe("the L1 timelock", () => {
    const pending = stage({
      type: "L1_TIMELOCK",
      status: "PENDING",
      etaAt: 1_700_000_000,
      detail: { operationId: OPERATION_ID },
    });
    const creation = { operationId: OPERATION_ID };

    it("agrees with a scheduled operation at the same ETA", () => {
      expect(
        compareL1Stages(response([pending]), {
          creation,
          timelockTimestamp: BigInt(1_700_000_000),
        })
      ).toEqual([]);
    });

    it("flags another operation id than the proposal's own", () => {
      expect(
        compareL1Stages(response([pending]), {
          creation: { operationId: `0x${"22".repeat(32)}` },
        })
      ).toEqual([expect.objectContaining({ field: "operationId" })]);
    });

    it("flags a status or ETA the timelock does not report", () => {
      expect(
        compareL1Stages(response([pending]), {
          creation,
          timelockTimestamp: BigInt(1),
        })
      ).toEqual([
        {
          stage: "L1_TIMELOCK",
          field: "status",
          indexer: "PENDING",
          chain: "done",
        },
      ]);
      expect(
        compareL1Stages(response([pending]), {
          creation,
          timelockTimestamp: BigInt(1_700_000_100),
        })
      ).toEqual([expect.objectContaining({ field: "etaAt" })]);
    });

    it("flags a missing stage for an operation the timelock holds", () => {
      expect(
        compareL1Stages(response([]), {
          creation,
          timelockTimestamp: BigInt(1),
        })
      ).toEqual([
        {
          stage: "L1_TIMELOCK",
          field: "stage",
          indexer: "missing",
          chain: "done",
        },
      ]);
      expect(
        compareL1Stages(response([]), {
          creation,
          timelockTimestamp: BigInt(0),
        })
      ).toEqual([]);
    });
  });
});

describe("l1OperationFromCreation", () => {
  const targets = [TARGET] as const;
  const values = [BigInt(0)];
  const calldatas = ["0x1234"] as Hex[];
  const description = "# Recover the bridge";

  function creationLog(proposalId: bigint, address = GOVERNOR) {
    return {
      address: address as Hex,
      topics: encodeEventTopics({
        abi: L1ArbitrumGovernorAbi,
        eventName: "ProposalCreated",
      }) as [Hex],
      data: encodeAbiParameters(
        parseAbiParameters(
          "uint256, address, address[], uint256[], string[], bytes[], uint256, uint256, string"
        ),
        [
          proposalId,
          TARGET,
          targets,
          values,
          [""],
          calldatas,
          BigInt(150),
          BigInt(400),
          description,
        ]
      ),
    };
  }

  it("derives the operation OpenZeppelin 4.7's queue() schedules", () => {
    const expected = keccak256(
      encodeAbiParameters(
        parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
        [
          targets,
          values,
          calldatas,
          `0x${"0".repeat(64)}`,
          keccak256(toBytes(description)),
        ]
      )
    );
    expect(
      l1OperationFromCreation([creationLog(BigInt(42))], GOVERNOR, "42")
    ).toEqual({ operationId: expected });
  });

  it("finds nothing for another proposal or another contract", () => {
    expect(
      l1OperationFromCreation([creationLog(BigInt(7))], GOVERNOR, "42")
    ).toBeNull();
    expect(
      l1OperationFromCreation([creationLog(BigInt(42), TARGET)], GOVERNOR, "42")
    ).toBeNull();
  });
});

describe("compareWithTrace", () => {
  function traced(
    type: ProposalStage["type"],
    status: ProposalStage["status"],
    hashes: string[] = []
  ): ProposalStage {
    return {
      type,
      status,
      chain: "arb1",
      chainId: 42161,
      transactions: hashes.map((hash) => ({
        hash,
        blockNumber: 0,
        chain: "arb1",
        chainId: 42161,
      })),
    } as unknown as ProposalStage;
  }

  it("agrees on status and the completing transaction", () => {
    const indexed = response([
      stage({ type: "L2_TIMELOCK", chain: "arb1", txHash: TX }),
    ]);
    expect(
      compareWithTrace(indexed, [traced("L2_TIMELOCK", "COMPLETED", [TX])])
    ).toEqual([]);
  });

  it("treats the trace's READY as pending", () => {
    const indexed = response([
      stage({ type: "L2_TIMELOCK", chain: "arb1", status: "PENDING" }),
    ]);
    expect(compareWithTrace(indexed, [traced("L2_TIMELOCK", "READY")])).toEqual(
      []
    );
  });

  it("treats the trace's FAILED vote as the indexer's completed one", () => {
    // gov-tracker marks a Defeated or Expired vote FAILED; the indexer marks
    // the voting stage COMPLETED and keeps the outcome in detail.result.
    const indexed = response([stage({ type: "VOTING_ACTIVE", chain: "arb1" })]);
    expect(
      compareWithTrace(indexed, [traced("VOTING_ACTIVE", "FAILED")])
    ).toEqual([]);
  });

  it("leaves retryable tickets unchecked", () => {
    const indexed = response([
      stage({ type: "RETRYABLE_EXECUTED", chain: "arb1", status: "PENDING" }),
    ]);
    expect(
      compareWithTrace(indexed, [traced("RETRYABLE_EXECUTED", "FAILED")])
    ).toEqual([]);
  });

  it("flags a different status or completing transaction", () => {
    const indexed = response([
      stage({ type: "L2_TIMELOCK", chain: "arb1", txHash: TX }),
      stage({ type: "L1_TIMELOCK", status: "PENDING" }),
    ]);
    const mismatches = compareWithTrace(indexed, [
      traced("L2_TIMELOCK", "COMPLETED", [`0x${"cd".repeat(32)}`]),
      traced("L1_TIMELOCK", "COMPLETED"),
    ]);
    expect(mismatches.map((m) => `${m.stage}:${m.field}`)).toEqual([
      "L2_TIMELOCK:txHash",
      "L1_TIMELOCK:status",
    ]);
  });
});

describe("lastingMismatches", () => {
  const mismatch = {
    stage: "VOTING_ACTIVE" as const,
    field: "status",
    indexer: "NOT_STARTED",
    chain: "Active",
  };

  it("holds a disagreement back until it has lasted the grace period", () => {
    const firstSeen = new Map<string, number>();
    expect(lastingMismatches([mismatch], firstSeen, 0, 0, 60_000)).toEqual([]);
    expect(
      lastingMismatches([mismatch], firstSeen, 59_999, 59_999, 60_000)
    ).toEqual([]);
    expect(
      lastingMismatches([mismatch], firstSeen, 60_000, 60_000, 60_000)
    ).toEqual([mismatch]);
  });

  it("waits for an indexer response read a full grace period later", () => {
    // The indexer stopped polling: its response is from before the chain
    // moved, so however long the disagreement lasts it is not confirmed.
    const firstSeen = new Map<string, number>();
    lastingMismatches([mismatch], firstSeen, 1_000, 0, 60_000);
    expect(
      lastingMismatches([mismatch], firstSeen, 300_000, 30_000, 60_000)
    ).toEqual([]);
    expect(
      lastingMismatches([mismatch], firstSeen, 300_000, 61_000, 60_000)
    ).toEqual([mismatch]);
  });

  it("starts over when a disagreement goes away and comes back", () => {
    const firstSeen = new Map<string, number>();
    lastingMismatches([mismatch], firstSeen, 0, 0, 60_000);
    lastingMismatches([], firstSeen, 30_000, 30_000, 60_000);
    expect(
      lastingMismatches([mismatch], firstSeen, 70_000, 70_000, 60_000)
    ).toEqual([]);
  });
});

describe("nextIndexerReadAt", () => {
  const status = {
    stage: "VOTING_ACTIVE" as const,
    field: "status",
    indexer: "NOT_STARTED",
    chain: "Active",
  };
  const quorum = { ...status, field: "quorum", indexer: "1", chain: "2" };

  it("is due when the oldest unconfirmed disagreement's grace ends", () => {
    const firstSeen = new Map([
      ["VOTING_ACTIVE:status", 5_000],
      ["VOTING_ACTIVE:quorum", 1_000],
    ]);
    expect(nextIndexerReadAt([status, quorum], [], firstSeen, 60_000)).toBe(
      61_000
    );
  });

  it("skips confirmed disagreements, and is null with none waiting", () => {
    const firstSeen = new Map([["VOTING_ACTIVE:status", 5_000]]);
    expect(nextIndexerReadAt([status], [status], firstSeen, 60_000)).toBe(null);
    expect(nextIndexerReadAt([], [], new Map(), 60_000)).toBe(null);
  });
});
