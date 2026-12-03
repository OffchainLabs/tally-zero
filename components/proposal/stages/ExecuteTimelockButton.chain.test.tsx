// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BigNumber } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ADDRESSES,
  hashOperation,
  prepareTimelockExecuteCalldata,
} from "@gzeoneth/gov-tracker";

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
  useChainId: vi.fn(),
  useEstimateGas: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
  useReadContract: vi.fn(),
  getBalance: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("wagmi", () => ({
  useAccount: mocks.useAccount,
  useChainId: mocks.useChainId,
  useEstimateGas: mocks.useEstimateGas,
  usePublicClient: () => ({
    getGasPrice: async () => BigInt(1),
    readContract: vi.fn(),
    getBalance: mocks.getBalance,
  }),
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
  useReadContract: mocks.useReadContract,
}));

const params = {
  target: EXECUTOR,
  value: "0",
  data: "0x",
  predecessor: ZERO_BYTES32,
};

function operationWithValue(value: string): TimelockOperationInfo {
  return {
    ...params,
    value,
    operationId: hashOperation({
      ...params,
      value: BigNumber.from(value),
      salt: ZERO_BYTES32,
    }),
    delay: "0",
    txHash: ZERO_BYTES32,
    blockNumber: 1,
    timestamp: 1,
    timelockAddress: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
  };
}

const operation = operationWithValue("0");

// The transaction the tracker sent before indexer operations existed
function sentOnMain(op: TimelockOperationInfo) {
  const before = prepareTimelockExecuteCalldata(
    op.timelockAddress,
    {
      target: op.target,
      value: BigNumber.from(op.value),
      data: op.data,
      predecessor: op.predecessor,
      salt: ZERO_BYTES32,
    },
    op.operationId
  );
  return {
    to: before.to,
    data: before.data,
    value: BigInt(before.value),
    chainId: ARBITRUM_CHAIN_ID,
  };
}

function connectOn(chainId: number) {
  mocks.useAccount.mockReturnValue({
    address: EXECUTOR,
    isConnected: true,
    chainId,
  });
  mocks.useChainId.mockReturnValue(chainId);
}

function renderButton(op: TimelockOperationInfo = operation) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ExecuteTimelockButton operation={op} />
    </QueryClientProvider>
  );
}

async function clickExecute(view: ReturnType<typeof renderButton>) {
  await waitFor(() =>
    expect(
      (
        view.getByRole("button", {
          name: "Execute Operation",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(false)
  );
  fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));
  await waitFor(() => expect(mocks.sendTransaction).toHaveBeenCalled());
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
    mocks.getBalance.mockResolvedValue(BigInt(0));
    // The timelock reports the operation ready since long ago
    mocks.useReadContract.mockReturnValue({
      data: BigInt(1_600_000_000),
      isError: false,
      error: null,
    });
    connectOn(ARBITRUM_CHAIN_ID);
  });

  afterEach(cleanup);

  it("sends the execution pinned to Arbitrum", async () => {
    const view = renderButton();

    // The value to send is read first, so the button enables a tick later.
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Execute Operation",
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false)
    );
    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ account: EXECUTOR, chainId: ARBITRUM_CHAIN_ID })
    );
    expect(mocks.useWaitForTransactionReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ chainId: ARBITRUM_CHAIN_ID })
    );
    expect(mocks.useReadContract).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
        chainId: ARBITRUM_CHAIN_ID,
      })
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

    expect(mocks.sendTransaction).toHaveBeenCalledWith(sentOnMain(operation));
    // An operation without value needs no balance
    expect(mocks.getBalance).not.toHaveBeenCalled();
  });

  it("sends a scheduled value from an empty timelock as before", async () => {
    const op = operationWithValue("7");
    await clickExecute(renderButton(op));

    expect(mocks.getBalance).toHaveBeenCalledWith({
      address: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
    });
    expect(mocks.sendTransaction).toHaveBeenCalledWith(sentOnMain(op));
    expect(sentOnMain(op).value).toBe(BigInt(7));
  });

  it("sends no value when the timelock already holds it", async () => {
    mocks.getBalance.mockResolvedValue(BigInt(100));
    const op = operationWithValue("7");
    await clickExecute(renderButton(op));

    expect(mocks.sendTransaction).toHaveBeenCalledWith({
      ...sentOnMain(op),
      value: BigInt(0),
    });
  });

  it("asks a wallet on Ethereum to switch instead of executing", async () => {
    connectOn(1);
    const view = renderButton();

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
    const view = renderButton({ ...operation, timelockAddress: core });

    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Execute Operation",
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false)
    );
    fireEvent.click(view.getByRole("button", { name: "Execute Operation" }));

    await waitFor(() =>
      expect(mocks.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ chainId: ARBITRUM_CHAIN_ID, to: core })
      )
    );
  });

  it("says execution is not offered for an operation that is not on a DAO timelock", () => {
    const view = renderButton({
      ...operation,
      timelockAddress: EXECUTOR,
    });

    expect(view.container.textContent).toBe(
      "Execution is not offered: this app does not recognize the timelock at this address."
    );
    expect(view.queryByRole("button")).toBeNull();
    expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { enabled: false } })
    );
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });
});
