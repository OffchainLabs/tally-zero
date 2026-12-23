// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { PAIRING_WINDOW_DAYS } from "@/lib/l1-voting/timing";

import { HowEthereumReads, SafeRegistrationTiming } from "./StepInfo";

it("gives Safe signers the same execution window as the step details", async () => {
  render(
    <>
      <SafeRegistrationTiming />
      <HowEthereumReads />
    </>
  );
  const timing = screen.getByTestId("l1-reg-safe-timing").textContent;
  const window = `within ${PAIRING_WINDOW_DAYS} days`;
  expect(timing).toContain(window);
  expect(timing).toContain("Queuing it alone won’t count");
  const button = screen.getByRole("button", {
    name: "How Ethereum reads Arbitrum One",
  });
  fireEvent.click(button);
  const popover = (await screen.findByRole("dialog")).textContent;
  expect(popover).toContain(window);
  // The registration page builds no proof.
  expect(popover).toContain(
    "The vote panel builds that proof from Arbitrum One when you vote on Ethereum, so no one has to relay it."
  );
});

it("tells Safe signers when a transaction after those days still counts", () => {
  render(<SafeRegistrationTiming />);
  expect(screen.getByTestId("l1-reg-safe-timing").textContent).toBe(
    "Ask the Arbitrum One Safe’s signers to execute the transaction before a proposal is created or within 3 days of creation. Queuing it alone won’t count. A later transaction counts for that proposal only if Ethereum confirms it before the first vote. Confirmation usually takes 7 days and can take up to 14 days."
  );
});
