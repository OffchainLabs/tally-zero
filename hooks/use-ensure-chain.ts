"use client";

import { useCallback } from "react";
import { toast } from "sonner";
import { useAccount, useChainId, useSwitchChain } from "wagmi";

import { isUserRejectedError } from "@/lib/error-utils";

export interface EnsureChainResult {
  /** A wallet is connected, and on some other chain */
  isWrongNetwork: boolean;
  /** A switch requested by `ensure` is waiting on the wallet */
  isSwitching: boolean;
  /**
   * Resolves once the wallet is on `chainId`, asking it to switch first if it
   * is not. Rejects when the switch fails or is refused. A failure is toasted
   * here, so callers add no message of their own; a refusal is not toasted,
   * since the user already knows they declined.
   */
  ensure: () => Promise<void>;
}

/**
 * Wrong-network handling for a flow that must run on one chain, as
 * `useArbDelegation` does for Arbitrum One. With no wallet connected there is
 * nothing to switch, so `isWrongNetwork` is false and `ensure` is a no-op.
 */
export function useEnsureChain(chainId: number): EnsureChainResult {
  const { isConnected, chainId: walletChainId } = useAccount();
  const configChainId = useChainId();
  // The wallet's own chain decides. `useChainId` is wagmi config state, which
  // stays on the last configured chain when the wallet moves to one the app
  // does not configure; it is only the fallback for a connection that has not
  // reported its chain yet.
  const currentChainId = walletChainId ?? configChainId;
  const { switchChainAsync, isPending } = useSwitchChain();

  const isWrongNetwork = isConnected && currentChainId !== chainId;

  const ensure = useCallback(async () => {
    if (!isWrongNetwork) return;
    try {
      await switchChainAsync({ chainId });
    } catch (error) {
      // AppKit's WalletConnect connector and wagmi's own also report a failed
      // switch as a refusal. What the wallet itself answered is the cause.
      const answer = (error as { cause?: unknown } | null)?.cause ?? error;
      if (!isUserRejectedError(answer)) {
        toast.error(
          "Your wallet didn't switch to this network. Switch it there, or reconnect and allow the network, then try again.",
          { id: `ensure-chain-${chainId}` }
        );
      }
      throw error;
    }
  }, [chainId, isWrongNetwork, switchChainAsync]);

  return { isWrongNetwork, isSwitching: isPending, ensure };
}
