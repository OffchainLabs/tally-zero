// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { HttpRequestError } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DeploymentCheckError } from "@/lib/l1-voting/trust";

import { L1Registration } from "./L1Registration";

const { deployment, refetch, account, open } = vi.hoisted(() => ({
  deployment: vi.fn(),
  refetch: vi.fn(),
  account: { isConnected: true },
  open: vi.fn(),
}));

vi.mock("@/env", () => ({ env: {} }));
vi.mock("wagmi", () => ({ useAccount: () => account }));
vi.mock("@reown/appkit/react", () => ({ useAppKit: () => ({ open }) }));
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: deployment,
}));

function renderUnavailable(error?: Error) {
  deployment.mockReturnValue({ data: null, isPending: false, error, refetch });
  render(<L1Registration />);
  return screen.getByTestId("l1-registration-unavailable");
}

afterEach(() => {
  account.isConnected = true;
});

describe("pairing states", () => {
  it("says L1 voting is paused when the pin doesn't match the chain", () => {
    const notice = renderUnavailable(
      new DeploymentCheckError(["rollup: A vs B"])
    );
    expect(notice.textContent).toMatch(/^L1 voting is paused on this site\./);
    expect(notice.textContent).toContain(
      "add devmode=true to this page's address and check it in Settings."
    );
  });

  it("says L1 voting is not available while no deployment is pinned", () => {
    expect(renderUnavailable().textContent).toBe(
      "L1 voting is not available yet."
    );
  });

  it("keeps the RPC URL and request body out of registration errors", () => {
    const error = new HttpRequestError({
      url: "https://rpc.example/v2/KEY123",
      status: 429,
      body: { method: "eth_call", params: [] },
    });
    const notice = renderUnavailable(error);
    expect(notice.textContent).toContain(error.shortMessage);
    expect(notice.textContent).not.toMatch(/KEY123|rpc\.example|eth_call/);
  });

  it("says what failed when the deployment can't be read, and tries again", () => {
    const notice = renderUnavailable(
      new Error("HTTP request failed. Status: 429")
    );
    expect(notice.textContent).toBe(
      "Couldn't check the L1 voting contracts on Ethereum: HTTP request failed. Status: 429"
    );
    fireEvent.click(screen.getByText("Try again"));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("asks a visitor without a connected wallet to connect one", () => {
    account.isConnected = false;
    deployment.mockReturnValue({ data: {}, isPending: false, error: null });
    render(<L1Registration />);
    fireEvent.click(screen.getByRole("button", { name: "Connect Wallet" }));
    expect(open).toHaveBeenCalledOnce();
  });
});
