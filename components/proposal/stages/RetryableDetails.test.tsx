// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RetryableRedemptionDetails } from "./RetryableDetails";

const TICKET = `0x${"44".repeat(32)}`;
const REDEEM_TX = `0x${"99".repeat(32)}`;

describe("RetryableRedemptionDetails", () => {
  afterEach(cleanup);

  it("marks each leg with its status and ticket, and offers no Redeem", () => {
    const { container } = render(
      <RetryableRedemptionDetails
        details={[
          {
            index: 0,
            targetChain: "arb1",
            status: "REDEEMED",
            l2TxHash: REDEEM_TX,
            ticketId: `0x${"55".repeat(32)}`,
          },
          {
            index: 1,
            targetChain: "arb1",
            status: "REDEEMABLE",
            l2TxHash: null,
            ticketId: TICKET,
          },
          {
            index: 2,
            targetChain: "arb1",
            status: "REDEEMABLE",
            l2TxHash: null,
            ticketId: null,
          },
          {
            index: 3,
            targetChain: "arb1",
            status: "EXPIRED",
            l2TxHash: null,
            ticketId: `0x${"66".repeat(32)}`,
          },
        ]}
      />
    );

    const rows = [...container.querySelectorAll("[data-status]")];
    expect(rows.map((r) => r.getAttribute("data-status"))).toEqual([
      "REDEEMED",
      "REDEEMABLE",
      "REDEEMABLE",
      "EXPIRED",
    ]);
    expect(rows[1].getAttribute("data-ticket-id")).toBe(TICKET);
    expect(rows[2].hasAttribute("data-ticket-id")).toBe(false);

    // Operators redeem with their own tooling; the page only shows the state.
    expect(container.querySelector("button")).toBeNull();
  });

  it("links a leg's creation transaction on Ethereum, or shows it bare locally", () => {
    const CREATION_TX = `0x${"77".repeat(32)}`;
    const leg = (creationChain: "ethereum" | "unknown") => ({
      index: 0,
      targetChain: "arb1" as const,
      status: "PENDING",
      l2TxHash: null,
      creationTxHash: CREATION_TX,
      creationChain,
    });

    const mainnet = render(
      <RetryableRedemptionDetails details={[leg("ethereum")]} />
    ).container;
    const link = mainnet.querySelector(
      '[data-testid="retryable-creation-tx"] a'
    );
    expect(link?.getAttribute("href")).toBe(
      `https://etherscan.io/tx/${CREATION_TX}`
    );
    cleanup();

    const local = render(
      <RetryableRedemptionDetails details={[leg("unknown")]} />
    ).container;
    const created = local.querySelector(
      '[data-testid="retryable-creation-tx"]'
    );
    expect(created?.querySelector("a")).toBeNull();
    expect(created?.querySelector(`[title="${CREATION_TX}"]`)).not.toBeNull();

    cleanup();
    const none = render(
      <RetryableRedemptionDetails
        details={[{ ...leg("ethereum"), creationTxHash: null }]}
      />
    ).container;
    expect(
      none.querySelector('[data-testid="retryable-creation-tx"]')
    ).toBeNull();
  });
});
