import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  IndexerProposalStage,
  IndexerProposalStages,
} from "@/lib/tally-data/types";

import {
  dropStagesAfterFailedVote,
  getStagesSource,
  hasPendingIndexerStage,
  indexerStageEstimatedCompletion,
  mapIndexerStage,
  mapIndexerStages,
  usesIndexerStages,
} from "./indexer-stages";

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
}));

vi.mock("@/env", () => ({ env: mocks.env }));

const TX = `0x${"ab".repeat(32)}`;
const LEG_TX = `0x${"cd".repeat(32)}`;
const NOW = 1_800_000_000;
const SCHEDULE_TX = `0x${"ef".repeat(32)}`;
const OPERATION_ID = `0x${"11".repeat(32)}`;
const TIMELOCK = "0x0000000000000000000000000000000000000Ae1";
const TICKET = `0x${"44".repeat(32)}`;
const E18 = BigInt(10) ** BigInt(18);

function stage(overrides: Partial<IndexerProposalStage>): IndexerProposalStage {
  return {
    type: "L1_TIMELOCK",
    status: "PENDING",
    chain: "ethereum",
    startedAt: null,
    completedAt: null,
    etaAt: null,
    txHash: null,
    detail: null,
    ...overrides,
  };
}

describe("indexer stages source", () => {
  beforeEach(() => {
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  });

  it("defaults to gov-tracker", () => {
    expect(getStagesSource()).toBe("gov-tracker");
    expect(usesIndexerStages({ governorType: "CONSTITUTIONAL" })).toBe(false);
  });

  it("always uses the indexer for L1 voting proposals", () => {
    expect(usesIndexerStages({ governorType: "L1_VOTING" })).toBe(true);
    expect(usesIndexerStages({ networkId: "1" })).toBe(true);
  });

  it("uses the indexer for every proposal under the flag", () => {
    mocks.env.NEXT_PUBLIC_STAGES_SOURCE = "indexer";
    expect(getStagesSource()).toBe("indexer");
    expect(usesIndexerStages({ governorType: "NON_CONSTITUTIONAL" })).toBe(
      true
    );
  });
});

describe("mapIndexerStage", () => {
  beforeEach(() => {
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  });

  it("maps a completed stage with its transaction on the explorer chain", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "PROPOSAL_QUEUED",
        status: "COMPLETED",
        chain: "arb1",
        startedAt: NOW - 100,
        completedAt: NOW - 50,
        txHash: TX,
      }),
      NOW
    );

    expect(mapped).toMatchObject({
      type: "PROPOSAL_QUEUED",
      status: "COMPLETED",
      chain: "arb1",
      chainId: 42161,
      timing: { startedAt: NOW - 100 },
      transactions: [
        { hash: TX, chain: "arb1", chainId: 42161, timestamp: NOW - 50 },
      ],
      data: {},
    });
  });

  it("marks a pending timelock past its ETA as READY", () => {
    const ready = mapIndexerStage(stage({ etaAt: NOW - 1 }), NOW);
    expect(ready.status).toBe("READY");
    expect(ready.timing?.eta).toBe(NOW - 1);

    const waiting = mapIndexerStage(stage({ etaAt: NOW + 60 }), NOW);
    expect(waiting.status).toBe("PENDING");
  });

  it("keeps CANCELED and NOT_STARTED as they are", () => {
    expect(mapIndexerStage(stage({ status: "CANCELED" }), NOW).status).toBe(
      "CANCELED"
    );
    expect(
      mapIndexerStage(stage({ status: "NOT_STARTED", etaAt: NOW - 1 }), NOW)
        .status
    ).toBe("NOT_STARTED");
  });

  it("turns redeemed retryable legs into Arbitrum transactions", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "RETRYABLE_EXECUTED",
        chain: "arb1",
        detail: {
          legs: [
            {
              executionKey: "0x1",
              foreign: false,
              status: "REDEEMED",
              executedAt: NOW - 5,
              txHash: LEG_TX,
            },
            {
              executionKey: "0x2",
              foreign: false,
              status: "PENDING",
              txHash: null,
            },
          ],
        },
      }),
      NOW
    );

    expect(mapped.transactions).toEqual([
      expect.objectContaining({
        hash: LEG_TX,
        chain: "arb1",
        chainId: 42161,
        timestamp: NOW - 5,
      }),
    ]);
  });

  it("does not list the completing transaction twice", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "RETRYABLE_EXECUTED",
        status: "COMPLETED",
        chain: "arb1",
        txHash: LEG_TX,
        detail: {
          legs: [
            {
              executionKey: "0x1",
              foreign: false,
              status: "REDEEMED",
              txHash: LEG_TX,
            },
          ],
        },
      }),
      NOW
    );
    expect(mapped.transactions).toHaveLength(1);
  });

  it("dates a stage without a transaction from its own times", () => {
    const started = mapIndexerStage(
      stage({ type: "VOTING_ACTIVE", startedAt: NOW - 10 }),
      NOW
    );
    expect(started.data).toEqual({ note: expect.stringMatching(/^Started /) });

    const completed = mapIndexerStage(
      stage({ status: "COMPLETED", completedAt: NOW - 10 }),
      NOW
    );
    expect(completed.data).toEqual({
      note: expect.stringMatching(/^Completed /),
    });
  });

  it("links local chains' hashes to the mainnet explorers", () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";

    const l1 = mapIndexerStage(stage({ txHash: TX }), NOW);
    expect(l1.chain).toBe("ethereum");
    expect(l1.chainId).toBe(1337);
    expect(l1.transactions[0]).toMatchObject({
      chain: "ethereum",
      chainId: 1337,
    });

    const l2 = mapIndexerStage(stage({ chain: "arb1", txHash: TX }), NOW);
    expect(l2.chainId).toBe(412346);
    expect(l2.transactions[0].chain).toBe("arb1");
  });
});

