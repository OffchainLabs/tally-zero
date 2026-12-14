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
    click("Find my Safes");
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

describe("RegistrationPrototype Safes", () => {
  const pickSafe = () =>
    fireEvent.click(screen.getByRole("radio", { name: /Safe 0x8Df5…5c9B/ }));

  it("shows an owned Safe only after Find my Safes, tagged with its signers", () => {
    render(<RegistrationPrototype />);
    click("Owns a Safe that names nobody");
    expect(screen.queryByText("Set up voting for")).toBeNull();
    expect(
      screen.queryByRole("radio", { name: /Safe 0x8Df5…5c9B/ })
    ).toBeNull();
    expect(
      screen.getByText(
        /This sends this wallet's address to the Safe Transaction Service/
      )
    ).toBeTruthy();

    click("Find my Safes");
    expect(screen.getByText("Set up voting for")).toBeTruthy();
    expect(screen.getByText("You are 1 of 2 signers")).toBeTruthy();
    expect(screen.queryByText("Find my Safes")).toBeNull();
    expect(screen.queryByText(/You own it/)).toBeNull();
  });

  it("says when Find my Safes finds none", () => {
    render(<RegistrationPrototype />);
    click("Find my Safes");
    expect(
      screen.getByText("Found no Safes that list this wallet as a signer.")
    ).toBeTruthy();
  });

  it("offers no delegation to a Safe the wallet is not a signer of", () => {
    render(<RegistrationPrototype />);
    pickSafe();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(
      screen.getByText(
        /^This wallet is not a signer of this Safe\. To also delegate/
      )
    ).toBeTruthy();
  });

  it("offers no delegation to a Safe with other signers", () => {
    render(<RegistrationPrototype />);
    click("Owns a Safe that names nobody");
    click("Find my Safes");
    pickSafe();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/^This Safe has other signers\./)).toBeTruthy();
  });

  it("offers delegation to a typed address and adds the step", () => {
    render(<RegistrationPrototype />);
    click("Another Arbitrum One address…");
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("0x…"), {
      target: { value: "0xBBB" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(
      screen.getByText("Delegate the 100M ARB you hold to 0xBBB")
    ).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("0x…"), {
      target: { value: "" },
    });
    expect(screen.queryByText(/^Delegate the/)).toBeNull();
  });

  it("does not carry the tick over to another address typed after clearing", () => {
    render(<RegistrationPrototype />);
    click("Another Arbitrum One address…");
    const input = screen.getByPlaceholderText("0x…");
    fireEvent.change(input, { target: { value: "0xBBB" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "0xCCC" } });
    expect(screen.getByRole("checkbox")).toHaveProperty("checked", false);
    expect(screen.queryByText(/^Delegate the/)).toBeNull();
  });

  it("drops the tick when the typed address is edited", () => {
    render(<RegistrationPrototype />);
    click("Another Arbitrum One address…");
    const input = screen.getByPlaceholderText("0x…");
    fireEvent.change(input, { target: { value: "0xBBB" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(input, { target: { value: "0xBBC" } });
    expect(screen.getByRole("checkbox")).toHaveProperty("checked", false);
    expect(screen.queryByText(/^Delegate the/)).toBeNull();
  });
});

describe("RegistrationPrototype Safe segment of the bar", () => {
  it("leaves the Safe out of the bar until Find my Safes is clicked", () => {
    render(<RegistrationPrototype />);
    click("Owns a Safe that names nobody");
    expect(screen.getByRole("img").getAttribute("aria-label")).not.toMatch(
      /Safe/
    );
    expect(screen.queryByText("Safe's voting power")).toBeNull();

    click("Find my Safes");
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(
      /Safe's, not used: 5M ARB/
    );
    expect(screen.getByText("Safe's voting power")).toBeTruthy();
  });
});
