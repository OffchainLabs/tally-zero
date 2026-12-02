// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import {
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type Hex,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ADDRESSES } from "@gzeoneth/gov-tracker";

import type { TimelockExecution } from "@/lib/timelock-execution";

import { ExecuteTimelockButton } from "./ExecuteTimelockButton";

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  ensure: vi.fn(),
  sendTransaction: vi.fn(),
  useEstimateGas: vi.fn(),
  usePublicClient: vi.fn(),
  useEnsureChain: vi.fn(),
  toastSuccess: vi.fn(),
  getGasPrice: vi.fn(),
  isWrongNetwork: false,
  estimate: { error: null, isError: false, isLoading: false } as {
    error: Error | null;
    isError: boolean;
    isLoading: boolean;
  },
  sentHash: undefined as Hex | undefined,
  isConfirmed: false,
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: (chainId: number) => {
    mocks.useEnsureChain(chainId);
    return {
      ensure: mocks.ensure,
      isWrongNetwork: mocks.isWrongNetwork,
      isSwitching: false,
    };
  },
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ isConnected: true }),
  useEstimateGas: (args: unknown) => {
    mocks.useEstimateGas(args);
    return mocks.estimate;
  },
  usePublicClient: (args: unknown) => {
    mocks.usePublicClient(args);
    return { getGasPrice: mocks.getGasPrice, readContract: vi.fn() };
  },
  useSendTransaction: () => ({
    data: mocks.sentHash,
    isPending: false,
    sendTransaction: mocks.sendTransaction,
    error: null,
  }),
  useWaitForTransactionReceipt: () => ({
    isLoading: false,
    isSuccess: mocks.isConfirmed,
  }),
}));