describe("stage list helpers", () => {
  const response: IndexerProposalStages = {
    proposalId: "1",
    governorAddress: "0x0000000000000000000000000000000000000001",
    governorType: "L1_VOTING",
    executionPhase: "L1_TIMELOCK_PENDING",
    executionCancelled: false,
    stages: [
      stage({ type: "PROPOSAL_CREATED", status: "COMPLETED", txHash: TX }),
      stage({ type: "L1_TIMELOCK", status: "PENDING", etaAt: NOW + 10 }),
    ],
  };

  it("maps every stage in order", () => {
    expect(mapIndexerStages(response, NOW).map((s) => s.type)).toEqual([
      "PROPOSAL_CREATED",
      "L1_TIMELOCK",
    ]);
  });

  it("polls only while a stage is pending and nothing was cancelled", () => {
    expect(hasPendingIndexerStage(response)).toBe(true);
    expect(
      hasPendingIndexerStage({ ...response, executionCancelled: true })
    ).toBe(false);
    expect(
      hasPendingIndexerStage({
        ...response,
        stages: [response.stages[0]],
      })
    ).toBe(false);
    expect(hasPendingIndexerStage(null)).toBe(false);
  });

  it("estimates completion from an unfinished stage's ETA", () => {
    expect(
      indexerStageEstimatedCompletion(stage({ etaAt: NOW }))?.minDate.getTime()
    ).toBe(NOW * 1000);
    expect(
      indexerStageEstimatedCompletion(
        stage({ status: "COMPLETED", etaAt: NOW })
      )
    ).toBeUndefined();
    expect(indexerStageEstimatedCompletion(stage({}))).toBeUndefined();
  });
});

