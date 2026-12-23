"use client";

import { useAppKit } from "@reown/appkit/react";
import { AlertTriangle, Check, ChevronRight, Wallet } from "lucide-react";
import { isAddress, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import { Tag, ToDoRow } from "@/components/l1-voting/registration/VotingChoice";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/Card";
import { useL1VotingDeployment } from "@/hooks/use-l1-voting-trust";
import type { PairingStatus } from "@/lib/l1-voting/pairing";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { SAFE_WALLET } from "@/lib/l1-voting/safe";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";
import {
  DEPLOYMENT_CHECK_FAILED,
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";
import { CopyLink } from "./CopyLink";
import { ReadFailure } from "./ReadFailure";

import { PairingPanel } from "./registration/PairingPanel";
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
                ? `Couldn't check the L1 voting contracts on Ethereum: ${readErrorText(error)}`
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

  // While another wallet is asked to connect, wagmi reports isConnected false and keeps the
  // address: the page stays on that wallet, with the pair it has.
  if (!isConnected && !address)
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
  const { pair } = registration;
  if (!pair) {
    const {
      ownEthereumSide,
      ownArbitrumSide,
      ownEthereumCode,
      ownArbitrumCode,
    } = registration.draft;
    const claimsError =
      ownEthereumSide.error ??
      ownArbitrumSide.error ??
      ownEthereumCode.error ??
      ownArbitrumCode.error;
    if (!claimsError) return <L1RegistrationSkeleton />;
    return (
      <Card variant="glass">
        <CardContent className="space-y-3 pt-6">
          <p
            className="text-sm text-destructive"
            data-testid="l1-reg-claims-error"
          >
            Couldn&apos;t read this wallet&apos;s pairing from the chains:{" "}
            {readErrorText(claimsError)}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void ownEthereumSide.refetch();
              void ownArbitrumSide.refetch();
              void ownEthereumCode.refetch();
              void ownArbitrumCode.refetch();
            }}
          >
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { draft, actions, badgeStatus, mode, claim, A, E } = registration;
  const { arbitrum, ethereum, pairing, linked } = draft;
  const unavailable = draft.unavailableSide;
  const unavailableHere =
    unavailable === "arbitrum"
      ? registration.arbitrumIsWallet
      : registration.ethereumIsWallet;
  const deployedOn = unavailable === "arbitrum" ? "Ethereum" : "Arbitrum One";
  const { bySignature } = draft.plan;

  const { removed, rows, left, nothingToDo } = registrationSteps(registration);
  // A wallet going back to its own voting power has a row only for a side it still has to send. A
  // side that already names the wallet itself is a step done, though it has no row.
  const ownStepDone =
    draft.plan.sameWallet &&
    [pairing?.arbitrumNames, pairing?.ethereumNames].some(
      (named) => !!named && isAddressEqual(named, draft.address)
    );
  // In holder mode a failed Arbitrum One claim read is also the pairing's error: say it once.
  const arbitrumClaimError = mode === "holder" && claim.arbitrumClaimFailed;
  // A failed read of the wallet's own claims or code replaces the pairing panel. Under the
  // pairing's error, which says the values shown are from the last read, it does so only for an
  // own claim never read.
  const ownReadFailed =
    !!draft.ownReadError &&
    !arbitrumClaimError &&
    (!draft.pairingError || draft.ownClaimUnread);
  // The pair on screen is still the link's, and something is left to send.
  const matchesOwnClaim =
    !!arbitrum &&
    !!ethereum &&
    ((registration.ethereumIsWallet &&
      !!draft.ownEthereumNames &&
      isAddressEqual(draft.ownEthereumNames, arbitrum)) ||
      (registration.arbitrumIsWallet &&
        !!draft.ownArbitrumNames &&
        isAddressEqual(draft.ownArbitrumNames, ethereum)));
  // A pair of the wallet's own address on both chains has no other party's address to confirm.
  const ownAddressPair =
    registration.arbitrumIsWallet && registration.ethereumIsWallet;
  const showLinked =
    !!linked &&
    !!pair &&
    (left > 0 || bySignature) &&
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
              <CopyLink
                key={draft.shareHref}
                href={() => window.location.origin + draft.shareHref}
              />
            )}
            <AddressFormatToggle className="only:ml-auto" />
          </div>
          {draft.linkUnreadable && (
            <p
              role="alert"
              className="text-sm text-destructive"
              data-testid="l1-reg-link-unreadable"
            >
              This link has an address that could not be read, so it was not
              used. Ask for the link again.
            </p>
          )}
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
                  both addresses.
                  {!matchesOwnClaim &&
                    !ownAddressPair &&
                    " If someone sent you the link, confirm the addresses with them."}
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
                  disabled={actions.busy}
                >
                  Use my own pairing instead
                </Button>
              </div>
            </div>
          )}

          {draft.mismatch && (
            <p role="status" className="text-sm text-muted-foreground">
              This contract only exists on{" "}
              {draft.ethereumOnly ? "Ethereum" : "Arbitrum One"}. Choose a
              wallet you control on{" "}
              {draft.ethereumOnly ? "Arbitrum One" : "Ethereum"}, or deploy the
              contract there before using the same address.
            </p>
          )}
          {ownReadFailed ? (
            <ReadFailure
              testId="l1-reg-own-read-error"
              error={draft.ownReadError}
              retry={draft.retryFailedReads}
              small
              hint=" Any previous values may be out of date. Check again before continuing."
            >
              Couldn&apos;t verify this wallet&apos;s current pairing and
              contracts
            </ReadFailure>
          ) : (
            <PairingPanel registration={registration} />
          )}

          {arbitrumClaimError && (
            <ReadFailure
              testId="l1-reg-arbitrum-claim-error"
              error={draft.arbitrumClaim.error}
              retry={draft.retryFailedReads}
              small
            >
              Couldn&apos;t read what {A} names on Arbitrum One
            </ReadFailure>
          )}
          {draft.pairingError && !arbitrumClaimError && !ownReadFailed && (
            <ReadFailure
              testId="l1-reg-pairing-error"
              error={draft.pairingError}
              retry={draft.retryFailedReads}
              small
              hint={
                pairing
                  ? " Showing the last successful read. Check again before continuing."
                  : undefined
              }
            >
              Couldn&apos;t read this pairing from the chains
            </ReadFailure>
          )}
        </CardContent>
      </Card>

      <Card variant="glass" data-testid="l1-reg-todo">
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
          <CardTitle className="text-base">To do</CardTitle>
          <div className="flex items-center gap-2">
            {rows.length > 0 && (!bySignature || left > 0) && (
              <span className="text-xs text-muted-foreground">
                {left === 0 ? "All done" : `${left} left`}
              </span>
            )}
            {draft.unavailableSide ? (
              <Badge
                variant="outline"
                data-testid="l1-reg-status"
                data-status="unavailable"
              >
                Contract unavailable
              </Badge>
            ) : bySignature && left === 0 && pairing?.status === "signing" ? (
              <StatusBadge status="signing" notStarted={false} />
            ) : (
              badgeStatus &&
              !removed && (
                <StatusBadge
                  status={badgeStatus}
                  notStarted={
                    (left === rows.length && !ownStepDone) ||
                    (bySignature && left > 0)
                  }
                />
              )
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {bySignature && (
            <div
              className="space-y-1.5 text-sm"
              data-testid="l1-reg-signing-instructions"
            >
              <p>
                {mode === "voter" ? (
                  <>
                    When you’re ready to vote, send {A} a signing link from the
                    proposal’s vote panel.
                  </>
                ) : (
                  <>
                    Ask {E} to send {mode === "holder" ? "you" : A} a signing
                    link from the proposal’s vote panel.
                  </>
                )}{" "}
                The pairing link above only shares the setup.
              </p>
              <p className="text-xs text-muted-foreground">
                {pairing?.arbitrumNames && !pairing.arbitrumSideOk && (
                  <>
                    On Arbitrum One, {A} names{" "}
                    <AddressName
                      address={pairing.arbitrumNames}
                      on="ethereum"
                      full
                    />{" "}
                    today, so the signature counts only if it is recorded on
                    Ethereum first.{" "}
                  </>
                )}
                The signature lets {E} vote on every proposal that uses the same
                Arbitrum One snapshot. Anyone can submit it. It has no expiry,
                and the voting wallet cannot be changed for that snapshot once
                it is recorded.
              </p>
            </div>
          )}
          {unavailable ? (
            <div className="space-y-2 text-sm">
              <p>
                {unavailable === "arbitrum" ? A : E} is only deployed on{" "}
                {deployedOn}. Choose a wallet on the other network to continue.
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={actions.busy}
                onClick={
                  unavailableHere
                    ? draft.selectOwn
                    : () => draft.choose(unavailable)
                }
              >
                {unavailableHere
                  ? `Use this contract on ${deployedOn}`
                  : unavailable === "arbitrum"
                    ? "Choose another Arbitrum One source"
                    : "Choose another Ethereum voter"}
              </Button>
            </div>
          ) : (
            left === 0 &&
            nothingToDo && (
              <p className="flex gap-2 text-sm" data-testid="l1-reg-nothing">
                {pairing && (
                  <Check
                    className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
                    aria-hidden
                  />
                )}
                {nothingToDo}
              </p>
            )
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
                    hint={
                      r.canWait ? (
                        <Tag>
                          Can wait until{" "}
                          {registration.ethereumIsWallet
                            ? "this wallet"
                            : "the Ethereum wallet"}{" "}
                          votes
                        </Tag>
                      ) : undefined
                    }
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
            A Safe or other contract must register its voting wallet on Arbitrum
            One. A personal wallet can instead sign for each new snapshot. A
            signature authorizes the wallet for every proposal that uses that
            snapshot. Anyone can submit it and it has no expiry.
          </li>
          <li>
            Every Ethereum wallet must claim its voting power source once before
            voting or proposing. Anyone can name an Arbitrum One address on
            Ethereum. That claim alone grants no voting power.
          </li>
          <li>
            A proposal on Ethereum counts voting power at an Arbitrum One block
            fixed by the first vote. Allow about {ARBITRUM_CONFIRMATION_DAYS}{" "}
            days for a change to become provable on Ethereum. Changes on
            Arbitrum One cannot affect a snapshot that is already fixed.
          </li>
          <li>
            Pairing does not change who you delegate your ARB to on Arbitrum
            One.
          </li>
          <li>
            A personal wallet can be on either network: each step switches it
            when needed. A Safe or other contract wallet connects on the network
            of each step.
          </li>
        </ul>
      </details>
    </div>
  );
}

const STATUS_COPY: Record<PairingStatus, { label: string; className: string }> =
  {
    same: {
      label: "No advance registration needed",
      className: "border-border bg-muted/40 text-muted-foreground",
    },
    paired: {
      label: "Paired",
      className:
        "border-green-600/40 bg-green-600/15 text-green-700 dark:text-green-300",
    },
    signing: {
      label: "Signature for each new snapshot",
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

function StatusBadge({
  status,
  notStarted,
}: {
  status: PairingStatus;
  notStarted: boolean;
}) {
  const copy = STATUS_COPY[status];
  return (
    <Badge
      variant="outline"
      className={copy.className}
      data-testid="l1-reg-status"
      data-status={status}
    >
      {status === "half" && notStarted ? "Not started" : copy.label}
    </Badge>
  );
}
