"use client";

import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { isLocalChainsEnabled, l2ChainId } from "@/config/chains";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import type { TimelockOperationInfo } from "@/hooks/use-timelock-operation";
import { addressesEqual } from "@/lib/address-utils";
import {
  computeOperationIds,
  encodeTimelockExecution,
  findKnownSalt,
  hasRetryableCalls,
  isKnownTimelock,
  matchEntryPoint,
  type TimelockExecution,
  timelockExecutionValue,
} from "@/lib/timelock-execution";
import { ADDRESSES } from "@gzeoneth/gov-tracker";
import { ReloadIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { type Address, formatEther, type Hex, parseAbi } from "viem";
import {
  useAccount,
  useEstimateGas,
  usePublicClient,
  useReadContract,
  useSendTransaction,
  useWaitForTransactionReceipt,
} from "wagmi";

/** Execute is only offered for the DAO's own L2 timelocks */
const DAO_L2_TIMELOCKS = [
  ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK,
  ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
];

/**
 * Whether the operation sits in one of the DAO's timelocks on its chain. The
 * local testnode deploys its own, so nothing is pinned there.
 */
function isDaoTimelock(timelockAddress: string, chainId: number): boolean {
  if (isLocalChainsEnabled()) return true;
  const timelocks =
    chainId === l2ChainId() ? DAO_L2_TIMELOCKS : [ADDRESSES.L1_TIMELOCK];
  return timelocks.some((timelock) =>
    addressesEqual(timelock, timelockAddress)
  );
}
const TIMELOCK_READ_ABI = parseAbi([
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);
// OpenZeppelin's getTimestamp: 0 for an unknown operation, 1 once executed,
// otherwise the time it becomes ready.
const UNSET_TIMESTAMP = BigInt(0);
const DONE_TIMESTAMP = BigInt(1);

interface ExecuteTimelockButtonProps {
  /** A discovered single operation, or an operation's full call list */
  operation: TimelockOperationInfo | TimelockExecution;
  onSuccess?: () => void;
}

function toExecution(
  operation: TimelockOperationInfo | TimelockExecution
): TimelockExecution {
  if ("calls" in operation) return operation;
  return {
    operationId: operation.operationId,
    timelockAddress: operation.timelockAddress,
    calls: [
      {
        target: operation.target,
        value: operation.value,
        data: operation.data,
      },
    ],
    predecessor: operation.predecessor,
  };
}

export function ExecuteTimelockButton({
  operation: input,
  onSuccess,
}: ExecuteTimelockButtonProps) {
  const { address, isConnected } = useAccount();
  const [customSalt, setCustomSalt] = useState("");

  // Keyed on content, so a caller rebuilding the object each render does not
  // re-run the hashing and the gas estimate.
  const executionKey = JSON.stringify(toExecution(input));
  const execution = useMemo(
    () => JSON.parse(executionKey) as TimelockExecution,
    [executionKey]
  );
  // An indexer operation names its chain. A discovered one comes from
  // CallScheduled logs read off the L2 provider, so it is on Arbitrum.
  const chainId = execution.chainId ?? l2ChainId();
  const { isWrongNetwork, isSwitching, ensure } = useEnsureChain(chainId);
  const client = usePublicClient({ chainId });
  // A discovered operation comes from a CallScheduled log, which any contract
  // can emit.
  const onDaoTimelock = isDaoTimelock(execution.timelockAddress, chainId);

  // Nothing is read, priced or sent for an address that is not one of the
  // governance timelocks on this chain.
  const isKnown = isKnownTimelock(execution.timelockAddress, chainId);
  const readiness = useReadContract({
    address: execution.timelockAddress as Address,
    abi: TIMELOCK_READ_ABI,
    functionName: "getTimestamp",
    args: [execution.operationId as Hex],
    chainId,
    query: { enabled: isKnown },
  });
  const readyAt = readiness.data;
  const isReady =
    isKnown &&
    readyAt !== undefined &&
    readyAt > DONE_TIMESTAMP &&
    readyAt <= BigInt(Math.floor(Date.now() / 1000));

  const knownSalt = useMemo(() => findKnownSalt(execution), [execution]);

  const needsCustomSalt = !knownSalt;

  const { validatedSalt, saltValidationError } = useMemo(() => {
    if (!needsCustomSalt || !customSalt) {
      return { validatedSalt: null, saltValidationError: null };
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(customSalt)) {
      return {
        validatedSalt: null,
        saltValidationError:
          "Salt must be a valid bytes32 (0x followed by 64 hex characters)",
      };
    }
    const entryPoint = matchEntryPoint(execution, customSalt);
    if (entryPoint) {
      return {
        validatedSalt: { salt: customSalt, entryPoint },
        saltValidationError: null,
      };
    }
    const ids = computeOperationIds(execution, customSalt);
    const computedId = ids.execute ?? ids.executeBatch;
    return {
      validatedSalt: null,
      saltValidationError: `Salt produces operation ID ${computedId.slice(0, 18)}... which doesn't match expected ${execution.operationId.slice(0, 18)}...`,
    };
  }, [needsCustomSalt, customSalt, execution]);

  const effectiveSalt = validatedSalt ?? knownSalt;

  const encoded = useMemo(
    () =>
      effectiveSalt && onDaoTimelock
        ? encodeTimelockExecution(
            execution,
            effectiveSalt.salt,
            effectiveSalt.entryPoint
          )
        : undefined,
    [effectiveSalt, onDaoTimelock, execution]
  );

  // The quote moves with the gas price when the execution creates retryable
  // tickets, and with the timelock's balance whenever the calls need ETH, so
  // it is read again while shown and the amount sent stays recent.
  const needsRequote =
    hasRetryableCalls(execution) ||
    execution.calls.some((call) => BigInt(call.value) > BigInt(0));
  const { data: value, error: valueError } = useQuery({
    queryKey: ["timelock-execution-value", chainId, executionKey],
    queryFn: () => timelockExecutionValue(execution, client!),
    enabled: !!client && onDaoTimelock && isReady,
    staleTime: needsRequote ? 30_000 : Infinity,
    refetchInterval: needsRequote ? 30_000 : false,
  });

  const prepared =
    encoded && value !== undefined ? { ...encoded, value } : undefined;

  const {
    error: estimateError,
    isError: isEstimateError,
    isLoading: isEstimating,
  } = useEstimateGas({
    account: address,
    to: prepared?.to,
    data: prepared?.data,
    value: prepared?.value,
    chainId,
    query: { enabled: !!prepared && isConnected && isReady },
  });

  const {
    data: txHash,
    isPending: isSending,
    sendTransaction,
    error: sendError,
  } = useSendTransaction();

  const { isLoading: isConfirming, isSuccess: isConfirmed } =
    useWaitForTransactionReceipt({
      hash: txHash,
      chainId,
    });

  // Once per transaction: callers may pass a new `onSuccess` on every render.
  const notifiedTxHash = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!isConfirmed || !txHash || notifiedTxHash.current === txHash) return;
    notifiedTxHash.current = txHash;
    toast.success("Timelock operation executed successfully!");
    onSuccess?.();
  }, [isConfirmed, txHash, onSuccess]);

  useEffect(() => {
    if (sendError) {
      toast.error(`Transaction failed: ${sendError.message}`);
    }
  }, [sendError]);

  // The switch button replaces Execute while the wallet is elsewhere; `ensure`
  // covers a wallet that moved since the last render.
  const handleExecute = async () => {
    if (!isReady || !prepared || isEstimateError) return;
    try {
      await ensure();
    } catch {
      return;
    }
    sendTransaction({
      to: prepared.to,
      data: prepared.data,
      value: prepared.value,
      chainId,
    });
  };

  if (!onDaoTimelock) return null;
  if (!isKnown) {
    return (
      <div className="text-xs text-muted-foreground">
        Execution is not offered: this app does not recognize the timelock at
        this address.
      </div>
    );
  }

  if (readiness.isError) {
    return (
      <div className="text-xs text-red-500" title={readiness.error?.message}>
        Could not read this operation from the timelock.
      </div>
    );
  }

  if (readyAt === undefined) {
    return (
      <Button size="sm" disabled>
        <ReloadIcon className="h-3 w-3 mr-1 animate-spin" />
        Checking...
      </Button>
    );
  }

  if (readyAt === UNSET_TIMESTAMP) {
    return (
      <div className="text-xs text-muted-foreground">
        The timelock has no such operation.
      </div>
    );
  }

  if (readyAt === DONE_TIMESTAMP) {
    return (
      <div className="text-xs text-muted-foreground">
        This operation has already been executed.
      </div>
    );
  }

  if (!isReady) {
    return (
      <div className="text-xs text-yellow-600 dark:text-yellow-400">
        Not ready until {new Date(Number(readyAt) * 1000).toLocaleString()}.
      </div>
    );
  }

  if (!isConnected) {
    return (
      <div className="text-xs text-muted-foreground">
        Connect wallet to execute
      </div>
    );
  }

  // An indexer operation brings its salt. If neither it nor the zero salt
  // produces the id, the calls do not belong to this operation.
  if (needsCustomSalt && execution.salt) {
    return (
      <div className="text-xs text-red-500">
        The indexer&apos;s data does not match this operation.
      </div>
    );
  }

  if (needsCustomSalt && !validatedSalt) {
    return (
      <div className="space-y-2">
        <div className="text-xs text-yellow-600 dark:text-yellow-400">
          Operation requires a non-zero salt
        </div>
        <div className="flex gap-2 items-start">
          <div className="flex-1 space-y-1">
            <Input
              type="text"
              placeholder="0x..."
              value={customSalt}
              onChange={(e) => setCustomSalt(e.target.value)}
              className="font-mono text-xs h-8"
            />
            {saltValidationError && (
              <div className="text-xs text-red-500">{saltValidationError}</div>
            )}
          </div>
        </div>
        <div className="text-xs text-muted-foreground">
          Expected operation ID: {execution.operationId.slice(0, 18)}...
        </div>
      </div>
    );
  }

  if (valueError) {
    return (
      <div className="text-xs text-red-500" title={valueError.message}>
        Cannot price the retryable tickets this execution creates
      </div>
    );
  }

  if (isEstimating) {
    return (
      <Button size="sm" disabled>
        <ReloadIcon className="h-3 w-3 mr-1 animate-spin" />
        Checking...
      </Button>
    );
  }

  if (isEstimateError && estimateError) {
    const errorMsg = estimateError.message.toLowerCase();
    if (
      errorMsg.includes("not ready") ||
      errorMsg.includes("operation is not ready")
    ) {
      return (
        <div className="text-xs text-yellow-600 dark:text-yellow-400">
          Operation not yet ready
        </div>
      );
    }
    if (
      errorMsg.includes("missing role") ||
      errorMsg.includes("accesscontrol")
    ) {
      return (
        <div className="text-xs text-muted-foreground">
          Execution restricted to authorized addresses
        </div>
      );
    }
    return (
      <div className="text-xs text-red-500" title={estimateError.message}>
        Cannot execute (simulation failed)
      </div>
    );
  }

  if (isSending || isConfirming) {
    return (
      <Button size="sm" disabled>
        <ReloadIcon className="h-3 w-3 mr-1 animate-spin" />
        {isConfirming ? "Confirming..." : "Executing..."}
      </Button>
    );
  }

  if (isConfirmed) {
    return (
      <Button size="sm" variant="outline" disabled>
        Executed ✓
      </Button>
    );
  }

  if (isWrongNetwork) {
    return (
      <Button
        size="sm"
        onClick={() => void ensure().catch(() => {})}
        disabled={isSwitching}
      >
        {isSwitching && <ReloadIcon className="h-3 w-3 mr-1 animate-spin" />}
        {chainId === l2ChainId() ? "Switch to Arbitrum" : "Switch to Ethereum"}
      </Button>
    );
  }

  const executeButton = (
    <Button
      size="sm"
      onClick={() => void handleExecute()}
      disabled={!prepared || isEstimateError}
    >
      Execute Operation
    </Button>
  );
  if (value === undefined || value === BigInt(0)) return executeButton;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {executeButton}
      <span className="text-xs text-muted-foreground">
        {`Sends ${formatEther(value)} ETH`}
      </span>
    </div>
  );
}
