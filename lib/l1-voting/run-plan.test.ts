// What the vote panel relies on from the shared plan runner. The runner itself lives in
// @offchainlabs/l1-voting-proving; these cases pin the behavior this site depends on.
import { describe, expect, it, vi } from "vitest";

import {
  type PlanProgress,
  type PlanRunnerDeps,
  runVotePlan,
  VotePlanBlockedError,
} from "./run-plan";

type VotePlan = Awaited<ReturnType<PlanRunnerDeps["fetchPlan"]>>;
type Step = Parameters<PlanRunnerDeps["sendStep"]>[0];
type Hex = `0x${string}`;

const plan = (steps: Step[], blockers: VotePlan["blockers"] = []): VotePlan =>
  ({
    proposalId: "1",
    governor: "0x0000000000000000000000000000000000000001",
    chainId: 1337,
    delegate: "0x0000000000000000000000000000000000000002",
    l1Voter: "0x0000000000000000000000000000000000000002",
    state: "ACTIVE",
    snapshotLocked: false,
    snapshotBlock: "10",
    checkpointBlock: null,
    assertionHash: null,
    provenVotingPower: null,
    blockers,
    steps,
    vote: { to: "0x0000000000000000000000000000000000000001", chainId: 1337 },
    head: "11",
  }) as VotePlan;

const step = (kind: Step["kind"], extra: Partial<Step> = {}): Step =>
  ({
    kind,
    label: kind,
    signer: "any",
    chainId: 1337,
    to: "0x0000000000000000000000000000000000000003",
    data: "0x",
    ...extra,
  }) as Step;

const typedData = {
  domain: {},
  types: {},
  primaryType: "ClaimL1Address",
  message: {},
} as unknown as NonNullable<Step["typedData"]>;

const signatureStep = () =>
  step("signature", { typedData, to: undefined, data: undefined });

/** Dependencies that do nothing; each case overrides what it exercises. */
function deps(overrides: Partial<PlanRunnerDeps>): PlanRunnerDeps {
  return {
    fetchPlan: vi.fn(async () => plan([])),
    sendStep: vi.fn(async () => "0x5e" as Hex),
    signTypedData: vi.fn(async () => "0x5167" as Hex),
    waitForBlock: vi.fn(async () => {}),
    castVote: vi.fn(async () => "0xv07e" as Hex),
    retryDelayMs: 0,
    ...overrides,
  };
}

function eventTypes() {
  const events: PlanProgress["type"][] = [];
  return { events, onProgress: (e: PlanProgress) => events.push(e.type) };
}

