"use client";

import { useQuery } from "@tanstack/react-query";
import { Check, Copy, ExternalLink } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  encodeFunctionData,
  type Hex,
  isAddressEqual,
  type PublicClient,
  zeroAddress,
} from "viem";
import { useSignTypedData, useWriteContract } from "wagmi";

import { Button } from "@/components/ui/Button";
import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import {
  approvalsIfExecutedBy,
  execArgs,
  mergedSignatures,
  prevalidatedSignatures,
  readSafeTx,
  SAFE_ABI,
  type SafeTxState,
  safeTxTypedData,
} from "@/lib/l1-voting/safe";
import {
  safeTxServiceClient,
  safeTxServiceUrl,
  verifiedConfirmations,
} from "@/lib/l1-voting/safe-tx-service";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";

import { AddressName } from "./AddressName";
import { type RunTx, scopeTx, TxButton, type TxState } from "./tx";

const SAFE_APP_PREFIX: Readonly<Record<number, string>> = {
  [ARBITRUM_CHAIN_ID]: "arb1",
};

type OwnerStatus = "approved" | "signed" | "pending";

/**
 * The Safe transaction that has the Safe name its Ethereum address on Arbitrum One: prepared
 * locally, approved by owners (on chain, or by signing it into the Safe Transaction Service where
 * one serves the chain), then executed by one of them. One recommended action at a time.
 */
