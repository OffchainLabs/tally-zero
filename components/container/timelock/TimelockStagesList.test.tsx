// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ADDRESSES } from "@gzeoneth/gov-tracker";

import type { TimelockOperationInfo } from "@/hooks/use-timelock-operation";
import type { ProposalStage } from "@/types/proposal-stage";

import { TimelockStagesList } from "./TimelockStagesList";

/**
 * The page offers no Execute, so the L2 timelock stage itself has to say
 * when anyone can execute the operation.
 */

const ZERO_BYTES32 = `0x${"00".repeat(32)}`;

const operation: TimelockOperationInfo = {
  target: "0x1111111111111111111111111111111111111111",
  value: "0",
  data: "0x",
  predecessor: ZERO_BYTES32,
  operationId: `0x${"11".repeat(32)}`,
  delay: "0",
  txHash: ZERO_BYTES32,
  blockNumber: 1,
  timestamp: 1,
  timelockAddress: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
};

function l2Timelock(status: ProposalStage["status"]): ProposalStage {
  return {
    type: "L2_TIMELOCK",
    status,
    chain: "arbitrum",
    chainId: 42161,
    transactions: [],
    data: {},
  } as unknown as ProposalStage;
}

function renderList(stages: ProposalStage[]) {
  return render(
    <TimelockStagesList
      stages={stages}
      isLoading={false}
      operation={operation}
      onRefresh={() => {}}
    />
  );
}

describe("TimelockStagesList", () => {
  afterEach(cleanup);

  it("labels a ready L2 timelock stage and offers no button", () => {
    const view = renderList([l2Timelock("READY")]);

    expect(view.getByText("Ready for execution")).toBeTruthy();
    expect(view.queryByRole("button", { name: /execute/i })).toBeNull();
  });

  it("does not label a stage that is still waiting or already done", () => {
    for (const status of ["PENDING", "COMPLETED"] as const) {
      const view = renderList([l2Timelock(status)]);
      expect(view.queryByText("Ready for execution")).toBeNull();
      view.unmount();
    }
  });
});
