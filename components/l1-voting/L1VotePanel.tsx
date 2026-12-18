"use client";

import { useAppKit } from "@reown/appkit/react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import {
  type Address,
  createPublicClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  type PublicClient,
} from "viem";
import { useAccount, usePublicClient } from "wagmi";

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Button } from "@/components/ui/Button";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import {
  isLocalChainsEnabled,
  l1VotingChainId,
  LOCAL_L2_RPC_URL,
} from "@/config/chains";
import { useSettingsSheet } from "@/context/SettingsSheetContext";
import {
  useClaim,
  useL1Pairing,
  useSuggestedDelegates,
} from "@/hooks/use-l1-pairing";
import { useRpcSettings } from "@/hooks/use-rpc-settings";
import { formatVotingPower } from "@/lib/format-utils";
import { readLaterVote, voteSteps } from "@/lib/l1-voting/later-vote";
import { registrationHref, signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { readErrorText } from "@/lib/l1-voting/read-error";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";
import { ReadFailure } from "./ReadFailure";

import { ArbitrumContractSelf } from "./vote/ArbitrumContractSelf";
import {
  NeedsDelegateSignature,
  SigningLinkSteps,
  useSigningLink,
} from "./vote/SigningLink";
import { useVoteRunner } from "./vote/use-vote-runner";
import { useVotingPower } from "./vote/use-voting-power";
import {
  Addr,
  Blocked,
  blockerIsFinal,
  type CopyCtx,
  PAIRING_WAIT,
  type PairingNow,
} from "./vote/VoteStatus";
import { Ready, SUPPORT } from "./vote/VoteSteps";
import { VotingAs } from "./vote/VotingAs";
import { PowerAmount, PowerDetail } from "./vote/VotingPower";

/**
 * Vote on an L1 voting proposal, after its first vote. The first voter's script locks the
 * snapshot; this panel then proves the connected address's delegate against it (voting power, and
 * the delegate's link to this address), claims the delegate on Ethereum if needed, and votes.
 *
 * Every read for the vote uses the user's own RPCs: Ethereum through the wallet's chain config, and
 * Arbitrum One (an archive node) through the RPC settings. Every transaction is encoded in
 * lib/l1-voting/later-vote.ts against the pinned deployment; the indexer only suggests delegates.
 */
type L1VotePanelProps = {
  proposalId: string;
  governorAddress: string;
  deployment: PinnedDeployment | null | undefined;
  /** Set when the page has not confirmed the proposal's content on Ethereum. */
  blockedReason?: string | null;
  /** blockedReason is a check still running, not a failure: shown as loading, voting still waits. */
  blockedPending?: boolean;
};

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

/** Arbitrum One from the RPC settings (an archive node), or the local testnode's, and its chain. */
function useArbitrumClient(): {
  client: PublicClient | undefined;
  url: string;
  chainId: number | undefined;
} {
  const { l2Rpc, isHydrated } = useRpcSettings();
  const url = isLocalChainsEnabled() ? LOCAL_L2_RPC_URL : l2Rpc;
  const client = useMemo(
    () =>
      isHydrated
        ? createPublicClient({
            transport: http(url, { timeout: 30_000, retryCount: 1 }),
          })
        : undefined,
    [url, isHydrated]
  );
  // An RPC on another chain reads empty storage, which looks like no voting power: ask it once.
  const { data: chainId } = useQuery({
    queryKey: ["l1-voting", "l2-chain-id", url],
    queryFn: () => client!.getChainId(),
    enabled: !!client,
    staleTime: Infinity,
  });
  return { client, url, chainId };
}

function VotePanel({
  proposalId,
  governorAddress,
  deployment,
  blockedReason,
  blockedPending,
}: L1VotePanelProps) {
  const { address, isConnected } = useAccount();
  const { open } = useAppKit();
  const { openSettings } = useSettingsSheet();
  // The settings sheet renders only in dev mode, read the same way SettingsSheet reads it.
  const searchParams = useSearchParams();
  const isDevMode = Array.from(searchParams.entries()).some(
    ([key, value]) => key.toLowerCase() === "devmode" && value === "true"
  );
  const chainId = l1VotingChainId();
  const l1 = usePublicClient({ chainId });
  // The URL keys the reads, so a new Arbitrum RPC from the settings reads again at once.
  const { client: l2, url: l2Url, chainId: l2ChainId } = useArbitrumClient();

  const [delegateInput, setDelegateInput] = useState("");
  const [choosingDelegate, setChoosingDelegate] = useState(false);
  // What the Change box held when it opened. Closing it on something that isn't an address puts
  // that back, so the vote doesn't fall back to votes the voter didn't pick.
  const [openedWith, setOpenedWith] = useState("");

  const { activeSignLink, authorizeFor, dismissSignLink } = useSigningLink(
    address,
    searchParams
  );
  const governorMismatch =
    !!deployment &&
    !isAddressEqual(governorAddress as Address, deployment.governor);

  // The delegate this address votes for: the one it claimed on Ethereum, else itself, unless the
  // voter names another.
  const {
    data: linkedDelegate,
    status: claimStatus,
    error: claimError,
    refetch: refetchClaim,
  } = useClaim(l1, deployment, "l1", address);
  const typedDelegate = isAddress(delegateInput)
    ? getAddress(delegateInput)
    : null;
  // An address that already names a delegate on Ethereum votes for that delegate, and changing it
  // happens on the registration page, not here. Until the L1 claim is read the delegate is
  // unknown, and a failed read leaves it unknown: guessing the voter itself would offer to
  // re-pair an address that names a Safe.
  // The Change box is open on something that isn't an address: the reads stay on the fallback
  // delegate, so the vote waits instead of going out with votes the voter didn't pick.
  const typedInvalid =
    choosingDelegate &&
    !linkedDelegate &&
    delegateInput !== "" &&
    !typedDelegate;
  // The voter opened its own signing link (a reload, or a new tab): the link's delegate is its
  // choice until it pairs on Ethereum. Only a preselection; the reads decide what is offered.
  const signLinkDelegate =
    activeSignLink &&
    address &&
    isAddressEqual(activeSignLink.voter, address) &&
    !isAddressEqual(activeSignLink.delegate, address)
      ? activeSignLink.delegate
      : null;
  const forDelegate: Address | null = authorizeFor
    ? (address ?? null)
    : claimStatus !== "success"
      ? null
      : (linkedDelegate ??
        typedDelegate ??
        signLinkDelegate ??
        address ??
        null);
  // Authorizing, the connected EOA delegate proves for another Ethereum address.
  const voter: Address | undefined = authorizeFor ?? address;

  // Both sides of the pairing, read now: for a linked delegate, on Arbitrum One it has to name
  // this address too (or sign for it); before the snapshot locks, what voting will need.
  const {
    data: pairing,
    isLoading: pairingLoading,
    error: pairingError,
    refetch: refetchPairing,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum: forDelegate,
    ethereum: voter,
  });
  const consentKey = JSON.stringify([
    address,
    authorizeFor,
    pairing?.arbitrumNames,
    pairing?.arbitrumSigns,
    !!pairing,
  ]);
  const [consent, setConsent] = useState({ key: consentKey, checked: false });
  if (consent.key !== consentKey)
    setConsent({ key: consentKey, checked: false });
  const voterChecked = consent.checked && consent.key === consentKey;
  const ownVotes =
    !authorizeFor &&
    !!forDelegate &&
    !!voter &&
    isAddressEqual(forDelegate, voter);
  // Voting with this address's own votes, where on Arbitrum One it's a contract (a Safe) that
  // doesn't name itself.
  const arbitrumContract =
    ownVotes &&
    !!pairing &&
    !pairing.arbitrumSigns &&
    !(pairing.arbitrumNames && isAddressEqual(pairing.arbitrumNames, voter));
  // Until the pairing read answers, that is unknown: a contract's pairing blocker waits for it
  // instead of asking this address to name itself.
  const ownPairingUnknown = ownVotes && !pairing;
  // A contract on Ethereum (a Safe, not an EIP-7702 account) queues each transaction for its
  // owners instead of sending it, so the run sends one step and waits for the chain.
  // Unknown until it settles: the vote button waits, and a failed read is shown, not guessed.
  const {
    data: voterIsContract,
    status: codeStatus,
    error: codeError,
    refetch: refetchCode,
  } = useQuery({
    queryKey: ["l1-voting", "l1-code", chainId, address],
    queryFn: async () =>
      !signsWithOwnKey(await l1!.getCode({ address: address! })),
    enabled: !!l1 && !!address,
    staleTime: Infinity,
  });
  // That contract has no code on Ethereum: a Safe lives on one chain, so its owners don't control
  // this address there, and its votes go through the Ethereum wallet it names instead. A contract
  // on both chains gets the usual header. Until the code read settles, neither is shown.
  const arbitrumContractSelf =
    arbitrumContract && codeStatus === "success" && !voterIsContract;
  const arbitrumContractUnknown = arbitrumContract && codeStatus !== "success";
  // Not known to be a contract on Ethereum too: nothing tells it to pair with itself.
  const maybeArbitrumOnly = arbitrumContractSelf || arbitrumContractUnknown;

  const stopReason =
    deployment === null
      ? "L1 voting is not deployed on this network."
      : governorMismatch
        ? "This page's governor is not the L1 voting governor this site knows, so voting is disabled."
        : deployment &&
            l2ChainId !== undefined &&
            l2ChainId !== deployment.l2ChainId
          ? `The Arbitrum RPC this site reads from serves chain ${l2ChainId}, not Arbitrum One (chain ${deployment.l2ChainId}), so voting is disabled.`
          : (blockedReason ?? null);

  const { delegates: suggested, powers: suggestedPowers } =
    useSuggestedDelegates(
      deployment && !stopReason && claimStatus === "success" && !linkedDelegate
        ? address
        : undefined,
      l2,
      deployment
    );

  const read = (delegate: Address, l1Voter: Address) =>
    readLaterVote(
      { l1: l1!, l2: l2!, deployment: deployment! },
      { proposalId: BigInt(proposalId), delegate, l1Voter }
    );
  const ready =
    !!l1 &&
    !!l2 &&
    !!deployment &&
    !!address &&
    !!voter &&
    !!forDelegate &&
    !stopReason;
  const {
    rows,
    plan,
    running,
    voteTx,
    authorized,
    queuedStep,
    queued,
    support,
    setSupport,
    wrongContractNetwork,
    pending,
    forgetPending,
    runVote,
    cancelAuthorization,
  } = useVoteRunner({
    chainId,
    l1: ready ? l1 : undefined,
    deployment,
    proposalId,
    address,
    forDelegate,
    voter,
    voterIsContract,
    authorizing: !!authorizeFor,
    refreshClaim: () => void refetchClaim(),
    verifyConsent: async () => {
      if (!voterChecked || !pairing || pairingError) return false;
      const [arb, eth, code] = await refetchPairing();
      return (
        arb.isSuccess &&
        eth.isSuccess &&
        code.isSuccess &&
        arb.data === pairing.arbitrumNames &&
        signsWithOwnKey(code.data) === pairing.arbitrumSigns
      );
    },
    read,
  });
  const {
    data: vote,
    error: readError,
    refetch,
  } = useQuery({
    queryKey: [
      "l1-voting",
      "later-vote",
      chainId,
      proposalId,
      forDelegate,
      voter,
      l2Url,
    ],
    queryFn: () => read(forDelegate!, voter!),
    enabled: ready && !running,
    // A ready vote with proofs still to build read them from an archive node; polling would repeat
    // those reads every time. The run reads everything again before it sends, so stop here,
    // unless a step waits in a contract wallet's queue: then the chain says when it ran.
    // Waiting on the delegate's signature (signing link), the chain says when it's done too.
    // A blocker that reading again can't change stops it as well (see blockerIsFinal).
    refetchInterval: (query) => {
      const data = query.state.data;
      if (running) return false;
      if (data?.status === "blocked" && blockerIsFinal(data.blocker))
        return false;
      if (queued) return 15_000;
      if (
        data?.status === "ready" &&
        data.signer &&
        address &&
        !isAddressEqual(data.signer, address)
      )
        return 15_000;
      return data?.status === "ready" && data.proofCalls.length > 0
        ? false
        : 15_000;
    },
    retry: 1,
  });

  const power = useVotingPower(
    vote,
    forDelegate,
    stopReason || !l1 ? undefined : l2,
    l2Url,
    deployment
  );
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
  // The delegate's part of a signing link is on chain: this run did it, or the read says so.
  const authorizeDone =
    !!authorizeFor &&
    (authorized || (!!ready_?.votesProven && ready_.addressProven));
  // The link's voter has voted: every step of the link is behind it.
  const linkVoted =
    !!authorizeFor &&
    vote?.status === "blocked" &&
    vote.blocker.code === "ALREADY_VOTED";
  // The delegate's Ethereum address for this proposal is on chain and isn't the link's: nothing on
  // the link can be done, so no steps or tick box, only the blocker that says so.
  const linkTaken =
    !!authorizeFor &&
    vote?.status === "blocked" &&
    vote.blocker.code === "OTHER_L1_ADDRESS";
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
  // Power is shown until the vote is sent (or, signing for another address, until that's done).
  const showPower =
    !!forDelegate &&
    !stopReason &&
    !voteTx &&
    !authorizeDone &&
    claimStatus !== "error";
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
              (readError || claimStatus === "error" ? "error" : "loading"))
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
          {!linkTaken && (
            <SigningLinkSteps
              me="delegate"
              delegate={address}
              voter={authorizeFor}
              at={linkVoted ? 4 : authorizeDone ? 3 : 2}
              namesNow={linkVoted ? null : signingOverrides}
              paired={
                !!pairing?.arbitrumNames &&
                isAddressEqual(pairing.arbitrumNames, authorizeFor)
              }
            />
          )}
          {!authorizeDone && !linkVoted && !linkTaken && (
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
                  onChange={(e) =>
                    setConsent({ key: consentKey, checked: e.target.checked })
                  }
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
              Cancel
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
            (vote.status === "blocked" && vote.blocker.code === "L2_UNREADABLE")
              ? "unknown"
              : vote.status === "blocked" &&
                  vote.blocker.code === "NEEDS_L2_CLAIM"
                ? { claimed: vote.blocker.claimed }
                : vote.status === "blocked" &&
                    vote.blocker.code === "OTHER_L1_ADDRESS"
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
              This link asks{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to let{" "}
              <Addr value={activeSignLink.voter} on="ethereum" /> vote with its
              votes on this proposal. Connect{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to sign.
            </>
          )}
        </p>
      )}

      {showsHeader && forDelegate && (
        <VotingAs
          voter={address}
          delegate={forDelegate}
          power={shownPower}
          linked={!!linkedDelegate}
          brokenLink={
            pairing?.status === "broken"
              ? { names: pairing.arbitrumNames, signs: pairing.arbitrumSigns }
              : null
          }
          signsPerSnapshot={pairing?.status === "signing"}
          open={choosingDelegate}
          disabled={running}
          input={delegateInput}
          suggested={suggested}
          suggestedPowers={suggestedPowers}
          onToggle={() => {
            if (!choosingDelegate) setOpenedWith(delegateInput);
            else if (typedInvalid) setDelegateInput(openedWith);
            setChoosingDelegate((o) => !o);
          }}
          onInput={setDelegateInput}
          onPick={(delegate) => {
            setDelegateInput(delegate);
            setChoosingDelegate(false);
          }}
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
      ) : claimStatus === "error" ? (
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
          (!pairing || pairingError)) ||
        (needsOtherSigner && (!pairing || pairingError)) ||
        (vote.status === "blocked" &&
          vote.blocker.code === "NEEDS_L2_CLAIM" &&
          ownPairingUnknown) ? (
        pairingReadError || (
          <p
            data-testid="l1-vote-pairing-loading"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Checking this pairing
            on the chains…
          </p>
        )
      ) : arbitrumContractUnknown && codeReadError && !running ? (
        // Until the read settles, this contract may not exist on Ethereum: no blocker, which would
        // ask it to pair with itself.
        codeReadError
      ) : vote.status === "blocked" &&
        vote.blocker.code === "NEEDS_L2_CLAIM" &&
        maybeArbitrumOnly ? null : vote.status === "blocked" && !running ? (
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
          onOpenRpcSettings={isDevMode ? () => openSettings("rpc") : undefined}
        />
      ) : needsOtherSigner && pairing?.arbitrumSigns === false && !running ? (
        // No code on Arbitrum One, but a contract on Ethereum: no key to sign with, so like any
        // contract delegate it has to name this address on Arbitrum One.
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
          <p className="font-medium">This address can&apos;t sign for itself</p>
          <p className="text-muted-foreground">
            It&apos;s a contract on Ethereum, and the signature has to come from
            a private key. Pair it on Arbitrum One instead. A pairing takes{" "}
            {PAIRING_WAIT} to count on Ethereum, so it applies to later
            proposals, not this one.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link
              href={registrationHref({
                arbitrum: ctx.delegate,
                ethereum: ctx.voter,
              })}
            >
              Pair on Arbitrum One
            </Link>
          </Button>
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
          {voterIsContract && !queued && !running && (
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
              <details>
                <summary className="cursor-pointer">
                  Cancelled or dropped?
                </summary>
                <p>
                  Check the transaction in your wallet first. If it is still
                  pending, sending again could create a duplicate.
                </p>
                <Button variant="outline" onClick={forgetPending}>
                  I verified it was cancelled or dropped
                </Button>
              </details>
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
            onForget={queuedWaiting ? forgetPending : undefined}
            support={selectedSupport}
            queuedVote={lockedChoice !== null}
            waitingForTx={!!pending}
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
