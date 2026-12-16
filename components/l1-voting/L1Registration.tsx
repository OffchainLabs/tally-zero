"use client";

import { useAppKit } from "@reown/appkit/react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Link2,
  Wallet,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { isAddress, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import {
  ChoiceRow,
  Tag,
  ToDoRow,
} from "@/components/l1-voting/registration/VotingChoice";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { useL1VotingDeployment } from "@/hooks/use-l1-voting-trust";
import { useAddressFormat } from "@/lib/address-format";
import type { PairingStatus } from "@/lib/l1-voting/pairing";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";
import {
  DEPLOYMENT_CHECK_FAILED,
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";

import { PairingChoices } from "./registration/PairingChoices";
import { registrationPowerSummary } from "./registration/PowerSummary";
import { registrationSteps } from "./registration/RegistrationSteps";
import { useRegistration } from "./registration/use-registration";

/**
 * Pair one delegate's two addresses for L1 voting: the Arbitrum One address holding the votes
 * (often a Safe) names the Ethereum address that casts them, and that Ethereum address names it
 * back. Each side is sent from its own wallet (a Safe's side from its queue in Safe{Wallet}, where
 * its signers sign it), so the page shows the whole pairing and says which wallet to connect for
 * what's left.
 */
export function L1Registration() {
  const { address, isConnected } = useAccount();
  const { open } = useAppKit();
  const {
    data: deployment,
    isPending,
    error,
    refetch,
  } = useL1VotingDeployment();

  if (!isPending && !deployment) {
    // A failed read isn't "no deployment": say what failed, and try again on request.
    const readFailed = !!error && !(error instanceof DeploymentCheckError);
    return (
      <Card variant="glass">
        <CardContent className="space-y-3 pt-6">
          <p
            className="text-sm text-muted-foreground"
            data-testid="l1-registration-unavailable"
          >
            {error instanceof DeploymentCheckError
              ? DEPLOYMENT_CHECK_FAILED
              : readFailed
                ? `Couldn't check the L1 voting contracts on Ethereum: ${error.message}`
                : "L1 voting is not available yet."}
          </p>
          {readFailed && (
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Try again
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  if (!isConnected)
    return (
      <Card variant="glass">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="h-4 w-4 text-muted-foreground" />
            Wallet
          </CardTitle>
          <CardDescription>
            Connect either of the two wallets: the Arbitrum One address that
            holds your voting power (for a Safe, the Safe itself through{" "}
            {SAFE_WALLET}), or the address you vote from on Ethereum.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button className="w-full sm:w-auto" onClick={() => open()}>
            <Wallet className="mr-2 h-4 w-4" />
            Connect Wallet
          </Button>
        </CardContent>
      </Card>
    );

  if (!deployment) return <L1RegistrationSkeleton />;
  // Remounts per wallet: the pair being set up comes back from the session.
  return <PairingFlow key={address} deployment={deployment} />;
}

export function L1RegistrationSkeleton() {
  return (
    <div className="space-y-4">
      <div className="glass-subtle backdrop-blur h-72 animate-pulse rounded-2xl" />
      <div className="glass-subtle backdrop-blur h-40 animate-pulse rounded-2xl" />
    </div>
  );
}

/** The page for a connected wallet. The /dev registration prototype renders it over made-up chains. */
export function PairingFlow({ deployment }: { deployment: PinnedDeployment }) {
  const registration = useRegistration(deployment);
  const format = useAddressFormat();
  const { pair } = registration;
  if (!pair) {
    const { ownEthereumSide, ownArbitrumSide } = registration.draft;
    const claimsError = ownEthereumSide.error ?? ownArbitrumSide.error;
    if (!claimsError) return <L1RegistrationSkeleton />;
    return (
      <Card variant="glass">
        <CardContent className="space-y-3 pt-6">
          <p
            className="text-sm text-destructive"
            data-testid="l1-reg-claims-error"
          >
            Couldn&apos;t read this wallet&apos;s pairing from the chains:{" "}
            {claimsError.message}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void ownEthereumSide.refetch();
              void ownArbitrumSide.refetch();
            }}
          >
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { draft, actions, badgeStatus, mode, claim, A } = registration;
  const { arbitrum, ethereum, pairing, linked } = draft;

  const { afterThis, current } = registrationPowerSummary(registration, format);
  const { removed, rows, left, nothingToDo } = registrationSteps(registration);
  // In holder mode a failed Arbitrum One claim read is also the pairing's error: say it once.
  const arbitrumClaimError = mode === "holder" && claim.arbitrumClaimFailed;
  // The pair on screen is still the link's, and something is left to send.
  const showLinked =
    !!linked &&
    !!pair &&
    left > 0 &&
    (["arbitrum", "ethereum"] as const).every(
      (side) =>
        isAddress(linked[side]) &&
        isAddress(pair[side]) &&
        isAddressEqual(linked[side], pair[side])
    );
  return (
    <div className="space-y-4" data-testid="l1-registration">
      <Card variant="glass">
        <CardContent className="space-y-5 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {draft.shareHref && (
              <CopyPairingLink key={draft.shareHref} href={draft.shareHref} />
            )}
            <AddressFormatToggle className="only:ml-auto" />
          </div>
          {showLinked && (
            <div
              data-testid="l1-reg-from-link"
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
            >
              <p className="flex gap-2">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                  aria-hidden
                />
                <span>
                  This pair came from a link. Before you send anything, check
                  both addresses with whoever sent it.
                </span>
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pl-6 text-xs">
                <dt className="text-muted-foreground">Arbitrum One</dt>
                <dd>
                  <AddressName address={arbitrum!} on="arbitrum" full />
                </dd>
                <dt className="text-muted-foreground">Ethereum</dt>
                <dd>
                  <AddressName address={ethereum!} on="ethereum" full />
                </dd>
              </dl>
              <div className="pl-6">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-from-link-own"
                  onClick={draft.dropLinkedPair}
                  disabled={!!actions.busy}
                >
                  Use my own pairing instead
                </Button>
              </div>
            </div>
          )}

          {current}
          <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-[9rem_minmax(0,1fr)]">
            <PairingChoices registration={registration} />
            {afterThis && (
              <ChoiceRow label="After this">
                <div data-testid="l1-reg-after">{afterThis}</div>
              </ChoiceRow>
            )}
          </dl>

          {arbitrumClaimError && (
            <div
              className="space-y-2"
              data-testid="l1-reg-arbitrum-claim-error"
            >
              <p className="text-sm text-destructive">
                Couldn&apos;t read what {A} names on Arbitrum One:{" "}
                {draft.arbitrumClaim.error?.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void draft.arbitrumClaim.refetch()}
              >
                Try again
              </Button>
            </div>
          )}
          {!pairing && draft.pairingError && !arbitrumClaimError && (
            <div className="space-y-2" data-testid="l1-reg-pairing-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read this pairing from the chains:{" "}
                {draft.pairingError.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void draft.refetchPairing()}
              >
                Try again
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card variant="glass" data-testid="l1-reg-todo">
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
          <CardTitle className="text-base">To do</CardTitle>
          <div className="flex items-center gap-2">
            {rows.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {left === 0 ? "All done" : `${left} left`}
              </span>
            )}
            {badgeStatus && !removed && <StatusBadge status={badgeStatus} />}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {left === 0 && nothingToDo && (
            <p className="flex gap-2 text-sm" data-testid="l1-reg-nothing">
              {pairing && (
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
                  aria-hidden
                />
              )}
              {nothingToDo}
            </p>
          )}
          {rows.length > 0 && (
            <>
              <ol
                className="divide-y divide-border/60"
                data-testid="l1-reg-steps"
              >
                {rows.map((r, i) => (
                  <ToDoRow
                    key={r.chain}
                    n={i + 1}
                    chain={r.chain}
                    state={r.state}
                    title={r.title}
                    testId={`l1-reg-step-${r.chain}`}
                    optional={r.optional ? <Tag>Optional</Tag> : undefined}
                  >
                    {r.body}
                  </ToDoRow>
                ))}
              </ol>
              {left > 0 && (
                <details
                  className="group text-xs"
                  data-testid="l1-reg-tx-details"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className="h-3.5 w-3.5 transition-transform group-open:rotate-90"
                      aria-hidden
                    />
                    Transaction details
                  </summary>
                  <ul className="mt-2 space-y-1 pl-5">
                    {rows
                      .filter((r) => r.state !== "done")
                      .map((r) => (
                        <li key={r.chain}>{r.call}</li>
                      ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <details className="group text-sm" data-testid="l1-reg-how">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            className="h-4 w-4 transition-transform group-open:rotate-90"
            aria-hidden
          />
          How this works
        </summary>
        <ul className="mt-2 list-disc space-y-1.5 pl-9 text-muted-foreground">
          <li>
            On Ethereum a wallet votes with one Arbitrum One address&apos;s
            voting power. Voting power is ARB delegated to that address, by its
            holder or by others.
          </li>
          <li>
            Pairing takes two steps: on Arbitrum One the address with the voting
            power names the Ethereum wallet, and on Ethereum that wallet names
            it back.
          </li>
          <li>
            Naming an address on Ethereum proves nothing about who runs it: any
            Ethereum wallet can name any Arbitrum One address there. A wallet
            votes with an address&apos;s voting power only once that address
            names it on Arbitrum One, or signs for it on a proposal.
          </li>
          <li>
            A proposal on Ethereum counts voting power at an Arbitrum One block
            from about {ARBITRUM_CONFIRMATION_DAYS} days before its snapshot, so
            a change counts after about {ARBITRUM_CONFIRMATION_DAYS} days.
            Proposals already open keep what they started with.
          </li>
          <li>
            Pairing does not change who you delegate your ARB to on Arbitrum
            One.
          </li>
          <li>
            It doesn&apos;t matter which network your wallet is on now. Each
            step switches it when needed.
          </li>
        </ul>
      </details>
    </div>
  );
}

function CopyPairingLink({ href }: { href: string }) {
  const [manualLink, setManualLink] = useState<string | null>(null);
  async function copyLink() {
    const link = `${window.location.origin}${href}`;
    const id = "copy-pairing-link";
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      toast.dismiss(id);
      setManualLink(link);
      return;
    }
    setManualLink(null);
    toast.success("Pairing link copied", { id });
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 gap-1.5 px-2.5 text-xs"
        data-testid="l1-reg-copy-link"
        onClick={copyLink}
      >
        <Link2 className="h-4 w-4" aria-hidden />
        Copy pairing link
      </Button>
      {manualLink && (
        <label className="order-last w-full text-sm">
          Couldn&apos;t access the clipboard. Copy this pairing link manually.
          <Input
            className="mt-1.5"
            readOnly
            autoFocus
            value={manualLink}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
      )}
    </>
  );
}

const STATUS_COPY: Record<PairingStatus, { label: string; className: string }> =
  {
    same: {
      label: "Same address, nothing to do",
      className: "border-border bg-muted/40 text-muted-foreground",
    },
    paired: {
      label: "Paired",
      className:
        "border-green-600/40 bg-green-600/15 text-green-700 dark:text-green-300",
    },
    signing: {
      label: "Needs a signature per proposal",
      className: "border-border bg-muted/40 text-foreground",
    },
    half: {
      label: "Half done",
      className:
        "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    },
    broken: {
      label: "Not named back",
      className:
        "border-destructive/40 bg-destructive/15 text-destructive dark:text-red-300",
    },
  };

function StatusBadge({ status }: { status: PairingStatus }) {
  const copy = STATUS_COPY[status];
  return (
    <Badge
      variant="outline"
      className={copy.className}
      data-testid="l1-reg-status"
      data-status={status}
    >
      {copy.label}
    </Badge>
  );
}