describe("stage details from the extended endpoint", () => {
  beforeEach(() => {
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  });

  it("gives the voting stage gov-tracker's tallies and quorum", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "VOTING_ACTIVE",
        status: "COMPLETED",
        chain: "arb1",
        txHash: TX,
        detail: {
          result: "SUCCEEDED",
          startBlock: "100",
          endBlock: "200",
          forVotes: (BigInt(90) * E18).toString(),
          againstVotes: (BigInt(5) * E18).toString(),
          abstainVotes: (BigInt(15) * E18).toString(),
          quorum: (BigInt(100) * E18).toString(),
        },
      }),
      NOW
    );
    expect(mapped.data).toMatchObject({
      forVotesRaw: (BigInt(90) * E18).toString(),
      againstVotesRaw: (BigInt(5) * E18).toString(),
      abstainVotesRaw: (BigInt(15) * E18).toString(),
      quorumRaw: (BigInt(100) * E18).toString(),
      // For and Abstain count toward quorum: 105 of 100
      quorumReached: true,
      startBlock: "100",
      deadline: "200",
      proposalState: "SUCCEEDED",
    });
  });

  it("leaves quorum unreached below it, and old tallies-free voting stages alone", () => {
    const below = mapIndexerStage(
      stage({
        type: "VOTING_ACTIVE",
        detail: {
          forVotes: "10",
          againstVotes: null,
          abstainVotes: null,
          quorum: "100",
        },
      }),
      NOW
    );
    expect(below.data).toMatchObject({
      quorumReached: false,
      againstVotesRaw: "0",
    });

    const old = mapIndexerStage(
      stage({
        type: "VOTING_ACTIVE",
        status: "COMPLETED",
        txHash: TX,
        detail: { result: "SUCCEEDED", snapshotLocked: true },
      }),
      NOW
    );
    expect(old.data).toEqual({});
  });

  it("lists a completed timelock's schedule and execute transactions", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "L2_TIMELOCK",
        status: "COMPLETED",
        chain: "arb1",
        startedAt: NOW - 100,
        completedAt: NOW - 10,
        txHash: TX,
        detail: {
          operationId: OPERATION_ID,
          scheduledTxHash: SCHEDULE_TX,
        },
      }),
      NOW
    );
    expect(mapped.transactions).toEqual([
      expect.objectContaining({
        hash: SCHEDULE_TX,
        description: "scheduled",
        timestamp: NOW - 100,
      }),
      expect.objectContaining({
        hash: TX,
        description: "executed",
        timestamp: NOW - 10,
      }),
    ]);
  });

  it("lists a pending timelock's schedule transaction once", () => {
    const mapped = mapIndexerStage(
      stage({
        txHash: SCHEDULE_TX,
        detail: { operationId: OPERATION_ID, scheduledTxHash: SCHEDULE_TX },
      }),
      NOW
    );
    expect(mapped.transactions).toEqual([
      expect.objectContaining({ hash: SCHEDULE_TX, description: "scheduled" }),
    ]);
  });

  it("carries L2-to-L1 messages and their sending transactions", () => {
    const message = {
      position: "7",
      l2TxHash: LEG_TX,
      caller: TIMELOCK,
      destination: "0x0000000000000000000000000000000000000001",
      arbBlockNum: "500",
      ethBlockNum: "400",
      timestamp: String(NOW - 30),
      callvalue: "0",
      data: "0x",
    };
    const mapped = mapIndexerStage(
      stage({
        type: "L2_TO_L1_MESSAGE",
        chain: "ethereum",
        detail: { l1OperationId: OPERATION_ID, messages: [message] },
      }),
      NOW
    );
    expect(mapped.data).toMatchObject({
      messageCount: 1,
      messagePositions: ["7"],
      l2TxHash: LEG_TX,
      l2ToL1Messages: [message],
    });
    expect(mapped.transactions).toEqual([
      expect.objectContaining({
        hash: LEG_TX,
        chainId: 42161,
        description: "message sent",
        timestamp: NOW - 30,
      }),
    ]);
  });

  it("gives each own retryable leg its status and ticket id", () => {
    const mapped = mapIndexerStage(
      stage({
        type: "RETRYABLE_EXECUTED",
        chain: "arb1",
        detail: {
          legs: [
            {
              executionKey: "0x1",
              foreign: false,
              executedAt: NOW - 5,
              txHash: LEG_TX,
              ticketId: `0x${"55".repeat(32)}`,
              status: "REDEEMED",
            },
            {
              executionKey: "0x2",
              foreign: false,
              txHash: null,
              ticketId: TICKET,
              status: "REDEEMABLE",
            },
            {
              executionKey: null,
              foreign: true,
              txHash: null,
              ticketId: null,
              status: "FOREIGN",
            },
          ],
        },
      }),
      NOW
    );
    expect(mapped.data).toEqual({
      ticketCount: 2,
      redemptionDetails: [
        expect.objectContaining({
          index: 0,
          status: "REDEEMED",
          l2TxHash: LEG_TX,
          targetChainId: 42161,
        }),
        expect.objectContaining({
          index: 1,
          status: "REDEEMABLE",
          l2TxHash: null,
          ticketId: TICKET,
        }),
      ],
    });
  });

  it("carries the voting extension to the Extended badge", () => {
    const voting = (wasExtended?: boolean | null) =>
      mapIndexerStage(
        stage({
          type: "VOTING_ACTIVE",
          status: "COMPLETED",
          chain: "arb1",
          txHash: TX,
          detail: { forVotes: "1", quorum: "1", wasExtended },
        }),
        NOW
      ).data as Record<string, unknown>;
    expect(voting(true).wasExtended).toBe(true);
    expect(voting(false).wasExtended).toBe(false);
    expect(voting(null)).not.toHaveProperty("wasExtended");
    expect(voting()).not.toHaveProperty("wasExtended");
  });

  it("gives each leg its L1 creation transaction", () => {
    const CREATION_TX = `0x${"77".repeat(32)}`;
    const legs = () =>
      (
        mapIndexerStage(
          stage({
            type: "RETRYABLE_EXECUTED",
            chain: "arb1",
            detail: {
              legs: [
                {
                  executionKey: "0x1",
                  foreign: false,
                  txHash: null,
                  ticketId: TICKET,
                  status: "REDEEMABLE",
                  creationTxHash: CREATION_TX,
                },
                {
                  executionKey: "0x2",
                  foreign: false,
                  txHash: null,
                  status: "PENDING",
                },
              ],
            },
          }),
          NOW
        ).data as unknown as { redemptionDetails: Record<string, unknown>[] }
      ).redemptionDetails;

    expect(legs()[0]).toMatchObject({
      creationTxHash: CREATION_TX,
      creationChain: "ethereum",
    });
    expect(legs()[1].creationTxHash).toBeNull();

    // The local L1 links to the mainnet explorer
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    expect(legs()[0].creationChain).toBe("ethereum");
  });

  it("maps election stages with a summary of their detail", () => {
    const nominee = mapIndexerStage(
      stage({
        type: "NOMINEE_ELECTION",
        chain: "arb1",
        txHash: TX,
        detail: { cohort: 1, startBlock: "10", endBlock: "20" },
      }),
      NOW
    );
    expect(nominee.type).toBe("NOMINEE_ELECTION");
    expect(nominee.data).toEqual({
      note: "Cohort 1, Nominee voting blocks 10 to 20",
    });

    const vetting = mapIndexerStage(
      stage({
        type: "NOMINEE_VETTING",
        chain: "arb1",
        txHash: TX,
        detail: { cohort: 0, vettingEndBlock: "30" },
      }),
      NOW
    );
    expect(vetting.data).toEqual({
      note: "Cohort 0, Vetting ends at block 30",
    });

    const member = mapIndexerStage(
      stage({
        type: "MEMBER_ELECTION",
        chain: "arb1",
        txHash: TX,
        detail: {
          cohort: 0,
          memberProposalId: "9",
          memberStartBlock: "40",
          memberEndBlock: "50",
        },
      }),
      NOW
    );
    expect(member.data).toEqual({
      note: "Cohort 0, Member voting blocks 40 to 50",
    });
  });
});

