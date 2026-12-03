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

import type { TimelockOperationInfo } from "@/hooks/use-timelock-operation";
import type {
  KnownTimelock,
  TimelockExecution,
} from "@/lib/timelock-execution";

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
  readContract: vi.fn(),
  getBalance: vi.fn(),
  isWrongNetwork: false,
  estimate: { error: null, isError: false, isLoading: false } as {
    error: Error | null;
    isError: boolean;
    isLoading: boolean;
  },
  sentHash: undefined as Hex | undefined,
  isConfirmed: false,
  useReadContract: vi.fn(),
  readiness: { data: undefined, isError: false, error: null } as {
    data: bigint | undefined;
    isError: boolean;
    error: Error | null;
  },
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
    return {
      getGasPrice: mocks.getGasPrice,
      readContract: mocks.readContract,
      getBalance: mocks.getBalance,
    };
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
  useReadContract: (args: unknown) => {
    mocks.useReadContract(args);
    return mocks.readiness;
  },
}));

const TIMELOCK_ABI = parseAbi([
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);
const TIMELOCK = getAddress(ADDRESSES.L1_TIMELOCK);
const UNKNOWN_TIMELOCK = getAddress(
  "0x0000000000000000000000000000000000000ae1"
);
const TARGET = getAddress("0x00000000000000000000000000000000000000a1");
const SALT = `0x${"22".repeat(32)}` as Hex;
const ZERO = `0x${"0".repeat(64)}` as Hex;
// getTimestamp results: OpenZeppelin's markers, and a time long past
const UNSET = BigInt(0);
const DONE = BigInt(1);
const READY_SINCE = BigInt(1_600_000_000);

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

function renderButton(
  operation: TimelockExecution,
  onSuccess?: () => void,
  governorTimelock?: KnownTimelock
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (callback?: () => void) => (
    <QueryClientProvider client={client}>
      <ExecuteTimelockButton
        operation={operation}
        onSuccess={callback}
        governorTimelock={governorTimelock}
      />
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
    mocks.getBalance.mockResolvedValue(BigInt(0));
    mocks.isWrongNetwork = false;
    mocks.estimate = { error: null, isError: false, isLoading: false };
    mocks.sentHash = undefined;
    mocks.isConfirmed = false;
    mocks.readiness = { data: READY_SINCE, isError: false, error: null };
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

  it("executes on the L1 voting governor's timelock when it is given", async () => {
    // The same operation, on a timelock no constant names
    const operationId = keccak256(
      encodeAbiParameters(
        parseAbiParameters("address[], uint256[], bytes[], bytes32, bytes32"),
        [[TARGET], [BigInt(3)], ["0xabcd"], ZERO, SALT]
      )
    );
    const onGovernorTimelock = {
      ...execution,
      operationId,
      timelockAddress: UNKNOWN_TIMELOCK,
    };

    const withoutIt = renderButton(onGovernorTimelock);
    expect(
      withoutIt.getByText(
        "Execution is not offered: this app does not recognize the timelock at this address."
      )
    ).toBeTruthy();
    cleanup();

    const { getByText } = renderButton(onGovernorTimelock, undefined, {
      address: UNKNOWN_TIMELOCK,
      chainId: 1,
    });
    await waitFor(() => getByText("Execute Operation"));
    await waitFor(() =>
      expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
        expect.objectContaining({ to: UNKNOWN_TIMELOCK, value: BigInt(3) })
      )
    );
    expect(mocks.useReadContract).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: UNKNOWN_TIMELOCK,
        chainId: 1,
        query: expect.objectContaining({ enabled: true }),
      })
    );
    await act(async () => {
      fireEvent.click(getByText("Execute Operation"));
    });
    expect(mocks.sendTransaction.mock.calls[0][0]).toMatchObject({
      to: UNKNOWN_TIMELOCK,
      chainId: 1,
    });
  });

  it("says the indexer's data does not match when its salt does not produce the id", () => {
    const { getByText, queryByRole, queryByText } = renderButton({
      ...execution,
      salt: `0x${"33".repeat(32)}`,
    });
    expect(
      getByText("The indexer's data does not match this operation.")
    ).toBeTruthy();
    expect(queryByText("Operation requires a non-zero salt")).toBeNull();
    expect(queryByRole("textbox")).toBeNull();
    expect(queryByRole("button")).toBeNull();
  });

  it("still asks for the salt on a discovered operation, whose salt is unknown", () => {
    const discovered: TimelockOperationInfo = {
      operationId: `0x${"44".repeat(32)}`,
      target: TARGET,
      value: "0",
      data: "0x",
      predecessor: ZERO,
      delay: "0",
      txHash: ZERO,
      blockNumber: 1,
      timestamp: 1,
      timelockAddress: ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
    };
    const client = new QueryClient();
    const { getByText, getByRole } = render(
      <QueryClientProvider client={client}>
        <ExecuteTimelockButton operation={discovered} />
      </QueryClientProvider>
    );
    expect(getByText("Operation requires a non-zero salt")).toBeTruthy();
    expect(getByRole("textbox")).toBeTruthy();
  });

  it("reads readiness from the timelock on its chain", async () => {
    renderButton(execution);
    expect(mocks.useReadContract).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: TIMELOCK,
        functionName: "getTimestamp",
        args: [execution.operationId],
        chainId: 1,
        query: expect.objectContaining({ enabled: true }),
      })
    );
  });

  it.each([
    ["an address that is not a governance timelock", UNKNOWN_TIMELOCK, 1],
    [
      "a governance timelock on another chain",
      ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
      1,
    ],
  ])(
    "offers nothing, reads nothing and sends nothing for %s",
    async (_label, timelockAddress, chainId) => {
      // A retryable call, so a value query that ran would read the gas price
      const { getByText, queryByRole } = renderButton({
        ...retryableExecution,
        timelockAddress,
        chainId,
      });

      expect(
        getByText(
          "Execution is not offered: this app does not recognize the timelock at this address."
        )
      ).toBeTruthy();
      expect(queryByRole("button")).toBeNull();
      // Give a value query that should not run the time to settle
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(mocks.useReadContract).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ enabled: false }),
        })
      );
      expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ enabled: false }),
        })
      );
      expect(mocks.getGasPrice).not.toHaveBeenCalled();
      expect(mocks.sendTransaction).not.toHaveBeenCalled();
    }
  );

  it("checks while the timelock read is pending", () => {
    mocks.readiness = { data: undefined, isError: false, error: null };
    const { getByRole, queryByText } = renderButton(execution);
    const button = getByRole("button") as HTMLButtonElement;
    expect(button.textContent).toContain("Checking...");
    expect(button.disabled).toBe(true);
    expect(queryByText("Execute Operation")).toBeNull();
  });

  it("offers nothing when the timelock cannot be read", () => {
    mocks.readiness = {
      data: undefined,
      isError: true,
      error: new Error("rpc down"),
    };
    const { getByText, queryByRole } = renderButton(execution);
    expect(
      getByText("Could not read this operation from the timelock.")
    ).toBeTruthy();
    expect(queryByRole("button")).toBeNull();
  });

  it("offers nothing for an operation the timelock does not have", () => {
    mocks.readiness = { data: UNSET, isError: false, error: null };
    const { getByText, queryByRole } = renderButton(execution);
    expect(getByText("The timelock has no such operation.")).toBeTruthy();
    expect(queryByRole("button")).toBeNull();
  });

  it("says an executed operation is done", () => {
    mocks.readiness = { data: DONE, isError: false, error: null };
    const { getByText, queryByRole } = renderButton(execution);
    expect(getByText("This operation has already been executed.")).toBeTruthy();
    expect(queryByRole("button")).toBeNull();
  });

  it("says when an operation becomes ready", () => {
    const readyAt = BigInt(Math.floor(Date.now() / 1000) + 3600);
    mocks.readiness = { data: readyAt, isError: false, error: null };
    const { getByText, queryByText } = renderButton(execution);
    expect(
      getByText(
        `Not ready until ${new Date(Number(readyAt) * 1000).toLocaleString()}.`
      )
    ).toBeTruthy();
    expect(queryByText("Execute Operation")).toBeNull();
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
  });

  it("re-prices a retryable about every 30 seconds while it is shown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const ticket = encodeAbiParameters(
        parseAbiParameters(
          "address, address, uint256, uint256, uint256, bytes"
        ),
        [
          ADDRESSES.ARB1_DELAYED_INBOX as Hex,
          TARGET,
          BigInt(0),
          BigInt(0),
          BigInt(0),
          "0x",
        ]
      );
      mocks.readContract.mockResolvedValue(BigInt(5));
      renderButton({
        ...execution,
        operationId: keccak256(
          encodeAbiParameters(
            parseAbiParameters(
              "address[], uint256[], bytes[], bytes32, bytes32"
            ),
            [
              [ADDRESSES.RETRYABLE_TICKET_MAGIC as Hex],
              [BigInt(0)],
              [ticket],
              ZERO,
              SALT,
            ]
          )
        ),
        calls: [
          {
            target: ADDRESSES.RETRYABLE_TICKET_MAGIC,
            value: "0",
            data: ticket,
          },
        ],
      });
      await waitFor(() => expect(mocks.getGasPrice).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await waitFor(() => expect(mocks.getGasPrice).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing and shows no amount when the timelock holds the ETH", async () => {
    mocks.getBalance.mockResolvedValue(BigInt(10));
    const { getByText, queryByText } = renderButton(execution);
    await waitFor(() =>
      expect(mocks.useEstimateGas).toHaveBeenLastCalledWith(
        expect.objectContaining({ value: BigInt(0) })
      )
    );
    expect(queryByText(/^Sends /)).toBeNull();

    await act(async () => {
      fireEvent.click(getByText("Execute Operation"));
    });
    expect(mocks.sendTransaction.mock.calls[0][0]).toMatchObject({
      to: TIMELOCK,
      value: BigInt(0),
      chainId: 1,
    });
  });

  it("sends and shows only the part the timelock lacks", async () => {
    mocks.getBalance.mockResolvedValue(BigInt(1));
    const { findByText } = renderButton(execution);
    expect(await findByText("Sends 0.000000000000000002 ETH")).toBeTruthy();
  });

  it("re-reads the timelock's balance about every 30 seconds when the calls carry value", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderButton(execution);
      await waitFor(() => expect(mocks.getBalance).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await waitFor(() => expect(mocks.getBalance).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the ETH the execution sends", async () => {
    const { findByText } = renderButton(execution);
    expect(await findByText("Sends 0.000000000000000003 ETH")).toBeTruthy();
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
