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
  expect((await screen.findByRole("dialog")).textContent).toContain(window);
});
