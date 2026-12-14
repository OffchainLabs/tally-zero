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
