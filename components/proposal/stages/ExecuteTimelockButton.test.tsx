// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BigNumber } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ADDRESSES, hashOperation } from "@gzeoneth/gov-tracker";

import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import type { TimelockOperationInfo } from "@/hooks/use-timelock-operation";

import { ExecuteTimelockButton } from "./ExecuteTimelockButton";

/**
 * The executable operation sits in an L2 timelock, so `execute` must reach
 * Arbitrum. A wallet on Ethereum is asked to switch; nothing is sent to an
 * address that holds no timelock there.
 */

const EXECUTOR = "0x1111111111111111111111111111111111111111";
const ZERO_BYTES32 = `0x${"00".repeat(32)}`;

const mocks = vi.hoisted(() => ({
  sendTransaction: vi.fn(),
  switchChainAsync: vi.fn(),
  useAccount: vi.fn(),
  useBalance: vi.fn(),
  useChainId: vi.fn(),
  useEstimateGas: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("wagmi", () => ({
  useAccount: mocks.useAccount,
  useBalance: mocks.useBalance,
  useChainId: mocks.useChainId,
  useEstimateGas: mocks.useEstimateGas,
  useSendTransaction: () => ({
    data: undefined,
    isPending: false,
    sendTransaction: mocks.sendTransaction,
    error: null,
  }),
  useSwitchChain: () => ({
    switchChainAsync: mocks.switchChainAsync,
    isPending: false,
  }),
  useWaitForTransactionReceipt: mocks.useWaitForTransactionReceipt,
}));

const params = {
  target: EXECUTOR,
  value: "0",
  data: "0x",
  predecessor: ZERO_BYTES32,
};

const operation: TimelockOperationInfo = {
  ...params,
  operationId: hashOperation({
    ...params,
    value: BigNumber.from(0),
    salt: ZERO_BYTES32,
  }),
  delay: "0",
  txHash: ZERO_BYTES32,
  blockNumber: 1,
  timestamp: 1,
  timelockAddress: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
};

function connectOn(chainId: number) {
  mocks.useAccount.mockReturnValue({
    address: EXECUTOR,
    isConnected: true,
    chainId,
  });
  mocks.useChainId.mockReturnValue(chainId);
}

describe("ExecuteTimelockButton chain pinning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useEstimateGas.mockReturnValue({
      error: null,
      isError: false,
      isLoading: false,
    });
    mocks.useWaitForTransactionReceipt.mockReturnValue({
      isLoading: false,
      isSuccess: false,
    });
    mocks.switchChainAsync.mockResolvedValue(undefined);
    mocks.useBalance.mockReturnValue({
      data: undefined,
      isError: false,
      isLoading: false,
    });
    connectOn(ARBITRUM_CHAIN_ID);
  });

  afterEach(cleanup);

  it("sends the execution pinned to Arbitrum", async () => {
    const view = render(<ExecuteTimelockButton operation={operation} />);

    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ account: EXECUTOR, chainId: ARBITRUM_CHAIN_ID })
    );
    expect(mocks.useWaitForTransactionReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ chainId: ARBITRUM_CHAIN_ID })
    );
    fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));

    await waitFor(() =>
      expect(mocks.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          chainId: ARBITRUM_CHAIN_ID,
          to: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
        })
      )
    );
    expect(mocks.switchChainAsync).not.toHaveBeenCalled();
  });

  it("asks a wallet on Ethereum to switch instead of executing", async () => {
    connectOn(1);
    const view = render(<ExecuteTimelockButton operation={operation} />);

    expect(
      view.queryByRole("button", { name: "Execute Operation" })
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Switch to Arbitrum" }));

    await waitFor(() =>
      expect(mocks.switchChainAsync).toHaveBeenCalledWith({
        chainId: ARBITRUM_CHAIN_ID,
      })
    );
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });

  it("offers Execute on the Core timelock too, whatever the address case", async () => {
    const core = ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK.toLowerCase();
    const view = render(
      <ExecuteTimelockButton
        operation={{ ...operation, timelockAddress: core }}
      />
    );

    fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));

    await waitFor(() =>
      expect(mocks.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ chainId: ARBITRUM_CHAIN_ID, to: core })
      )
    );
  });

  it("offers nothing for an operation that is not on a DAO timelock", () => {
    const view = render(
      <ExecuteTimelockButton
        operation={{ ...operation, timelockAddress: EXECUTOR }}
      />
    );

    expect(view.container.textContent).toBe("");
    expect(view.queryByRole("button")).toBeNull();
    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ to: undefined, query: { enabled: false } })
    );
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });
});

/**
 * `execute` pays the scheduled value from the timelock's own balance and keeps
 * any msg.value, so the executor sends only what the timelock lacks.
 */
describe("ExecuteTimelockButton value", () => {
  const SCHEDULED = BigInt(5);
  const paying = (() => {
    const withValue = { ...params, value: SCHEDULED.toString() };
    return {
      ...operation,
      ...withValue,
      operationId: hashOperation({
        ...withValue,
        value: BigNumber.from(SCHEDULED),
        salt: ZERO_BYTES32,
      }),
    };
  })();

  function timelockHolds(value: bigint | undefined, state = {}) {
    mocks.useBalance.mockReturnValue({
      data: value === undefined ? undefined : { value },
      isError: false,
      isLoading: false,
      ...state,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useEstimateGas.mockReturnValue({
      error: null,
      isError: false,
      isLoading: false,
    });
    mocks.useWaitForTransactionReceipt.mockReturnValue({
      isLoading: false,
      isSuccess: false,
    });
    connectOn(ARBITRUM_CHAIN_ID);
  });

  afterEach(cleanup);

  async function executeSends(expected: bigint) {
    const view = render(<ExecuteTimelockButton operation={paying} />);
    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: expected, query: { enabled: true } })
    );
    fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));
    await waitFor(() =>
      expect(mocks.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ value: expected })
      )
    );
  }

  it("sends nothing when the timelock holds the value", async () => {
    timelockHolds(BigInt(10));
    await executeSends(BigInt(0));
    expect(mocks.useBalance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
        chainId: ARBITRUM_CHAIN_ID,
        query: expect.objectContaining({ enabled: true }),
      })
    );
  });

  it("sends only the part the timelock lacks", async () => {
    timelockHolds(BigInt(2));
    await executeSends(BigInt(3));
  });

  it("sends the whole value to an empty timelock, as before", async () => {
    timelockHolds(BigInt(0));
    await executeSends(SCHEDULED);
  });

  it("reads no balance for an operation without a value", async () => {
    const view = render(<ExecuteTimelockButton operation={operation} />);
    expect(mocks.useBalance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ enabled: false }),
      })
    );
    fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));
    await waitFor(() =>
      expect(mocks.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ value: BigInt(0) })
      )
    );
  });

  it("waits for the balance before offering Execute", () => {
    timelockHolds(undefined, { isLoading: true });
    const view = render(<ExecuteTimelockButton operation={paying} />);

    expect(view.getByRole("button", { name: "Checking..." })).toHaveProperty(
      "disabled",
      true
    );
    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { enabled: false } })
    );
  });

  it("offers no Execute when the balance cannot be read", () => {
    timelockHolds(undefined, { isError: true });
    const view = render(<ExecuteTimelockButton operation={paying} />);

    expect(view.getByText("Cannot read the timelock's balance")).toBeTruthy();
    expect(view.queryByRole("button")).toBeNull();
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });
});
