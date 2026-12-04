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