describe("dropStagesAfterFailedVote", () => {
  function voteThen(
    result: string,
    queuedStatus: IndexerProposalStage["status"]
  ): IndexerProposalStages {
    return {
      proposalId: "1",
      governorAddress: "0x0000000000000000000000000000000000000001",
      governorType: "L1_VOTING",
      executionPhase: null,
      executionCancelled: false,
      stages: [
        stage({ type: "PROPOSAL_CREATED", status: "COMPLETED", txHash: TX }),
        stage({
          type: "VOTING_ACTIVE",
          status: "COMPLETED",
          detail: { result },
        }),
        stage({ type: "PROPOSAL_QUEUED", status: queuedStatus }),
      ],
    };
  }

  it.each(["DEFEATED", "EXPIRED", "CANCELED"])(
    "stops at the vote when it ended %s and nothing was queued",
    (result) => {
      const trimmed = dropStagesAfterFailedVote(
        voteThen(result, "NOT_STARTED")
      );
      expect(trimmed.stages.map((s) => s.type)).toEqual([
        "PROPOSAL_CREATED",
        "VOTING_ACTIVE",
      ]);
    }
  );

  it("keeps the queue step of a vote that passed", () => {
    const response = voteThen("SUCCEEDED", "NOT_STARTED");
    expect(dropStagesAfterFailedVote(response)).toBe(response);
  });

  it("keeps the queue step once the proposal was queued", () => {
    const response = voteThen("EXPIRED", "COMPLETED");
    expect(dropStagesAfterFailedVote(response)).toBe(response);
  });
});
