// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AddressFormatToggle } from "./AddressFormatToggle";

const mocks = vi.hoisted(() => ({
  format: "short" as "short" | "full",
  set: vi.fn(),
}));
vi.mock("@/lib/address-format", () => ({
  useAddressFormat: () => mocks.format,
  setAddressFormat: mocks.set,
}));

describe("AddressFormatToggle", () => {
  beforeEach(() => {
    mocks.format = "short";
    mocks.set.mockReset();
  });

  it("marks the format in use", () => {
    const { rerender } = render(<AddressFormatToggle />);
    const short = screen.getByTestId("address-format-short");
    const full = screen.getByTestId("address-format-full");
    expect(short.getAttribute("aria-pressed")).toBe("true");
    expect(full.getAttribute("aria-pressed")).toBe("false");
    mocks.format = "full";
    rerender(<AddressFormatToggle />);
    expect(short.getAttribute("aria-pressed")).toBe("false");
    expect(full.getAttribute("aria-pressed")).toBe("true");
  });

  it("sets the format the user picks", () => {
    render(<AddressFormatToggle />);
    fireEvent.click(screen.getByTestId("address-format-full"));
    expect(mocks.set).toHaveBeenCalledWith("full");
    fireEvent.click(screen.getByTestId("address-format-short"));
    expect(mocks.set).toHaveBeenLastCalledWith("short");
  });

  it("is named for screen readers", () => {
    render(<AddressFormatToggle />);
    expect(screen.getByRole("group", { name: "Address format" })).toBeTruthy();
  });
});
