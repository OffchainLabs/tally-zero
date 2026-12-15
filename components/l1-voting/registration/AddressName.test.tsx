// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AddressName, NAME_HINT } from "./AddressName";

const mocks = vi.hoisted(() => ({
  connected: undefined as string | undefined,
  label: null as string | null,
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: mocks.connected }),
}));
vi.mock("@/lib/delegate-cache", () => ({
  useAddressDisplayRecord: () =>
    mocks.label === null ? null : { label: mocks.label },
}));

const ADDRESS = getAddress("0x5e88f73b2c6d0e91a4b8c3f57e02d69b1a4c20bd");

describe("AddressName", () => {
  beforeEach(() => {
    mocks.connected = undefined;
    mocks.label = null;
  });

  it("prints the whole address, linked to the chain's explorer", () => {
    render(<AddressName address={ADDRESS} on="ethereum" />);
    const link = screen.getByRole("link");
    expect(link.textContent).toBe(ADDRESS);
    expect(link.getAttribute("href")).toBe(
      `https://etherscan.io/address/${ADDRESS}`
    );
  });

  it("puts a display name after the address, marked as the owner's choice", () => {
    mocks.label = "Treasury Safe";
    const { container } = render(
      <AddressName address={ADDRESS} on="arbitrum" />
    );
    expect(container.textContent).toBe(`${ADDRESS} (Treasury Safe)`);
    const label = container.querySelector("[data-address-label]");
    expect(label?.getAttribute("title")).toBe(NAME_HINT);
  });

  it("prints the whole address with no link inside a control", () => {
    mocks.label = "Treasury Safe";
    const { container } = render(
      <AddressName address={ADDRESS} on="arbitrum" link={false} />
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe(`${ADDRESS} (Treasury Safe)`);
  });

  it("shows the connected wallet as a pill", () => {
    mocks.connected = ADDRESS;
    mocks.label = "Treasury Safe";
    render(<AddressName address={ADDRESS} on="arbitrum" />);
    expect(screen.getByRole("link").textContent).toBe("Connected wallet");
  });
});