export function SafeApprovals({
  safe,
  ethereum,
  l2MappingAddress,
  l2,
  l2ChainId,
  address,
  ensureL2,
  run: pairRun,
  states: pairStates,
  busy,
  onExecuted,
}: {
  safe: Address;
  /** The Ethereum address the Safe names; zero to remove its current one. */
  ethereum: Address;
  l2MappingAddress: Address;
  l2: PublicClient;
  l2ChainId: number;
  address: Address;
  ensureL2: () => Promise<void>;
  run: RunTx;
  states: Record<string, TxState>;
  busy: string | null;
  onExecuted: () => void;
}) {
  const { writeContractAsync } = useWriteContract();
  const { signTypedDataAsync } = useSignTypedData();
  const serviceUrl = safeTxServiceUrl(l2ChainId);
  const service = useMemo(
    () => (serviceUrl ? safeTxServiceClient(serviceUrl) : null),
    [serviceUrl]
  );
  const [prepared, setPrepared] = useState(false);

  const call = useMemo(
    () => ({
      to: l2MappingAddress,
      data: encodeFunctionData({
        abi: DelegateMappingAbi,
        functionName: "claim",
        args: [ethereum],
      }) as Hex,
    }),
    [l2MappingAddress, ethereum]
  );

  // Re-read while open, so approvals from other owners show up without a refresh button.
  const {
    data: safeTx,
    error: safeTxError,
    refetch: refetchSafeTx,
  } = useQuery({
    queryKey: ["l1-voting", "safe-tx", safe, call.data],
    queryFn: () => readSafeTx(l2, safe, call),
    enabled: prepared,
    refetchInterval: 5_000,
  });

  // The service's confirmations that check out against their owners. null: the service has never
  // seen this transaction.
  const {
    data: serviceConfirmations,
    status: serviceStatus,
    error: serviceError,
    refetch: refetchConfirmations,
  } = useQuery({
    queryKey: ["l1-voting", "safe-service", safeTx?.safeTxHash],
    queryFn: async () => {
      const listed = await service!.confirmations(safeTx!.safeTxHash);
      return listed ? verifiedConfirmations(listed, safeTx!.safeTxHash) : null;
    },
    enabled: !!service && !!safeTx,
    refetchInterval: 15_000,
  });
  const offchainSigners = (serviceConfirmations ?? []).map((s) => s.owner);
  // Action states belong to one Safe transaction: a new hash (the Safe's nonce moved) shows none
  // of the old one's.
  const { run, states } = scopeTx(
    pairRun,
    pairStates,
    safeTx?.safeTxHash ?? ""
  );

  const L2 = { chainName: "Arbitrum One", chainId: l2ChainId };

  async function sign(state: SafeTxState) {
    // Wallets refuse typed data whose domain chain is not the active one.
    await ensureL2();
    return signTypedDataAsync({
      account: address,
      ...safeTxTypedData(state, l2ChainId),
    });
  }

  async function waitL2(hash: Hex, sent: (mined: Hex) => void) {
    const receipt = await waitForSentTx(l2, hash);
    // After a speed-up the repriced copy is the one mined: link that.
    if (receipt.transactionHash !== hash) sent(receipt.transactionHash);
    if (receipt.status !== "success")
      throw new Error("Transaction failed on chain");
  }

  const approve = () =>
    run("safe-approve", { label: "approve in Safe", ...L2 }, async (sent) => {
      await ensureL2();
      const hash = await writeContractAsync({
        address: safe,
        abi: SAFE_ABI,
        functionName: "approveHash",
        args: [safeTx!.safeTxHash],
        chainId: l2ChainId,
      });
      sent(hash);
      await waitL2(hash, sent);
      await refetchSafeTx();
    });

  const propose = () =>
    run(
      "safe-propose",
      { label: "share with the Safe's owners", ...L2 },
      async () => {
        const signature = await sign(safeTx!);
        await service!.propose(safeTx!, address, signature);
        await refetchConfirmations();
        toast.success("Shared with the Safe's owners");
      }
    );

  const confirm = () =>
    run(
      "safe-confirm",
      { label: "sign in the Safe service", ...L2 },
      async () => {
        const signature = await sign(safeTx!);
        await service!.confirm(safeTx!.safeTxHash, signature);
        await refetchConfirmations();
      }
    );

  const execute = () =>
    run(
      "safe-execute",
      { label: "execute Safe transaction", ...L2 },
      async (sent) => {
        await ensureL2();
        const fresh = await readSafeTx(l2, safe, call);
        // Off-chain signatures only count for the transaction they signed. With the service
        // unreachable, the on-chain approvals alone decide.
        let serviceUnreachable = false;
        const signatures =
          service && fresh.safeTxHash === safeTx!.safeTxHash
            ? await verifiedConfirmations(
                (await service.confirmations(fresh.safeTxHash).catch(() => {
                  serviceUnreachable = true;
                  return null;
                })) ?? [],
                fresh.safeTxHash
              )
            : [];
        // The Safe's nonce can move between the last poll and this click (another transaction
        // executed), which voids the off-chain signatures collected for the old hash.
        if (
          approvalsIfExecutedBy(
            fresh,
            address,
            signatures.map((s) => s.owner)
          ) < fresh.threshold
        ) {
          void refetchSafeTx();
          throw new Error(
            fresh.safeTxHash !== safeTx!.safeTxHash
              ? "The Safe's nonce changed since these approvals were collected. The owners need to approve the new transaction."
              : serviceUnreachable
                ? "Couldn't reach the Safe service to collect the owners' signatures. Try again, or have them approve on chain."
                : "Not enough owners have approved yet."
          );
        }
        const hash = await writeContractAsync({
          address: fresh.safe,
          abi: SAFE_ABI,
          functionName: "execTransaction",
          args: [
            ...execArgs(fresh.call),
            signatures.length > 0
              ? mergedSignatures(fresh, signatures, address)
              : prevalidatedSignatures(fresh.approvedBy, address),
          ],
          chainId: l2ChainId,
        });
        sent(hash);
        await waitL2(hash, sent);
        setPrepared(false);
        toast.success(
          ethereum === zeroAddress
            ? "The Safe removed its Ethereum address on Arbitrum One"
            : "The Safe named its Ethereum address on Arbitrum One"
        );
        onExecuted();
      }
    );

  const removing = ethereum === zeroAddress;

  if (!prepared || !safeTx)
    return (
      <div className="space-y-2">
        <Button
          data-testid="l1-reg-safe-prepare"
          disabled={!!busy || (prepared && !safeTxError)}
          onClick={() => (prepared ? void refetchSafeTx() : setPrepared(true))}
        >
          {safeTxError
            ? "Try again"
            : prepared
              ? "Preparing…"
              : "Prepare Safe transaction"}
        </Button>
        <p className="text-xs text-muted-foreground">
          Nothing is sent yet. The Safe&apos;s owners approve it next, then one
          of them executes it.
        </p>
        {safeTxError && (
          <p className="text-xs text-destructive">
            Couldn&apos;t read the Safe: {safeTxError.message}
          </p>
        )}
      </div>
    );

  const statusOf = (owner: Address): OwnerStatus =>
    safeTx.approvedBy.some((a) => isAddressEqual(a, owner))
      ? "approved"
      : offchainSigners.some((a) => isAddressEqual(a, owner))
        ? "signed"
        : "pending";
  const approvals = safeTx.owners.filter(
    (o) => statusOf(o) !== "pending"
  ).length;
  const mine = statusOf(address);
  const reachable = approvalsIfExecutedBy(safeTx, address, offchainSigners);
  const canExecute = reachable >= safeTx.threshold;
  const proposed = !!serviceConfirmations;
  // Until the service answers, it is unknown whether another owner already proposed; offering
  // "Share" then could propose twice. If it fails, approving on chain still works.
  const serviceReady = !!service && serviceStatus === "success";
  const prefix = SAFE_APP_PREFIX[l2ChainId];

  const primary = canExecute
    ? "execute"
    : mine !== "pending"
      ? "wait"
      : service && serviceStatus === "pending"
        ? "loading"
        : serviceReady
          ? proposed
            ? "confirm"
            : "propose"
          : "approve";

  return (
    <div className="space-y-4" data-testid="l1-reg-safe">
      <div className="space-y-1">
        <p className="text-sm">
          {removing ? (
            "Safe transaction removing the Safe's Ethereum address"
          ) : (
            <>
              Safe transaction naming{" "}
              <AddressName address={ethereum} on="ethereum" /> as the
              Safe&apos;s Ethereum address
            </>
          )}
        </p>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span
            data-testid="safe-tx-hash"
            className="max-w-[18ch] truncate font-mono"
            title={safeTx.safeTxHash}
          >
            {safeTx.safeTxHash}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 underline"
            onClick={() => {
              void navigator.clipboard?.writeText(safeTx.safeTxHash);
              toast.success("Safe transaction hash copied");
            }}
          >
            <Copy className="h-3 w-3" /> Copy
          </button>
          {prefix && (
            <a
              href={`https://app.safe.global/transactions/queue?safe=${prefix}:${safe}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 underline"
            >
              Open in Safe <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-sm font-medium" data-testid="safe-approvals">
          {approvals} of {safeTx.threshold} owners approved
        </p>
        <ul className="space-y-1">
          {safeTx.owners.map((owner) => {
            const status = statusOf(owner);
            return (
              <li
                key={owner}
                data-testid="safe-owner"
                data-owner={owner}
                data-status={status}
                className="flex items-center justify-between gap-3 text-sm"
              >
                <span className="text-xs">
                  <AddressName address={owner} on="arbitrum" />
                </span>
                <span
                  className={
                    status === "pending"
                      ? "text-xs text-muted-foreground"
                      : "inline-flex items-center gap-1 text-xs text-green-600 dark:text-green-400"
                  }
                >
                  {status !== "pending" && <Check className="h-3 w-3" />}
                  {status === "approved"
                    ? "Approved on chain"
                    : status === "signed"
                      ? "Signed in the Safe service"
                      : "Not yet"}
                </span>
              </li>
            );
          })}
        </ul>
        {serviceReady && (
          <p
            className="text-xs text-muted-foreground"
            data-testid="safe-service-status"
            data-proposed={proposed}
          >
            {proposed
              ? "Shared with the other owners through the Safe service."
              : "Not shared with the other owners yet."}
          </p>
        )}
        {service && serviceStatus === "pending" && (
          <p
            className="text-xs text-muted-foreground"
            data-testid="safe-service-loading"
          >
            Checking the Safe service…
          </p>
        )}
        {service && serviceError && (
          <p
            className="text-xs text-destructive"
            data-testid="safe-service-error"
          >
            Couldn&apos;t reach the Safe service ({serviceError.message}).
            Approving on chain still works.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-start gap-3">
        {primary === "propose" && (
          <TxButton
            data-testid="safe-service-propose"
            state={states["safe-propose"]}
            idle="Share with owners (free signature)"
            disabled={!!busy}
            onClick={propose}
          />
        )}
        {primary === "confirm" && (
          <TxButton
            data-testid="safe-service-confirm"
            state={states["safe-confirm"]}
            idle="Sign approval (free)"
            disabled={!!busy}
            onClick={confirm}
          />
        )}
        {primary === "approve" && (
          <TxButton
            data-testid="safe-approve"
            state={states["safe-approve"]}
            idle="Approve"
            note="Arbitrum One transaction"
            disabled={!!busy}
            onClick={approve}
          />
        )}
        <TxButton
          data-testid="safe-execute"
          variant={canExecute ? "default" : "outline"}
          state={states["safe-execute"]}
          idle="Execute"
          note={canExecute ? "Arbitrum One transaction" : undefined}
          disabled={!!busy || !canExecute}
          onClick={execute}
        />
      </div>
      {primary === "wait" && (
        <p className="text-xs text-muted-foreground">
          You&apos;ve approved. Waiting for{" "}
          {safeTx.threshold - reachable === 1
            ? "1 more owner"
            : `${safeTx.threshold - reachable} more owners`}
          .
        </p>
      )}

      {serviceReady && mine === "pending" && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">More options</summary>
          <div className="flex flex-wrap gap-3 pt-2">
            {primary === "execute" && proposed && (
              <TxButton
                data-testid="safe-service-confirm"
                variant="outline"
                size="sm"
                state={states["safe-confirm"]}
                idle="Sign approval only (free)"
                disabled={!!busy}
                onClick={confirm}
              />
            )}
            <TxButton
              data-testid="safe-approve"
              variant="outline"
              size="sm"
              state={states["safe-approve"]}
              idle="Approve on chain instead"
              note="Arbitrum One transaction"
              disabled={!!busy}
              onClick={approve}
            />
          </div>
        </details>
      )}
    </div>
  );
}
