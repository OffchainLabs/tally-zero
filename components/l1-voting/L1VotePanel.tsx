"use client";

import { useAppKit } from "@reown/appkit/react";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import { DroppedTx } from "@/components/l1-voting/DroppedTx";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Button } from "@/components/ui/Button";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { useSettingsSheet } from "@/context/SettingsSheetContext";
import { formatVotingPower } from "@/lib/format-utils";
import { voteSteps } from "@/lib/l1-voting/later-vote";
import { REGISTRATION_PATH, signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { ReadFailure } from "./ReadFailure";

import { ArbitrumContractSelf } from "./vote/ArbitrumContractSelf";
import { NeedsDelegateSignature, SigningLinkSteps } from "./vote/SigningLink";
import {
  Addr,
  Blocked,
  type CopyCtx,
  PAIRING_WAIT,
  type PairingNow,
} from "./vote/VoteStatus";
import { Ready, SUPPORT } from "./vote/VoteSteps";
import { VotingAs } from "./vote/VotingAs";
import { PowerAmount, PowerDetail } from "./vote/VotingPower";

import { type L1VotePanelProps, useVotePanel } from "./vote/use-vote-panel";
/**
 * Vote on an L1 voting proposal, after its first vote. The first voter's script locks the
 * snapshot; this panel then proves the connected address's delegate against it (voting power, and
 * the delegate's link to this address), claims the delegate on Ethereum if needed, and votes.
 *
 * Every read for the vote uses the user's own RPCs: Ethereum through the wallet's chain config, and
 * Arbitrum One (an archive node) through the RPC settings. Every transaction is encoded in
 * lib/l1-voting/later-vote.ts against the pinned deployment; the indexer only suggests delegates.
 */
export function L1VotePanel(props: L1VotePanelProps) {
  // A new connected account starts from a fresh panel: its own delegate, no earlier vote or run.
  // A render error stays inside the panel instead of taking the proposal page down.
  const { address } = useAccount();
  return (
    <ErrorBoundary
      key={address ?? "disconnected"}
      fallback={(error, reset) => (
        <div
          data-testid="l1-vote-panel-error"
          className="rounded-lg border p-4 space-y-3"
        >
          <p className="text-sm text-destructive">
            The vote panel failed: {readErrorText(error)}
          </p>
          <Button variant="outline" onClick={reset}>
            Try again
          </Button>
        </div>
      )}
    >
      <VotePanel {...props} />
    </ErrorBoundary>
  );
}

function VotePanel(props: L1VotePanelProps) {
  const { blockedReason, blockedPending } = props;
  const { open } = useAppKit();
  const { openSettings } = useSettingsSheet();
  const {
    address,
    isDevMode,
    isConnected,
    chainId,
    chain,
    activeSignLink,
    authorizeFor,
    dismissSignLink,
    claim,
    forDelegate,
    delegateFromLink,
    voter,
    pairingQuery,
    voterChecked,
    checkVoter,
    ownVotes,
    arbitrumContractSelf,
    maybeArbitrumOnly,
    arbitrumContractUnknown,
    ownPairingUnknown,
    code,
    stopReason,
    typedInvalid,
    runner,
    vote,
    readError,
    refetch,
    power,
    picker,
  } = useVotePanel(props);
  const {
    status: claimStatus,
    error: claimError,
    refetch: refetchClaim,
  } = claim;
  const {
    data: pairing,
    isLoading: pairingLoading,
    error: pairingError,
    refetch: refetchPairing,
  } = pairingQuery;
  const {
    data: voterIsContract,
    status: codeStatus,
    error: codeError,
    refetch: refetchCode,
  } = code;
  const {
    rows,
    plan,
    running,
    voteTx,
    authorized,
    queuedStep,
    previousClaim,
    queued,
    support,
    setSupport,
    wrongContractNetwork,
    pending,
    forgetPending,
    runVote,
    cancelAuthorization,
  } = runner;
  if (!isConnected || !address)
    return (
      <div
        data-testid="l1-vote-panel"
        className="rounded-lg border p-4 space-y-3"
      >
        <h3 className="font-semibold">Vote on Ethereum</h3>
        {/* A content check still running holds back the vote, not the Connect prompt. */}
        {stopReason && !(blockedPending && stopReason === blockedReason) ? (
          <p data-testid="l1-vote-stopped" className="text-sm text-destructive">
            {stopReason}
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {activeSignLink ? (
                <>
                  Connect the Arbitrum One delegate{" "}
                  <Addr value={activeSignLink.delegate} on="arbitrum" full /> to
                  review the request to authorize{" "}
                  <Addr value={activeSignLink.voter} on="ethereum" full /> to
                  vote. Once the delegate has signed, connect{" "}
                  <Addr value={activeSignLink.voter} on="ethereum" /> to vote.
                </>
              ) : (
                "Connect the Ethereum address that votes for your delegate."
              )}
            </p>
            <Button onClick={() => open()}>Connect wallet</Button>
          </>
        )}
      </div>
    );

  // A queued or pending vote keeps the choice it was sent with.
  const lockedChoice =
    queuedStep?.kind === "vote"
      ? queuedStep.support
      : pending?.kind === "vote"
        ? pending.support
        : null;
  const selectedSupport = lockedChoice ?? support;
  const supportLabel =
    SUPPORT.find((s) => s.value === selectedSupport)?.label ?? "For";
  const ctx: CopyCtx = {
    chainId,
    head: vote?.head ?? BigInt(0),
    delegate: forDelegate ?? address,
    voter: voter ?? address,
    connected: address,
    namesNow: pairing?.arbitrumNames,
    // No code on Arbitrum One, and still no key to sign with: its code is on Ethereum.
    delegateOnEthereumOnly:
      !!pairing &&
      !pairing.arbitrumSigns &&
      signsWithOwnKey(pairingQuery.arbitrumCode),
  };
  const pairingNow: PairingNow | null = pairing
    ? {
        arbitrumNames: pairing.arbitrumNames,
        arbitrumSigns: pairing.arbitrumSigns,
      }
    : null;
  const ready_ = vote?.status === "ready" ? vote : null;
  const powerNote = ready_
    ? ` (${formatVotingPower(ready_.votingPower)} ARB)`
    : "";
  // The queued step is still to run, as the chain reads now.
  const queuedWaiting =
    !!queuedStep && !!ready_ && voteSteps(ready_).includes(queuedStep.kind);
  // The link's voter has voted, which doesn't say with whose voting power: no steps, ticked or not.
  const linkVoted =
    !!authorizeFor &&
    vote?.status === "blocked" &&
    vote.blocker.code === "ALREADY_VOTED";
  // Nothing on the link can be done while the read is blocked (voting has closed, no first vote
  // yet, the delegate's Ethereum address for this proposal is another wallet): no steps or tick
  // box, only the blocker that says so. A failed read of Arbitrum One can pass, so its steps stay.
  const linkBlocked =
    !!authorizeFor &&
    vote?.status === "blocked" &&
    vote.blocker.code !== "ALREADY_VOTED" &&
    vote.blocker.code !== "L2_UNREADABLE";
  // The delegate's part of a signing link is on chain: this run did it, or the read says so. A
  // read that says the voter has voted or voting has closed wins over this tab's memory of the run.
  const authorizeDone =
    !!authorizeFor &&
    ((authorized && !linkVoted && !linkBlocked) ||
      (!!ready_?.votesProven && ready_.addressProven));
  // Before the delegate signs: the Ethereum address it names on Arbitrum One now, when that isn't
  // the link's. Unknown (read pending or failed) shows nothing.
  const signingOverrides =
    authorizeFor &&
    !authorizeDone &&
    pairing?.arbitrumNames &&
    !isAddressEqual(pairing.arbitrumNames, authorizeFor)
      ? pairing.arbitrumNames
      : null;
  // The delegate's signature is needed, and this wallet can't give it.
  const needsOtherSigner =
    !!ready_?.signer && !isAddressEqual(ready_.signer, address);
  // The voter opened its own signing link: telling it to send the link holds only while the read
  // still waits on that link's delegate to sign (not while loading, nor once signed or voted, nor
  // for a delegate the pairing says can't sign).
  const hideOwnLinkNote =
    !!activeSignLink &&
    isAddressEqual(activeSignLink.voter, address) &&
    !(
      needsOtherSigner &&
      pairing?.arbitrumSigns !== false &&
      isAddressEqual(ready_!.signer!, activeSignLink.delegate)
    );
  const contractCantSign =
    !!ready_?.signer &&
    isAddressEqual(ready_.signer, address) &&
    !!voterIsContract;
  const linkSignable = !linkBlocked && !linkVoted && !contractCantSign;
  // Power is shown until the vote is sent (or, signing for another address, until that's done).
  const showPower = !!forDelegate && !stopReason && !voteTx && !authorizeDone;
  // A failed poll keeps the claim read before it. Only a claim never read leaves no delegate.
  const claimFailed = claimStatus === "error" && !forDelegate;
  const shownPower = showPower ? power : null;
  // Who votes with what, and with how much. A delegate signing for another address sees only the
  // power line: the votes are its own.
  const showsHeader =
    !!forDelegate &&
    !stopReason &&
    !authorizeFor &&
    !arbitrumContractSelf &&
    !arbitrumContractUnknown &&
    !(ownVotes && pairingLoading);
  // The card says what a contract with no code on Ethereum can do: no blocker that asks it to
  // name itself, and no vote steps for an address it can't send from.
  const contractCardOnly =
    vote?.status === "ready"
      ? arbitrumContractSelf
      : vote?.blocker.code === "NEEDS_L2_CLAIM" && maybeArbitrumOnly;
  const codeReadError = codeStatus === "error" && (
    <ReadFailure
      testId="l1-vote-code-error"
      error={codeError}
      retry={refetchCode}
    >
      Couldn&apos;t read whether this address is a contract on Ethereum
    </ReadFailure>
  );
  const pairingReadError = !!pairingError && (
    <ReadFailure
      testId="l1-vote-pairing-error"
      error={pairingError}
      retry={refetchPairing}
    >
      Couldn&apos;t read this pairing from the chains
    </ReadFailure>
  );

  return (
    <div
      data-testid="l1-vote-panel"
      data-state={
        voteTx
          ? "done"
          : stopReason
            ? "stopped"
            : (vote?.status ??
              (readError || chain.isError || claimFailed ? "error" : "loading"))
      }
      className="rounded-lg border p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Vote on Ethereum</h3>
        <AddressFormatToggle />
      </div>

      {forDelegate && !stopReason && authorizeFor && (
        <div data-testid="l1-vote-authorize-as" className="space-y-2 text-sm">
          <p className="font-medium">
            Let <Addr value={authorizeFor} on="ethereum" full /> vote with your
            voting power{powerNote} on this proposal
          </p>
          {linkSignable && (
            <SigningLinkSteps
              me="delegate"
              delegate={address}
              voter={authorizeFor}
              at={authorizeDone ? 3 : 2}
              namesNow={signingOverrides}
              paired={
                !!pairing?.arbitrumNames &&
                isAddressEqual(pairing.arbitrumNames, authorizeFor)
              }
            />
          )}
          {!authorizeDone && linkSignable && (
            <div
              data-testid="l1-vote-authorize-check"
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
            >
              <p>
                Only sign if <Addr value={authorizeFor} on="ethereum" full /> is
                your own Ethereum wallet, or you confirmed it with its owner
                yourself. Being sent this link doesn&apos;t show who controls
                it.
              </p>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  data-testid="l1-vote-authorize-confirm"
                  checked={voterChecked}
                  disabled={running || !pairing || !!pairingError}
                  onChange={(e) => checkVoter(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
                />
                <span>
                  It&apos;s my Ethereum wallet, or I confirmed it with its owner
                </span>
              </label>
            </div>
          )}
          {!running && (
            <button
              type="button"
              data-testid="l1-vote-authorize-cancel"
              className="text-xs text-muted-foreground underline"
              onClick={() => {
                dismissSignLink();
                cancelAuthorization();
              }}
            >
              Close
            </button>
          )}
        </div>
      )}

      {arbitrumContractSelf && forDelegate && !stopReason && (
        <ArbitrumContractSelf
          address={forDelegate}
          names={pairing?.arbitrumNames ?? null}
          atSnapshot={
            // Not read yet, or locked but Arbitrum One couldn't be read: the wallet it named at
            // the snapshot may not be the one it names now.
            !vote ||
            !pairing ||
            (vote.status === "blocked" && vote.blocker.code === "L2_UNREADABLE")
              ? "unknown"
              : vote.status === "ready"
                ? // Only a contract that named its own address at the snapshot reads ready.
                  { claimed: forDelegate }
                : vote.blocker.code === "NEEDS_L2_CLAIM"
                  ? { claimed: vote.blocker.claimed }
                  : vote.blocker.code === "OTHER_L1_ADDRESS"
                    ? { claimed: vote.blocker.registered }
                    : null
          }
          noVote={
            vote?.status === "blocked" &&
            (vote.blocker.code === "CLOSED" ||
              vote.blocker.code === "NO_VOTING_POWER")
          }
          power={shownPower}
        />
      )}

      {activeSignLink && !authorizeFor && !stopReason && !hideOwnLinkNote && (
        <p
          data-testid="l1-vote-sign-link-other"
          className="rounded-md border bg-muted/30 px-3 py-2 text-sm"
        >
          {isAddressEqual(activeSignLink.voter, address) ? (
            <>
              This is the link for{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to sign for
              this address. Send it to them; once they have, this panel shows
              your remaining steps.
            </>
          ) : (
            <>
              This link lets <Addr value={activeSignLink.voter} on="ethereum" />{" "}
              vote with the voting power of{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> on this
              proposal. Connect{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to sign.
              Once it has signed, connect{" "}
              <Addr value={activeSignLink.voter} on="ethereum" /> to vote.
            </>
          )}
        </p>
      )}

      {delegateFromLink &&
        forDelegate &&
        hideOwnLinkNote &&
        !stopReason &&
        !voteTx &&
        vote &&
        !(
          vote.status === "blocked" &&
          (vote.blocker.code === "ALREADY_VOTED" ||
            vote.blocker.code === "CLOSED")
        ) && (
          <div
            data-testid="l1-vote-from-link"
            className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
          >
            <p>
              This link chose <Addr value={forDelegate} on="arbitrum" full /> as
              your voting power source. Check the address before you vote.
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={picker.disabled}
              onClick={() => picker.onPick(address)}
            >
              Use this address&apos;s own votes instead
            </Button>
          </div>
        )}

      {showsHeader && forDelegate && (
        <VotingAs
          voter={address}
          delegate={forDelegate}
          power={shownPower}
          {...picker}
        />
      )}

      {authorizeFor && shownPower && (
        <div className="space-y-1 text-sm">
          <p>
            Your voting power: <PowerAmount power={shownPower} />
          </p>
          <p className="text-xs text-muted-foreground">
            <PowerDetail power={shownPower} />
          </p>
        </div>
      )}

      {stopReason && blockedPending && stopReason === blockedReason ? (
        <p
          data-testid="l1-vote-checking"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" /> {stopReason}
        </p>
      ) : stopReason ? (
        <p data-testid="l1-vote-stopped" className="text-sm text-destructive">
          {stopReason}
        </p>
      ) : chain.isError ? (
        <ReadFailure
          testId="l1-vote-chain-error"
          error={chain.error}
          retry={chain.refetch}
        >
          Couldn&apos;t verify the Arbitrum network
        </ReadFailure>
      ) : authorizeDone && authorizeFor ? (
        <div data-testid="l1-vote-authorized" className="space-y-1 text-sm">
          <p className="font-medium text-green-700 dark:text-green-400">
            Done. <Addr value={authorizeFor} on="ethereum" /> can now vote with
            your voting power{powerNote} on this proposal.
          </p>
          <p className="text-muted-foreground">
            Tell <Addr value={authorizeFor} on="ethereum" /> to open this
            proposal from this same signing link: its panel then shows step 3,
            pairing (once) and voting, ready to go.
          </p>
        </div>
      ) : voteTx ? (
        <div data-testid="l1-vote-done" className="space-y-1">
          <p className="text-sm font-medium text-green-700 dark:text-green-400">
            Your {supportLabel} vote is recorded.
          </p>
          <TxLink hash={voteTx} chainId={chainId} />
        </div>
      ) : claimFailed ? (
        <ReadFailure
          testId="l1-vote-claim-error"
          error={claimError}
          retry={refetchClaim}
        >
          Couldn&apos;t read this address&apos;s pairing on Ethereum
        </ReadFailure>
      ) : !vote && readError ? (
        <ReadFailure testId="l1-vote-error" error={readError} retry={refetch}>
          Couldn&apos;t read this vote from Ethereum
        </ReadFailure>
      ) : !vote ? (
        <p
          data-testid="l1-vote-loading"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" /> Checking your voting
          power…
        </p>
      ) : (authorizeFor &&
          vote.status === "ready" &&
          !running &&
          (!pairing || pairingError)) ||
        (needsOtherSigner && (!pairing || pairingError)) ||
        (ownPairingUnknown &&
          (vote.status === "ready"
            ? arbitrumContractSelf
            : vote.blocker.code === "NEEDS_L2_CLAIM")) ? (
        pairingReadError || (
          <p
            data-testid="l1-vote-pairing-loading"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Checking this pairing
            on the chains…
          </p>
        )
      ) : arbitrumContractUnknown && !running ? (
        // Until the read settles, this contract may not exist on Ethereum, or may name another
        // delegate there: no steps for its own voting power, and no blocker, which would ask it to
        // pair with itself.
        codeReadError || (
          <p
            data-testid="l1-vote-code-loading"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Checking whether this
            address is a contract on Ethereum…
          </p>
        )
      ) : contractCardOnly ? null : vote.status === "blocked" && !running ? (
        <>
          <Blocked
            blocker={vote.blocker}
            ctx={ctx}
            // Its readiness copy is about pairing this address, which can't vote from here, or may
            // not (the Ethereum code read hasn't settled).
            pairing={
              maybeArbitrumOnly || (ownVotes && codeStatus !== "success")
                ? null
                : pairingNow
            }
            contractOnEthereum={codeStatus === "success" && !!voterIsContract}
            readFailure={
              <>
                {pairingReadError}
                {ownVotes && codeReadError}
              </>
            }
            onOpenRpcSettings={
              isDevMode ? () => openSettings("rpc") : undefined
            }
          />
          {linkVoted && (
            <p
              data-testid="l1-vote-link-voted"
              className="text-sm text-muted-foreground"
            >
              There is nothing left to sign on this link. Close it to see if you
              can still vote with your own voting power.
            </p>
          )}
          {vote.blocker.code === "ALREADY_VOTED" &&
            pending?.kind === "vote" && (
              <Button variant="outline" onClick={() => void refetch()}>
                Check vote receipt
              </Button>
            )}
        </>
      ) : needsOtherSigner && pairing?.arbitrumSigns === false && !running ? (
        // No code on Arbitrum One, but a contract on Ethereum: no key to sign with, and no way to
        // name this address on Arbitrum One. The copy reads ctx.delegateOnEthereumOnly.
        <Blocked
          blocker={{
            code: "NEEDS_L2_CLAIM",
            claimed: null,
            claimedNow: pairing.arbitrumNames,
            votingPower: ready_!.votingPower,
            l2Block: ready_!.l2Block,
          }}
          ctx={ctx}
          pairing={null}
          contractOnEthereum={false}
        />
      ) : needsOtherSigner && !running ? (
        <NeedsDelegateSignature
          ctx={ctx}
          namedSince={
            !!pairing?.arbitrumNames &&
            isAddressEqual(pairing.arbitrumNames, ctx.voter)
          }
          namesOther={
            pairing?.arbitrumNames &&
            !isAddressEqual(pairing.arbitrumNames, ctx.voter)
              ? pairing.arbitrumNames
              : null
          }
        />
      ) : codeReadError && !running ? (
        codeReadError
      ) : contractCantSign && !running ? (
        <div
          data-testid="l1-vote-contract-cant-sign"
          className="space-y-2 text-sm"
        >
          <p className="font-medium">
            {authorizeFor ? (
              <>
                This address can&apos;t sign for{" "}
                <Addr value={authorizeFor} on="ethereum" />
              </>
            ) : (
              <>This address can&apos;t sign for itself</>
            )}
          </p>
          <p className="text-muted-foreground">
            It&apos;s a contract that exists only on Ethereum, so it can&apos;t
            sign and can&apos;t pair itself on Arbitrum One.{" "}
            {authorizeFor ? (
              <>
                To vote, <Addr value={authorizeFor} on="ethereum" /> has to
                choose another voting power source.
              </>
            ) : (
              <>
                To vote, choose another voting power source. A personal wallet
                can sign for this address on this proposal, unless another
                Ethereum address is already recorded for that wallet&apos;s
                voting power. A Safe or other contract has to name this address
                on Arbitrum One, which counts for this proposal only if Ethereum
                confirmed it before the first vote. A pairing made now takes{" "}
                {PAIRING_WAIT} to count on Ethereum, so it applies to later
                proposals.
              </>
            )}
          </p>
          {!authorizeFor && (
            <Button asChild size="sm" variant="outline">
              <Link href={REGISTRATION_PATH}>Choose a voting power source</Link>
            </Button>
          )}
        </div>
      ) : wrongContractNetwork && !running ? (
        <div
          data-testid="l1-vote-connect-ethereum"
          className="space-y-2 text-sm"
        >
          <p>
            Connect this contract wallet on Ethereum to vote. Open the Ethereum
            Safe if you use Safe{"{Wallet}"}.
          </p>
          <Button variant="outline" onClick={() => open()}>
            Connect on Ethereum
          </Button>
        </div>
      ) : (
        <>
          {/* Its signing step warns when it names another wallet: say when that was never read. */}
          {ownPairingUnknown &&
            !!ready_?.signer &&
            !running &&
            pairingReadError}
          {previousClaim && !running && (
            <p
              role="status"
              className="text-sm"
              data-testid="l1-vote-previous-claim"
            >
              Check your wallet&apos;s queue for an earlier claim naming{" "}
              <Addr value={previousClaim} on="arbitrum" full />. Executing it
              would change your voting power source. If its owners rejected it,
              confirm that below before voting.
            </p>
          )}
          {voterIsContract && !queued && !previousClaim && !running && (
            <p className="text-sm text-muted-foreground">
              Check your wallet&apos;s queue for an earlier vote on this
              proposal before you queue another. A vote or step sent from
              another tab or device may already be waiting there, and only the
              first vote to run counts.
            </p>
          )}
          {pending && !running && (
            <div
              role="status"
              className="space-y-2 text-sm"
              data-testid="l1-vote-pending"
            >
              <p>
                Waiting for your{" "}
                {pending.kind === "vote"
                  ? SUPPORT.find((s) => s.value === pending.support)?.label +
                    " vote"
                  : pending.kind}{" "}
                on Ethereum. Continuing checks the existing transaction.
              </p>
              <TxLink hash={pending.hash} chainId={chainId} />
              <DroppedTx onForget={forgetPending} />
            </div>
          )}
          <Ready
            vote={vote.status === "ready" ? vote : null}
            plan={plan}
            rows={rows}
            running={running}
            authorize={!!authorizeFor}
            authorizeChecked={voterChecked}
            codePending={codeStatus !== "success"}
            inputInvalid={typedInvalid}
            queued={queued}
            queuedPlan={queuedWaiting ? (queuedStep?.from ?? null) : null}
            onResend={
              queuedWaiting ? () => void runVote(refetch, true) : undefined
            }
            onForget={
              queuedWaiting || previousClaim ? forgetPending : undefined
            }
            support={selectedSupport}
            queuedVote={lockedChoice !== null}
            waitingForTx={!!pending || !!previousClaim}
            supportLabel={supportLabel}
            onSupport={setSupport}
            onVote={() => void runVote(refetch)}
            ctx={ctx}
          />
        </>
      )}
    </div>
  );
}
