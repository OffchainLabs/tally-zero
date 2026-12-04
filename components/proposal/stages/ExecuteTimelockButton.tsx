"use client";

import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import type { TimelockOperationInfo } from "@/hooks/use-timelock-operation";
import { addressesEqual } from "@/lib/address-utils";
import {
  ADDRESSES,
  hashOperation,
  prepareTimelockExecuteCalldata,
  validateSalt,
} from "@gzeoneth/gov-tracker";
import { ReloadIcon } from "@radix-ui/react-icons";
import { BigNumber } from "ethers";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  useAccount,
  useBalance,
  useEstimateGas,
  useSendTransaction,
  useWaitForTransactionReceipt,
} from "wagmi";

const ZERO_BYTES32 =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Execute is only offered for the DAO's own L2 timelocks */
const DAO_L2_TIMELOCKS = [
  ADDRESSES.L2_CONSTITUTIONAL_TIMELOCK,
  ADDRESSES.L2_NON_CONSTITUTIONAL_TIMELOCK,
];

interface ExecuteTimelockButtonProps {
  operation: TimelockOperationInfo;
  onSuccess?: () => void;
}

export function ExecuteTimelockButton({
  operation,
  onSuccess,
}: ExecuteTimelockButtonProps) {
  const { address, isConnected } = useAccount();
  // Operations come from CallScheduled logs read off the L2 provider, and the
  // button only shows under the L2 timelock stage, so this is always Arbitrum.
  const { isWrongNetwork, isSwitching, ensure } =
    useEnsureChain(ARBITRUM_CHAIN_ID);
  const [customSalt, setCustomSalt] = useState("");
  // The operation comes from a CallScheduled log, which any contract can emit.
  const isDaoTimelock = DAO_L2_TIMELOCKS.some((timelock) =>
    addressesEqual(timelock, operation.timelockAddress)
  );

  const baseParams = useMemo(
    () => ({
      target: operation.target,
      value: BigNumber.from(operation.value),
      data: operation.data,
      predecessor: operation.predecessor,
    }),
    [operation.target, operation.value, operation.data, operation.predecessor]
  );

  const zeroSaltMatches = useMemo(
    () =>
      validateSalt(operation.operationId, {
        ...baseParams,
        salt: ZERO_BYTES32,
      }),
    [operation.operationId, baseParams]
  );

  const needsCustomSalt = !zeroSaltMatches;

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
    if (
      validateSalt(operation.operationId, { ...baseParams, salt: customSalt })
    ) {
      return { validatedSalt: customSalt, saltValidationError: null };
    }
    const computedId = hashOperation({ ...baseParams, salt: customSalt });
    return {
      validatedSalt: null,
      saltValidationError: `Salt produces operation ID ${computedId.slice(0, 18)}... which doesn't match expected ${operation.operationId.slice(0, 18)}...`,
    };
  }, [needsCustomSalt, customSalt, operation.operationId, baseParams]);

  const effectiveSalt =
    validatedSalt ?? (zeroSaltMatches ? ZERO_BYTES32 : null);

  const prepared = useMemo(() => {
    if (!effectiveSalt || !isDaoTimelock) return undefined;
    return prepareTimelockExecuteCalldata(
      operation.timelockAddress,
      { ...baseParams, salt: effectiveSalt },
      operation.operationId
    );
  }, [
    effectiveSalt,
    isDaoTimelock,
    operation.timelockAddress,
    operation.operationId,
    baseParams,
  ]);

  // `execute` pays the call from the timelock's own balance and keeps any
  // msg.value, so the executor only adds what the timelock lacks.
  const scheduledValue = BigInt(prepared?.value ?? "0");
  const needsEth = scheduledValue > BigInt(0);
  const {
    data: timelockBalance,
    isError: isBalanceError,
    isLoading: isBalanceLoading,
  } = useBalance({
    address: operation.timelockAddress as `0x${string}`,
    chainId: ARBITRUM_CHAIN_ID,
    query: {
      enabled: !!prepared && needsEth,
      // The balance moves, so the amount sent stays recent
      refetchInterval: 30_000,
    },
  });
  const shortfall = !needsEth
    ? BigInt(0)
    : timelockBalance === undefined
      ? undefined
      : scheduledValue > timelockBalance.value
        ? scheduledValue - timelockBalance.value
        : BigInt(0);

  const {
    error: estimateError,
    isError: isEstimateError,
    isLoading: isEstimating,
  } = useEstimateGas({
    account: address,
    chainId: ARBITRUM_CHAIN_ID,
    to: prepared?.to,
    data: prepared?.data,
    value: shortfall,
    query: { enabled: !!prepared && isConnected && shortfall !== undefined },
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
      chainId: ARBITRUM_CHAIN_ID,
    });

  useEffect(() => {
    if (isConfirmed && txHash) {
      toast.success("Timelock operation executed successfully!");
      onSuccess?.();
    }
  }, [isConfirmed, txHash, onSuccess]);

  useEffect(() => {
    if (sendError) {
      toast.error(`Transaction failed: ${sendError.message}`);
    }
  }, [sendError]);

  // Only reachable on the right network: the switch button replaces Execute
  // while the wallet is elsewhere.
  const handleExecute = () => {
    if (!prepared || isEstimateError || shortfall === undefined) return;
    sendTransaction({
      chainId: ARBITRUM_CHAIN_ID,
      to: prepared.to,
      data: prepared.data,
      value: shortfall,
    });
  };

  if (!isDaoTimelock) return null;

  if (!isConnected) {
    return (
      <div className="text-xs text-muted-foreground">
        Connect wallet to execute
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
          Expected operation ID: {operation.operationId.slice(0, 18)}...
        </div>
      </div>
    );
  }

  if (needsEth && isBalanceError) {
    return (
      <div className="text-xs text-red-500">
        Cannot read the timelock&apos;s balance
      </div>
    );
  }

  if (isEstimating || (needsEth && isBalanceLoading)) {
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
        Switch to Arbitrum
      </Button>
    );
  }

  return (
    <Button
      size="sm"
      onClick={handleExecute}
      disabled={!prepared || isEstimateError || shortfall === undefined}
    >
      Execute Operation
    </Button>
  );
}