const TIMELOCK_ABI = parseAbi([
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);
const TIMELOCK = getAddress(ADDRESSES.L1_TIMELOCK);
const TARGET = getAddress("0x00000000000000000000000000000000000000a1");
const SALT = `0x${"22".repeat(32)}` as Hex;
const ZERO = `0x${"0".repeat(64)}` as Hex;

// A governor queues even a single call as a batch.
const execution: TimelockExecution = {
  operationId: keccak256(
    encodeAbiParameters(
      parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
      [[TARGET], [BigInt(3)], ["0xabcd"], ZERO, SALT]
    )
  ),
  timelockAddress: TIMELOCK,
  calls: [{ target: TARGET, value: "3", data: "0xabcd" }],
  predecessor: ZERO,
  salt: SALT,
  chainId: 1,
};

function renderButton(operation: TimelockExecution, onSuccess?: () => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (callback?: () => void) => (
    <QueryClientProvider client={client}>
      <ExecuteTimelockButton operation={operation} onSuccess={callback} />
    </QueryClientProvider>
  );
  const view = render(tree(onSuccess));
  return {
    ...view,
    rerenderWith: (callback: () => void) => view.rerender(tree(callback)),
  };
}

// A call to the L1 timelock's retryable magic address, priced at execution
const RETRYABLE_DATA = "0x1234" as Hex;
const retryableExecution: TimelockExecution = {
  ...execution,
  operationId: keccak256(
    encodeAbiParameters(
      parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
      [
        [ADDRESSES.RETRYABLE_TICKET_MAGIC as Hex],
        [BigInt(0)],
        [RETRYABLE_DATA],
        ZERO,
        SALT,
      ]
    )
  ),
  calls: [
    {
      target: ADDRESSES.RETRYABLE_TICKET_MAGIC,
      value: "0",
      data: RETRYABLE_DATA,
    },
  ],
};

describe("ExecuteTimelockButton with an indexer operation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensure.mockResolvedValue(undefined);
    mocks.getGasPrice.mockResolvedValue(BigInt(1));
    mocks.isWrongNetwork = false;
    mocks.estimate = { error: null, isError: false, isLoading: false };
    mocks.sentHash = undefined;
    mocks.isConfirmed = false;
  });
  afterEach(cleanup);

  it("executes the batch with the known salt on the operation's chain", async () => {
    const { getByText } = renderButton(execution);

    await waitFor(() => getByText("Execute Operation"));
    expect(mocks.useEnsureChain).toHaveBeenCalledWith(1);
    expect(mocks.usePublicClient).toHaveBeenCalledWith({ chainId: 1 });
    await waitFor(() =>
      expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
        expect.objectContaining({ chainId: 1, value: BigInt(3) })
      )
    );

    await act(async () => {
      fireEvent.click(getByText("Execute Operation"));
    });

    expect(mocks.ensure).toHaveBeenCalled();
    const sent = mocks.sendTransaction.mock.calls[0][0];
    expect(sent).toMatchObject({ to: TIMELOCK, value: BigInt(3), chainId: 1 });
    const decoded = decodeFunctionData({ abi: TIMELOCK_ABI, data: sent.data });
    expect(decoded.functionName).toBe("executeBatch");
    expect(decoded.args).toEqual([
      [TARGET],
      [BigInt(3)],
      ["0xabcd"],
      ZERO,
      SALT,
    ]);
  });

  it("offers nothing on Ethereum for a timelock that is not the DAO's", () => {
    const { container } = renderButton({
      ...execution,
      timelockAddress: ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK,
    });

    expect(container.textContent).toBe("");
  });

  it("asks for the salt when the indexer's does not produce the id", () => {
    const { getByText } = renderButton({
      ...execution,
      salt: `0x${"33".repeat(32)}`,
    });
    expect(getByText("Operation requires a non-zero salt")).toBeTruthy();
  });

  it("does not send when the wallet refuses to switch chains", async () => {
    mocks.ensure.mockRejectedValue(new Error("rejected"));
    const { getByText } = renderButton(execution);
    await waitFor(() =>
      expect(
        (getByText("Execute Operation") as HTMLButtonElement).disabled
      ).toBe(false)
    );
    await act(async () => {
      fireEvent.click(getByText("Execute Operation"));
    });
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });

  it("offers no enabled Execute and sends nothing when the gas estimate fails", async () => {
    mocks.estimate = {
      error: new Error("execution reverted"),
      isError: true,
      isLoading: false,
    };
    const { queryByText } = renderButton(execution);
    await waitFor(() =>
      expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
        expect.objectContaining({ value: BigInt(3) })
      )
    );

    expect(queryByText("Cannot execute (simulation failed)")).toBeTruthy();
    const button = queryByText("Execute Operation") as HTMLButtonElement | null;
    if (button) {
      expect(button.disabled).toBe(true);
      await act(async () => {
        fireEvent.click(button);
      });
    }
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });

  it("says so when the retryable tickets cannot be priced", async () => {
    mocks.getGasPrice.mockRejectedValue(new Error("rpc down"));
    const { findByText, queryByText } = renderButton(retryableExecution);

    expect(
      await findByText(
        "Cannot price the retryable tickets this execution creates"
      )
    ).toBeTruthy();
    expect(queryByText("Execute Operation")).toBeNull();
  });

  it("asks a wallet on another chain to switch to Ethereum for an L1 operation", () => {
    mocks.isWrongNetwork = true;
    const { getByText, queryByText } = renderButton(execution);

    expect(getByText("Switch to Ethereum")).toBeTruthy();
    expect(queryByText("Switch to Arbitrum")).toBeNull();
  });

  it("notifies once per confirmed transaction however often it re-renders", () => {
    mocks.sentHash = `0x${"ab".repeat(32)}`;
    mocks.isConfirmed = true;
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();

    const { rerenderWith } = renderButton(execution, first);
    rerenderWith(second);
    rerenderWith(third);

    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(
      first.mock.calls.length +
        second.mock.calls.length +
        third.mock.calls.length
    ).toBe(1);
  });
});
