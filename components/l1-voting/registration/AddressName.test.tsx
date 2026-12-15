// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AddressName, NAME_FROM } from "./AddressName";

const mocks = vi.hoisted(() => ({
  connected: undefined as string | undefined,
  name: null as { name: string; from: "ens" | "profile" } | null,
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: mocks.connected }),
}));
vi.mock("@/hooks/use-profile-name", () => ({
  useProfileName: () => mocks.name,
}));

const ADDRESS = getAddress("0x5e88f73b2c6d0e91a4b8c3f57e02d69b1a4c20bd");

describe("AddressName", () => {
  beforeEach(() => {
    mocks.connected = undefined;
    mocks.name = null;
  });

  it("prints the whole address, linked to the chain's explorer", () => {
    render(<AddressName address={ADDRESS} on="ethereum" />);
    const link = screen.getByRole("link");
    expect(link.textContent).toBe(ADDRESS);
    expect(link.getAttribute("href")).toBe(
      `https://etherscan.io/address/${ADDRESS}`
    );
  });

  it("puts an ENS name after the address and says it's one", () => {
    mocks.name = { name: "treasury.eth", from: "ens" };
    const { container } = render(
      <AddressName address={ADDRESS} on="arbitrum" />
    );
    expect(container.textContent).toBe(`${ADDRESS} (treasury.eth, ENS name)`);
    const label = container.querySelector("[data-address-label]");
    expect(label?.getAttribute("title")).toBe(NAME_FROM.ens.hint);
  });

  it("says a profile name was set by the address on its delegate profile", () => {
    mocks.name = { name: "Treasury Safe", from: "profile" };
    const { container } = render(
      <AddressName address={ADDRESS} on="arbitrum" />
    );
    expect(container.textContent).toBe(
      `${ADDRESS} (Treasury Safe, set by this address on its delegate profile)`
    );
    const label = container.querySelector("[data-address-label]");
    expect(label?.getAttribute("title")).toBe(NAME_FROM.profile.hint);
  });

  it("prints the whole address with no link inside a control", () => {
    mocks.name = { name: "treasury.eth", from: "ens" };
    const { container } = render(
      <AddressName address={ADDRESS} on="arbitrum" link={false} />
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe(`${ADDRESS} (treasury.eth, ENS name)`);
  });

  it("shows the connected wallet as a pill", () => {
    mocks.connected = ADDRESS;
    mocks.name = { name: "Treasury Safe", from: "profile" };
    render(<AddressName address={ADDRESS} on="arbitrum" />);
    expect(screen.getByRole("link").textContent).toBe("Connected wallet");
  });
});
