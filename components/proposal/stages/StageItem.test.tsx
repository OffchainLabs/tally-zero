// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { ProposalStage, StageType } from "@/types/proposal-stage";

import { StageItem } from "./StageItem";

/**
 * gov-tracker marks a stage READY when its next step can run. The label names
 * that step, which is not always an execution.
 */

const PAST = new Date(Date.UTC(2026, 0, 1));

function renderReady(stageType: StageType, status = "READY") {
  const stage = {
    type: stageType,
    status,
    chain: "arbitrum",
    chainId: 42161,
    transactions: [],
    data: {},
  } as unknown as ProposalStage;
  return render(
    <StageItem
      stage={stage}
      stageType={stageType}
      stageIndex={0}
      isLast
      isTracking={false}
      isLoading={false}
      isRefreshing={false}
      onRefresh={() => {}}
      estimatedCompletion={{ minDate: PAST, maxDate: PAST }}
      votingTimeRange={null}
      governorType="core"
      proposalId="1"
      governorAddress="0x0000000000000000000000000000000000000001"
    />
  );
}

describe("StageItem READY label", () => {
  afterEach(cleanup);

  it.each([
    ["PROPOSAL_QUEUED", "Ready to queue"],
    ["L2_TIMELOCK", "Ready for execution"],
    ["L2_TO_L1_MESSAGE", "Ready for execution on Ethereum"],
    ["L1_TIMELOCK", "Ready for execution"],
    ["RETRYABLE_EXECUTED", "Ready to redeem"],
  ] as const)("names the next step of a READY %s stage", (type, label) => {
    const view = renderReady(type);
    expect(view.getByText(label)).toBeTruthy();
    if (type === "PROPOSAL_QUEUED") {
      expect(view.queryByText("Ready for execution")).toBeNull();
    }
  });

  it("shows no estimate on a READY stage, as it is not waiting for a date", () => {
    const view = renderReady("L2_TIMELOCK");
    expect(view.queryByText(/Est\. (completion|duration)/)).toBeNull();
  });

  it("keeps the estimate on a stage that is still waiting", () => {
    const view = renderReady("L2_TIMELOCK", "PENDING");
    expect(view.getByText(/Est\. completion/)).toBeTruthy();
    expect(view.queryByText(/^Ready/)).toBeNull();
  });
});

describe("StageItem on an L1 voting proposal", () => {
  afterEach(cleanup);

  function renderL1(stageType: StageType) {
    const stage = {
      type: stageType,
      status: "COMPLETED",
      chain: "ethereum",
      chainId: 1,
      transactions: [],
      data: {},
    } as unknown as ProposalStage;
    return render(
      <StageItem
        stage={stage}
        stageType={stageType}
        stageIndex={0}
        isLast
        isTracking={false}
        isLoading={false}
        isRefreshing={false}
        onRefresh={() => {}}
        votingTimeRange={null}
        governorType="l1"
        proposalId="1"
        governorAddress="0x0000000000000000000000000000000000000001"
      />
    );
  }

  it.each(["PROPOSAL_CREATED", "PROPOSAL_QUEUED"] as const)(
    "puts %s on the L1, not Arbitrum One",
    (type) => {
      const view = renderL1(type);
      expect(view.getByText("L1")).toBeTruthy();
      expect(view.queryByText("Arb1")).toBeNull();
    }
  );

  it("queues into the L1 timelock", () => {
    const view = renderL1("PROPOSAL_QUEUED");
    expect(view.getByText(/queued in the L1 timelock/)).toBeTruthy();
    expect(view.queryByText(/L2 timelock/)).toBeNull();
  });

  it("renders nothing for a zero-day stage with no estimate", () => {
    const view = render(
      <StageItem
        stageType="PROPOSAL_QUEUED"
        stageIndex={0}
        isLast
        isTracking={false}
        isLoading={false}
        isRefreshing={false}
        onRefresh={() => {}}
        votingTimeRange={null}
        governorType="l1"
        proposalId="1"
        governorAddress="0x0000000000000000000000000000000000000001"
      />
    );
    expect(view.queryByText("0")).toBeNull();
    expect(view.queryByText(/Est\. (completion|duration)/)).toBeNull();
  });

  it("keeps the Arbitrum One badge for a core proposal", () => {
    const view = renderReady("PROPOSAL_QUEUED", "COMPLETED");
    expect(view.getByText("Arb1")).toBeTruthy();
    expect(view.getByText(/queued in L2 timelock/)).toBeTruthy();
  });
});