describe("runVotePlan", () => {
  it("sends one step per round, signs when asked, and carries the signature on later requests", async () => {
    const plans = [
      plan([step("l1Claim"), step("checkpoint")]),
      plan([step("checkpoint")]),
      plan([signatureStep()]),
      plan([step("bundle", { waitForBlock: "12" })]),
      plan([]),
    ];
    const fetchPlan = vi.fn(async (_signature?: Hex) => plans.shift()!);
    const sendStep = vi.fn(async (s: Step) => `0x${s.kind}` as Hex);
    const signTypedData = vi.fn(async () => "0x5167" as Hex);
    const waitForBlock = vi.fn(async () => {});
    const castVote = vi.fn(async () => "0xv07e" as Hex);

    const tx = await runVotePlan(
      deps({ fetchPlan, sendStep, signTypedData, waitForBlock, castVote })
    );

    expect(tx).toBe("0xv07e");
    expect(sendStep.mock.calls.map(([s]) => s.kind)).toEqual([
      "l1Claim",
      "checkpoint",
      "bundle",
    ]);
    expect(signTypedData).toHaveBeenCalledWith(typedData);
    expect(fetchPlan.mock.calls.map(([sig]) => sig)).toEqual([
      undefined,
      undefined,
      undefined,
      "0x5167",
      "0x5167",
    ]);
    expect(waitForBlock).toHaveBeenCalledWith(BigInt(12));
    expect(castVote).toHaveBeenCalledTimes(1);
  });

  it("stops on a blocker without sending anything", async () => {
    const sendStep = vi.fn();
    const castVote = vi.fn();
    const fetchPlan = vi.fn(async () =>
      plan([], [{ code: "NO_VOTING_POWER", message: "No power." }])
    );

    await expect(
      runVotePlan(deps({ fetchPlan, sendStep, castVote }))
    ).rejects.toBeInstanceOf(VotePlanBlockedError);
    expect(fetchPlan).toHaveBeenCalledTimes(1);
    expect(sendStep).not.toHaveBeenCalled();
    expect(castVote).not.toHaveBeenCalled();
  });

  it("re-plans after a step reverts", async () => {
    const plans = [plan([step("bundle")]), plan([step("bundle")]), plan([])];
    const sendStep = vi
      .fn()
      .mockRejectedValueOnce(new Error("execution reverted: SNAPSHOT_LOCKED"))
      .mockResolvedValueOnce("0xb0" as Hex);
    const { events, onProgress } = eventTypes();

    const tx = await runVotePlan(
      deps({
        fetchPlan: async () => plans.shift()!,
        sendStep,
        isUserRejection: () => false,
        onProgress,
      })
    );

    expect(tx).toBe("0xv07e");
    expect(sendStep).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e === "replan")).toHaveLength(1);
  });

  it("treats a refusal as final: the step is sent once and nothing is re-planned", async () => {
    const refused = new Error("User rejected the request.");
    const sendStep = vi.fn().mockRejectedValue(refused);
    const fetchPlan = vi.fn(async () => plan([step("bundle")]));
    const { events, onProgress } = eventTypes();

    await expect(
      runVotePlan(
        deps({
          fetchPlan,
          sendStep,
          isUserRejection: (e) => e === refused,
          onProgress,
        })
      )
    ).rejects.toBe(refused);
    expect(sendStep).toHaveBeenCalledTimes(1);
    expect(fetchPlan).toHaveBeenCalledTimes(1);
    expect(events).not.toContain("replan");
  });

  it("drops the signature after a failed bundle, so the next plan asks for a new one", async () => {
    const plans = [
      plan([signatureStep()]),
      plan([step("bundle")]),
      plan([signatureStep()]),
      plan([step("bundle")]),
      plan([]),
    ];
    const fetchPlan = vi.fn(async (_signature?: Hex) => plans.shift()!);
    const signTypedData = vi
      .fn()
      .mockResolvedValueOnce("0x01" as Hex)
      .mockResolvedValueOnce("0x02" as Hex);
    const sendStep = vi
      .fn()
      .mockRejectedValueOnce(new Error("execution reverted: InvalidSignature"))
      .mockResolvedValueOnce("0xb0" as Hex);

    await runVotePlan(
      deps({
        fetchPlan,
        signTypedData,
        sendStep,
        isUserRejection: () => false,
      })
    );

    expect(fetchPlan.mock.calls.map(([sig]) => sig)).toEqual([
      undefined,
      "0x01",
      undefined,
      "0x02",
      "0x02",
    ]);
    expect(signTypedData).toHaveBeenCalledTimes(2);
  });

  it("gives up with the step's error once the re-plan budget is spent", async () => {
    const reverted = new Error("execution reverted");
    const sendStep = vi.fn().mockRejectedValue(reverted);
    const castVote = vi.fn();
    const { events, onProgress } = eventTypes();

    await expect(
      runVotePlan(
        deps({
          fetchPlan: async () => plan([step("bundle")]),
          sendStep,
          castVote,
          isUserRejection: () => false,
          onProgress,
        })
      )
    ).rejects.toBe(reverted);
    // One send, then one per re-plan: two re-plans.
    expect(sendStep).toHaveBeenCalledTimes(3);
    expect(events.filter((e) => e === "replan")).toHaveLength(2);
    expect(castVote).not.toHaveBeenCalled();
  });

  it("stops after a bounded number of rounds when the plan never settles", async () => {
    const fetchPlan = vi.fn(async () => plan([step("l1Claim")]));
    const sendStep = vi.fn(async () => "0xc1" as Hex);
    const castVote = vi.fn();

    await expect(
      runVotePlan(deps({ fetchPlan, sendStep, castVote }))
    ).rejects.toThrow(/did not settle/);
    expect(fetchPlan).toHaveBeenCalledTimes(12);
    expect(sendStep).toHaveBeenCalledTimes(12);
    expect(castVote).not.toHaveBeenCalled();
  });

  it("re-plans after a failed vote and votes again", async () => {
    const castVote = vi
      .fn()
      .mockRejectedValueOnce(new Error("Vote failed on chain"))
      .mockResolvedValueOnce("0xv2" as Hex);
    const fetchPlan = vi.fn(async () => plan([]));
    const { events, onProgress } = eventTypes();

    const tx = await runVotePlan(
      deps({
        fetchPlan,
        castVote,
        isUserRejection: () => false,
        onProgress,
      })
    );

    expect(tx).toBe("0xv2");
    expect(castVote).toHaveBeenCalledTimes(2);
    expect(fetchPlan).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e === "replan")).toHaveLength(1);
  });

  it("retries a plan request that fails, then gives up after four attempts", async () => {
    const fetchPlan = vi
      .fn()
      .mockResolvedValueOnce(plan([step("l1Claim")]))
      .mockRejectedValueOnce(new Error("Indexer upstream error"))
      .mockRejectedValueOnce(new Error("Indexer upstream error"))
      .mockResolvedValueOnce(plan([]));

    await expect(runVotePlan(deps({ fetchPlan }))).resolves.toBe("0xv07e");
    expect(fetchPlan).toHaveBeenCalledTimes(4);

    const down = new Error("Indexer upstream error");
    const failing = vi.fn().mockRejectedValue(down);
    await expect(runVotePlan(deps({ fetchPlan: failing }))).rejects.toBe(down);
    expect(failing).toHaveBeenCalledTimes(4);
  });

  it("asks again when the only blockers are proofs that could not be fetched", async () => {
    const unavailable = plan(
      [],
      [{ code: "PROOF_UNAVAILABLE", message: "RPC hiccup" }]
    );
    const recovering = vi
      .fn()
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(plan([]));
    await expect(runVotePlan(deps({ fetchPlan: recovering }))).resolves.toBe(
      "0xv07e"
    );
    expect(recovering).toHaveBeenCalledTimes(2);

    const stuck = vi.fn(async () => unavailable);
    await expect(
      runVotePlan(deps({ fetchPlan: stuck }))
    ).rejects.toBeInstanceOf(VotePlanBlockedError);
    expect(stuck).toHaveBeenCalledTimes(4);

    const mixed = vi.fn(async () =>
      plan(
        [],
        [
          { code: "PROOF_UNAVAILABLE", message: "RPC hiccup" },
          { code: "NO_VOTING_POWER", message: "No power." },
        ]
      )
    );
    await expect(
      runVotePlan(deps({ fetchPlan: mixed }))
    ).rejects.toBeInstanceOf(VotePlanBlockedError);
    expect(mixed).toHaveBeenCalledTimes(1);
  });
});
