import { ArrowLeftRight, Check } from "lucide-react";
import { isAddressEqual } from "viem";

import { ChainLogo, chainName } from "@/components/l1-voting/ChainLogo";
import { addressExplorerHref } from "@/components/l1-voting/registration/AddressName";
import type { Registration } from "@/components/l1-voting/registration/use-registration";
import { useAddressFormat } from "@/lib/address-format";
import { shortenAddress } from "@/lib/format-utils";

import { SafeRegistrationTiming } from "./StepInfo";

/** The two common pairings have a known source and voting wallet. Show both
 * addresses, including the connected one, so the user can compare them. */
export function PairingSummary({
  registration,
  safes,
}: {
  registration: Registration;
  safes: boolean;
}) {
  const format = useAddressFormat();
  const { draft, power, fmt, actions, delegation } = registration;
  const held = safes ? power.sourceHeld : delegation.selfDelegated;
  const others =
    held !== undefined && power.votingPower !== undefined
      ? power.votingPower - held
      : undefined;
  const kind = safes ? "Safe" : "EOA";
  return (
    <div className="space-y-4" data-testid="l1-reg-pairing-summary">
      <div>
        <h2 className="text-lg font-semibold">
          {safes
            ? registration.status === "paired"
              ? "These Safes are paired"
              : "Pair these Safes"
            : "Vote with the same wallet"}
        </h2>
        {safes && !draft.pairing?.arbitrumSideOk && <SafeRegistrationTiming />}
        <p className="mt-1 text-sm text-muted-foreground">
          {!safes
            ? "Your externally owned account (EOA) uses the same address on both networks. No advance registration is needed on Arbitrum One."
            : registration.status === "paired"
              ? "Both Safes have approved the pairing. Ethereum votes use the Arbitrum One Safe’s voting power once its approval is confirmed."
              : draft.pairing?.arbitrumSideOk
                ? "The Arbitrum One Safe has approved the pairing. Finish with the Ethereum Safe now or when it first votes."
                : draft.pairing?.ethereumSideOk
                  ? "The Ethereum Safe has selected this Arbitrum One Safe. The Arbitrum One signers should verify the Ethereum Safe before approving the pairing."
                  : draft.arbitrum === draft.ethereum
                    ? "These Safes share an address. Each Safe approves the pairing on its own network."
                    : !actions.ensureL1.isWrongNetwork &&
                        registration.ethereumIsWallet
                      ? "Choose the Arbitrum One Safe whose voting power this Ethereum Safe will use. Share the pairing link with the Arbitrum One Safe’s signers."
                      : "Confirm which Ethereum Safe can vote with the Arbitrum One Safe’s voting power. Then share the pairing link with its signers."}
        </p>
      </div>
      <div className="grid items-stretch gap-2 sm:grid-cols-[1fr_auto_1fr]">
        {(["arbitrum", "ethereum"] as const).map((chain) => {
          const address = draft[chain]!;
          const connected =
            isAddressEqual(address, draft.address) &&
            !(chain === "arbitrum" ? actions.ensureL2 : actions.ensureL1)
              .isWrongNetwork;
          return (
            <div
              key={chain}
              className="min-w-0 rounded-lg border border-border/70 bg-muted/30 p-3"
              data-testid={`l1-reg-${chain}-wallet`}
            >
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <ChainLogo chain={chain} size={20} />
                {chainName(chain)}
                {connected && (
                  <span className="ml-auto inline-flex items-center gap-1 text-xs text-primary">
                    <Check className="h-3.5 w-3.5" aria-hidden /> Connected
                  </span>
                )}
              </div>
              <div className="mt-3 text-xs text-muted-foreground">
                {chain === "arbitrum" ? "Voting power from" : "Votes cast by"}
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                {kind}
                <a
                  className="break-all font-mono text-xs underline underline-offset-2"
                  href={addressExplorerHref(address, chain)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={address}
                >
                  {format === "full" ? address : shortenAddress(address)}
                </a>
              </div>
            </div>
          );
        })}
        <ArrowLeftRight
          className="hidden h-4 w-4 self-center text-muted-foreground sm:col-start-2 sm:row-start-1 sm:block"
          aria-hidden
        />
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-1 text-sm">
        <span className="font-medium">Voting power</span>
        <span
          data-testid="l1-reg-power"
          className="flex flex-wrap items-baseline gap-x-2"
        >
          <strong>{fmt(power.votingPower)}</strong>
          <span className="text-xs text-muted-foreground">
            {held === undefined || others === undefined || !power.votingPower
              ? null
              : others === BigInt(0)
                ? safes
                  ? "All from ARB held by the Arbitrum One Safe"
                  : "All from ARB you hold"
                : held === BigInt(0)
                  ? "All delegated by others"
                  : `${fmt(held)} held + ${fmt(others)} delegated by others`}
          </span>
        </span>
      </div>
    </div>
  );
}
