import { decodeActions } from "@offchainlabs/l1-voting-proving";
import { renderToStaticMarkup } from "react-dom/server";
import { encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vitest";

import { L1ProposalActions } from "./L1ProposalActions";

const inboxAbi = parseAbi([
  "function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
]);

const inbox = "0x4Dbd4fc535Ac27206064B68FfCf827b0A60BAB3f";
const l2Target = "0xCF57572261c7c2BCF21ffD220ea7d1a27D40A827";
const excessFeeRefund = "0x1111111111111111111111111111111111111111";
const callValueRefund = "0x2222222222222222222222222222222222222222";

describe("L1ProposalActions", () => {
  it("shows a retryable's own arguments next to its decoded L2 call", () => {
    const ticket = encodeFunctionData({
      abi: inboxAbi,
      functionName: "createRetryableTicket",
      args: [
        l2Target,
        BigInt(0),
        BigInt(1000),
        excessFeeRefund,
        callValueRefund,
        BigInt(250_000),
        BigInt(100_000_000),
        "0x",
      ],
    });
    const actions = decodeActions({
      targets: [inbox],
      values: [BigInt(5)],
      calldatas: [ticket],
    });
    expect(actions[0].inner?.target).toBe(l2Target);

    const html = renderToStaticMarkup(
      <L1ProposalActions actions={actions} error={null} />
    );

    expect(html).toContain(excessFeeRefund);
    expect(html).toContain(callValueRefund);
    expect(html).toContain("250000");
  });
});
