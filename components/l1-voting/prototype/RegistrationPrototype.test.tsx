// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RegistrationPrototype } from "./RegistrationPrototype";

afterEach(cleanup);

const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByText(name));

describe("RegistrationPrototype address inputs", () => {
  it("does not carry text typed in one input over to the other", () => {
    render(<RegistrationPrototype />);
    click("Owns a Safe that names nobody");
    fireEvent.click(
      screen.getAllByText(/^Safe 0x/).find((el) => el.tagName === "BUTTON")!
    );
    click("Another Ethereum address…");
    fireEvent.change(screen.getByPlaceholderText("0x…"), {
      target: { value: "0xAAA" },
    });
    expect(screen.getByPlaceholderText("0x…")).toHaveProperty("value", "0xAAA");

    click("This wallet");
    click("Another Arbitrum One address…");
    expect(screen.getByPlaceholderText("0x…")).toHaveProperty("value", "");
  });
});

describe("RegistrationPrototype bar labels", () => {
  it("labels the unused segment as voting power, not as ARB the wallet owns", () => {
    render(<RegistrationPrototype />);
    click("All 100M delegated to it by others");
    fireEvent.click(screen.getByRole("radio", { name: /Safe 0x8Df5…5c9B/ }));
    const bar = screen.getByRole("img");
    expect(bar.getAttribute("aria-label")).toMatch(
      /^Your voting power, not used: 100M ARB;/
    );
    expect(bar.getAttribute("aria-label")).not.toMatch(/Yours/);
  });
});
