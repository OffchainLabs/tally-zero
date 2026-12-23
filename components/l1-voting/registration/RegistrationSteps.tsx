import { AlertTriangle, Clock, Wallet } from "lucide-react";
import { type ReactNode } from "react";
import { type Hex, isAddress, isAddressEqual, isHash, zeroAddress } from "viem";

import {
  addressExplorerHref,
  AddressName,
} from "@/components/l1-voting/registration/AddressName";
import { SafeHandoff } from "@/components/l1-voting/registration/SafeHandoff";
import {
  HowEthereumReads,
  WhyEthereumClaimCanWait,
} from "@/components/l1-voting/registration/StepInfo";
import { TxButton } from "@/components/l1-voting/registration/tx";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Button } from "@/components/ui/Button";
import { formatShortDate, SECONDS_PER_DAY } from "@/lib/date-utils";
import { formatVotingPower } from "@/lib/format-utils";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";
import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
  PAIRING_WINDOW_DAYS,
} from "@/lib/l1-voting/timing";

import type { Registration } from "./use-registration";

export function registrationSteps(registration: Registration) {
  const {
    draft,
    actions,
    claim,
    safe,
    power,
    mappings,
    status,
    arbitrumIsWallet,
    ethereumIsWallet,
    mode,
    E,
    A,
    fmt,
  } = registration;
  const { address, arbitrum, ethereum, pairing } = draft;
  const { steps, removed, sameWallet, replaces, handover, bySignature } =
    draft.plan;
  const ethereumStep = steps.find((step) => step.chain === "ethereum");
  // A voter with an existing claim must change it here. The vote panel uses
  // that existing source until the new claim is confirmed.
  const canWait = !pairing?.ethereumNames && !sameWallet;
  const step1Done = pairing?.arbitrumSideOk;
  const step2Done = pairing?.ethereumSideOk;
  const consent =
    (!replaces || draft.confirmation.replace) &&
    (!handover || draft.confirmation.handover);
  // A contract wallet (a Safe, from Safe{Wallet}) is connected on one chain at a time, so it sends
  // each of its steps from a session on that step's chain.
  const contractSelf =
    arbitrumIsWallet && ethereumIsWallet && !!pairing && !pairing.arbitrumSigns;
  const contractOnArbitrum = !!pairing && !pairing.arbitrumSigns;
  const contractOnEthereum = contractSelf || draft.contractOnEthereum;
  const sendsStep1 =
    arbitrumIsWallet &&
    !(contractOnArbitrum && actions.ensureL2.isWrongNetwork);
  const sendsStep2 =
    ethereumIsWallet &&
    !(contractOnEthereum && actions.ensureL1.isWrongNetwork);
  const sameAddress =
    !!arbitrum && !!ethereum && isAddressEqual(arbitrum, ethereum);
  // A Safe at the same address on both chains keeps a list of owners on each, and a change on one
  // chain doesn't reach the other. Set once both lists are read and differ.
  const { owners } = safe;
  const ethereumOwners = safe.ethereumOwners.data;
  const otherOwnersOnEthereum =
    sameAddress &&
    owners?.length &&
    ethereumOwners?.length &&
    (ethereumOwners.length !== owners.length ||
      ethereumOwners.some(
        (owner) => !owners.some((o) => isAddressEqual(o, owner))
      ))
      ? ethereumOwners
      : null;
  const switchSession = (side: "arbitrum" | "ethereum") => {
    actions.pinCurrent();
    actions.open(side);
  };
  // A Safe's queue in Safe{Wallet}, by the chain of the step that goes to it. The owners on
  // Ethereum are the connected wallet's only when it is the Ethereum side.
  const queueHref = {
    arbitrum: safe.owners?.length
      ? safeAppHref(draft.l2Id, arbitrum!, "queue")
      : null,
    ethereum:
      ethereumIsWallet && safe.ethereumOwners.data?.length
        ? safeAppHref(draft.l1Id, address, "queue")
        : null,
  };
  // A claim in a Safe's queue waits for its signers, whichever network this session is on.
  const inQueue = (side: "arbitrum" | "ethereum") => {
    const state = actions.states[side];
    const href = queueHref[side];
    return state?.phase === "queued" && !state.dismiss && href ? (
      <>
        In the Safe&apos;s queue on {state.chainName}. Its signers still have to
        sign and execute it.{" "}
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2"
        >
          Open the queue in {SAFE_WALLET}
        </a>
      </>
    ) : null;
  };
  // The contract a step calls, in full: a claim sent from outside this page needs its address.
  const mappingLink = (side: "arbitrum" | "ethereum") => (
    <a
      href={addressExplorerHref(mappings[side], side)}
      target="_blank"
      rel="noopener noreferrer"
      className="break-all font-mono underline underline-offset-2"
    >
      {mappings[side]}
    </a>
  );
  // A done row links the transaction that did it: the one sent from this page, else the indexer's
  // record of the claim on screen.
  const sentTx = (id: "arbitrum" | "ethereum") =>
    actions.states[id]?.phase === "done" ? actions.states[id].hash : undefined;
  const indexedTx = (claim: { txHash: Hex } | null | undefined) =>
    claim && isHash(claim.txHash) ? claim.txHash : undefined;
  const step1Tx = sentTx("arbitrum") ?? indexedTx(claim.indexedClaim);
  // The second from which Ethereum can usually read step 1. claim.visibleBy holds the same moment
  // as text, and is set only when the indexer's time for the claim can be used.
  const visibleFrom =
    claim.visibleBy && claim.indexedClaim
      ? claim.indexedClaim.timestamp +
        ARBITRUM_CONFIRMATION_DAYS * SECONDS_PER_DAY
      : null;
  const step2Tx =
    sentTx("ethereum") ??
    indexedTx(
      claim.indexed?.l1Claimers?.find(
        (c) =>
          !!ethereum &&
          isAddress(c.l1Address) &&
          isAddressEqual(c.l1Address, ethereum)
      )
    );
  const step2Action = pairing && !step2Done && ethereum !== zeroAddress && (
    <>
      {canWait && (
        <p
          className="text-xs text-muted-foreground"
          data-testid="l1-reg-claim-can-wait"
        >
          This one-time claim is required before voting or proposing.{" "}
          {/* The vote panel starts from the address itself, so there is no source to choose. */}
          {sameAddress ? (
            "The vote panel asks for it before voting."
          ) : (
            <>
              To make it later, {E} chooses {A} as the voting power source in
              the vote panel, which asks it to confirm this claim before voting.
            </>
          )}{" "}
          <WhyEthereumClaimCanWait />
        </p>
      )}
      {ethereumStep?.state === "later" ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="l1-reg-step2-waits"
        >
          Available after the step above.
        </p>
      ) : ethereumIsWallet ? (
        <>
          {/* The Ethereum claim is read when a vote is cast, so the old source stops at once. Only a
              contract's Arbitrum One claim has to be in the state a proposal's first vote locks. */}
          {pairing.ethereumNames && (
            <Notice testId="l1-reg-replaces">
              After this step, this wallet votes with{" "}
              {arbitrumIsWallet ? "its own" : <>{A}&apos;s</>} voting power
              {power.votingPower !== undefined && (
                <> ({formatVotingPower(power.votingPower)} ARB now)</>
              )}
              {!pairing.arbitrumSigns ? (
                <>
                  {" "}
                  only on proposals whose first vote comes after Ethereum
                  confirms {arbitrumIsWallet ? "its" : <>{A}&apos;s</>} Arbitrum
                  One claim
                </>
              ) : bySignature ? (
                <>, with a signature from {A}</>
              ) : sameWallet ? null : (
                <>
                  , with a signature from {A} on proposals whose first vote
                  comes before Ethereum confirms {A}&apos;s Arbitrum One claim
                </>
              )}
              . It then can&apos;t vote with{" "}
              {isAddressEqual(pairing.ethereumNames, address) ? (
                "its own"
              ) : (
                <>
                  <AddressName address={pairing.ethereumNames} on="arbitrum" />
                  &apos;s
                </>
              )}
              {power.todayVotes !== undefined && (
                <> ({formatVotingPower(power.todayVotes)} ARB now)</>
              )}
              , on open proposals either. If an open proposal lets it use that
              voting power, vote there before this step.
            </Notice>
          )}
          {sendsStep2 ? (
            <TxButton
              data-testid="l1-reg-l1-submit"
              state={actions.states.ethereum}
              idle={
                sameWallet
                  ? "Name this wallet as its own Arbitrum One address"
                  : `Name ${arbitrum} as the voting power source`
              }
              note={
                safe.ethereumOwners.data?.length
                  ? `Ethereum transaction, sent to the Safe's queue in ${SAFE_WALLET}`
                  : actions.ensureL1.isWrongNetwork
                    ? "Ethereum transaction. Your wallet switches to Ethereum first."
                    : "Ethereum transaction"
              }
              queueHref={queueHref.ethereum}
              disabled={actions.busy || draft.readsFailed}
              onClick={() => void actions.claimOn("ethereum")}
            />
          ) : (
            <SwitchWallet
              testId="l1-reg-switch-ethereum"
              text={
                inQueue("ethereum") ?? "Next: connect this address on Ethereum."
              }
              onSwitch={() => switchSession("ethereum")}
            />
          )}
        </>
      ) : (
        <SwitchWallet
          testId="l1-reg-switch-ethereum"
          text={
            <>
              Only {E} can send this, on Ethereum. If it&apos;s your wallet,
              switch to it.
            </>
          }
          onSwitch={() => actions.open("ethereum")}
        />
      )}
    </>
  );

  const step1Body = pairing && (
    <>
      <p
        className="text-xs text-muted-foreground"
        data-testid="l1-reg-l2-claim"
        data-names={claim.arbitrumNamesNow ?? undefined}
        hidden={step1Done && !step1Tx}
      >
        {step1Done ? (
          step1Tx && <TxLink hash={step1Tx} chainId={draft.l2Id} />
        ) : claim.arbitrumNamesNow ? (
          <>
            Today it names{" "}
            <AddressName address={claim.arbitrumNamesNow} on="ethereum" />.
          </>
        ) : claim.revoked ? (
          "Not done: it names nobody (removed)."
        ) : (
          "Not done yet."
        )}
      </p>
      {step1Done && claim.arbitrumNamesNow && !sameWallet && (
        <p className="text-xs text-muted-foreground">
          Confirmed on Ethereum <HowEthereumReads />:{" "}
          <span data-testid="l1-reg-provable">
            {claim.provable
              ? "Yes. Ethereum can read this step now."
              : claim.provable === false
                ? visibleFrom !== null && visibleFrom < Date.now() / 1000
                  ? `Not yet. Confirmation is taking longer than the usual ${ARBITRUM_CONFIRMATION_DAYS} days.`
                  : `Not yet. Ethereum can read this step about ${ARBITRUM_CONFIRMATION_DAYS} days after it's made${visibleFrom !== null ? `, around ${formatShortDate(visibleFrom)}` : ""} (up to ${ARBITRUM_CONFIRMATION_WORST_DAYS} days if confirmation is delayed).`
                : `Not known yet. It usually takes ${ARBITRUM_CONFIRMATION_DAYS} days after the transaction, up to ${ARBITRUM_CONFIRMATION_WORST_DAYS}.`}
          </span>
        </p>
      )}
      {!step1Done && (
        <>
          <p
            className="flex gap-2 text-xs text-muted-foreground"
            data-testid="l1-reg-step1-wait"
          >
            <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              <span className="font-medium text-foreground">
                Confirmation on Ethereum usually takes{" "}
                {ARBITRUM_CONFIRMATION_DAYS} days, up to{" "}
                {ARBITRUM_CONFIRMATION_WORST_DAYS} days if delayed.{" "}
                <HowEthereumReads />
              </span>{" "}
              {/* What the address named today can still do is in the notice below. */}
              {ethereum === zeroAddress ? null : sameWallet &&
                pairing.arbitrumSigns &&
                claim.arbitrumNamesNow ? (
                <>
                  Until then, this wallet can sign for itself. Once a voting
                  wallet is recorded on Ethereum for a snapshot, only that
                  wallet can use this voting power on every proposal that shares
                  it.
                </>
              ) : pairing.arbitrumSigns && !sameWallet ? (
                <>
                  Until then,{" "}
                  {sameAddress ? (
                    <>{A} can sign for itself.</>
                  ) : (
                    <>
                      {A} can authorize {E} with a signing link from the vote
                      panel.
                    </>
                  )}{" "}
                  One signature covers every proposal that uses the same
                  Arbitrum One snapshot.
                  {/* The address it names today can be recorded for a snapshot instead. */}
                  {claim.arbitrumNamesNow && (
                    <>
                      {" "}
                      On Arbitrum One {A} names{" "}
                      <AddressName
                        address={claim.arbitrumNamesNow}
                        on="ethereum"
                      />{" "}
                      today, so the signature counts only if it is recorded on
                      Ethereum first.
                    </>
                  )}
                </>
              ) : (
                <>
                  {contractSelf ? (
                    "Even at the same address, the Arbitrum One registration must be confirmed before the voting power can be used on Ethereum."
                  ) : (
                    <>
                      Until then, {E} cannot use {A}’s voting power on Ethereum.
                    </>
                  )}{" "}
                  This step counts for a proposal only if Ethereum confirms it
                  before the first vote. Within {PAIRING_WINDOW_DAYS} days of
                  the proposal&apos;s creation is safe.
                </>
              )}
            </span>
          </p>
          {/* The replace warning is for the Arbitrum One side's own wallet. Naming it on Ethereum
              doesn't let another wallet change what it names. */}
          {replaces && !arbitrumIsWallet && (
            <Notice testId="l1-reg-arbitrum-names-other">
              On Arbitrum One, {A} names{" "}
              <AddressName address={claim.arbitrumNamesNow!} on="ethereum" /> as
              its Ethereum address
              {ethereum === zeroAddress ? (
                <>. Only {A} can remove it.</>
              ) : (
                <>
                  , not {E}. Only {A} can change that.
                </>
              )}
            </Notice>
          )}
          {replaces && arbitrumIsWallet && (
            <div className="space-y-2">
              <Notice testId="l1-reg-arbitrum-replaces">
                On Arbitrum One, {A} names{" "}
                <a
                  href={addressExplorerHref(
                    claim.arbitrumNamesNow!,
                    "ethereum"
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all font-mono underline underline-offset-2"
                >
                  {claim.arbitrumNamesNow}
                </a>{" "}
                today.{" "}
                {ethereum === zeroAddress ? (
                  "This step removes it."
                ) : (
                  <>
                    This step replaces it with{" "}
                    <a
                      href={addressExplorerHref(ethereum!, "ethereum")}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all font-mono underline underline-offset-2"
                    >
                      {ethereum}
                    </a>
                    .
                  </>
                )}{" "}
                <AddressName address={claim.arbitrumNamesNow!} on="ethereum" />{" "}
                can still vote with your voting power on proposals whose first
                vote comes before Ethereum confirms the change. Switching back
                takes about {ARBITRUM_CONFIRMATION_DAYS} days.
              </Notice>
              {sendsStep1 && !draft.confirmation.replace && (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-arbitrum-replace-confirm"
                  onClick={() =>
                    draft.setConfirmation({
                      ...draft.confirmation,
                      replace: true,
                    })
                  }
                >
                  {ethereum === zeroAddress ? "Remove it" : "Replace it"}
                </Button>
              )}
            </div>
          )}
          {handover && sendsStep1 && (
            <div
              data-testid="l1-reg-handover-check"
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
            >
              <p className="flex gap-2 font-medium">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                  aria-hidden
                />
                Check this Ethereum address before you continue
              </p>
              <p
                className="break-all pl-6 font-mono"
                data-testid="l1-reg-handover-address"
              >
                {ethereum}
              </p>
              <p className="pl-6">
                This step lets it vote on Ethereum with your voting power
                {power.votingPower !== undefined && (
                  <> ({fmt(power.votingPower)} now)</>
                )}{" "}
                until you change it. After a change, it can still vote on
                proposals whose first vote comes before Ethereum confirms that
                change. Being sent a link or a message about it, or seeing it
                name your address on Ethereum, doesn&apos;t show who controls
                it.
              </p>
              {otherOwnersOnEthereum && (
                <p className="pl-6" data-testid="l1-reg-handover-owners">
                  The Safe at this address on Ethereum has different owners.{" "}
                  <span className="block break-all font-mono">
                    {otherOwnersOnEthereum.join(", ")}
                  </span>
                </p>
              )}
              <label className="flex cursor-pointer items-start gap-2 pl-6">
                <input
                  type="checkbox"
                  data-testid="l1-reg-handover-confirm"
                  checked={draft.confirmation.handover}
                  disabled={actions.busy || draft.readsFailed}
                  onChange={(e) =>
                    draft.setConfirmation({
                      ...draft.confirmation,
                      handover: e.target.checked,
                    })
                  }
                  className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
                />
                <span>
                  It&apos;s my Ethereum wallet, or I confirmed it with its owner
                </span>
              </label>
            </div>
          )}
          {sendsStep1 ? (
            <TxButton
              data-testid="l1-reg-l2-submit"
              state={actions.states.arbitrum}
              idle={
                ethereum === zeroAddress
                  ? "Remove your Ethereum address"
                  : sameWallet
                    ? "Name this wallet as its own Ethereum address"
                    : `Name ${ethereum} as your Ethereum address`
              }
              note={
                safe.owners?.length
                  ? `Arbitrum One transaction, sent to the Safe's queue in ${SAFE_WALLET}`
                  : actions.ensureL2.isWrongNetwork
                    ? "Arbitrum One transaction. Your wallet switches to Arbitrum One first."
                    : "Arbitrum One transaction"
              }
              queueHref={queueHref.arbitrum}
              // Checking an earlier claim only reads the chain, so it doesn't wait for consent.
              disabled={
                actions.busy ||
                draft.readsFailed ||
                (!consent && actions.states.arbitrum?.phase !== "check")
              }
              onClick={() => void actions.claimOn("arbitrum")}
            />
          ) : arbitrumIsWallet ? (
            <SwitchWallet
              testId="l1-reg-switch-arbitrum"
              text={
                inQueue("arbitrum") ??
                "Next: connect this address on Arbitrum One."
              }
              onSwitch={() => switchSession("arbitrum")}
            />
          ) : pairing.arbitrumSigns ? (
            <SwitchWallet
              testId="l1-reg-switch-arbitrum"
              text={
                <>
                  Only {A} can send this, on Arbitrum One. If it&apos;s your
                  wallet, switch to it.
                </>
              }
              onSwitch={() => actions.open("arbitrum")}
            />
          ) : safe.ownersLoading ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="l1-reg-safe-owners-loading"
            >
              Checking the Safe&apos;s owners…
            </p>
          ) : safe.ownersError ? (
            <div className="space-y-2" data-testid="l1-reg-safe-owners-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read who owns {A}:{" "}
                {readErrorText(safe.ownersError)}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void safe.refetchOwners()}
              >
                Try again
              </Button>
            </div>
          ) : safe.owners && safe.owners.length > 0 ? (
            <SafeHandoff
              safe={arbitrum!}
              l2ChainId={draft.l2Id}
              onConnect={() => {
                actions.pinCurrent();
                actions.open("arbitrum");
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {A} is a contract this page can&apos;t drive. Have it call{" "}
              <code className="break-all text-xs">
                DelegateMapping.claim({ethereum})
              </code>{" "}
              at {mappingLink("arbitrum")} on Arbitrum One.
            </p>
          )}
        </>
      )}
    </>
  );

  const rows = steps.map((step) =>
    step.chain === "arbitrum"
      ? {
          ...step,
          canWait: false,
          title:
            ethereum === zeroAddress ? (
              <>On Arbitrum One, {A} removes the Ethereum address it names</>
            ) : sameWallet ? (
              <>On Arbitrum One, this wallet names itself</>
            ) : contractSelf ? (
              <>
                On Arbitrum One, this address names itself as its Ethereum
                address
              </>
            ) : (
              <>
                On Arbitrum One, {A} names {E} as its Ethereum address
              </>
            ),
          body: step1Body,
          call: (
            <>
              <Call>claim({ethereum})</Call> on the delegate mapping at{" "}
              {mappingLink("arbitrum")} on Arbitrum One, sent by{" "}
              {arbitrumIsWallet ? (
                "this wallet"
              ) : (
                <AddressName address={arbitrum!} on="arbitrum" />
              )}
            </>
          ),
        }
      : {
          ...step,
          canWait,
          title: sameWallet ? (
            <>On Ethereum, this wallet names itself</>
          ) : contractSelf ? (
            <>
              On Ethereum, this address names itself as its Arbitrum One address
            </>
          ) : (
            <>
              On Ethereum, {E} names {A} as its Arbitrum One address
            </>
          ),
          body: step2Done ? (
            <>
              {step2Tx && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="l1-reg-l1-claim"
                  data-names={pairing?.ethereumNames ?? undefined}
                >
                  <TxLink hash={step2Tx} chainId={draft.l1Id} />
                </p>
              )}
              {!ethereumIsWallet && !step1Done && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="l1-reg-l1-claim-unchecked"
                >
                  {E} sent this on Ethereum. Any address can name any Arbitrum
                  One address there, so it doesn&apos;t show who controls {E}.
                </p>
              )}
            </>
          ) : (
            <>
              <p
                className="text-xs text-muted-foreground"
                data-testid="l1-reg-l1-claim"
                data-names={pairing?.ethereumNames ?? undefined}
              >
                {pairing?.ethereumNames ? (
                  <>
                    Today it names{" "}
                    <AddressName
                      address={pairing.ethereumNames}
                      on="arbitrum"
                    />
                    .
                  </>
                ) : (
                  "Not done yet."
                )}
              </p>
              {step2Action}
            </>
          ),
          call: (
            <>
              <Call>claim({arbitrum})</Call> on the delegate mapping at{" "}
              {mappingLink("ethereum")} on Ethereum
            </>
          ),
        }
  );
  const left = rows.filter((r) => r.state !== "done").length;
  const nothingToDo =
    arbitrum && ethereum && !pairing
      ? draft.pairingError
        ? null
        : "Checking the chains…"
      : status === "same"
        ? step2Done
          ? "The Ethereum claim is complete. The vote panel will ask for a signature if the snapshot needs one."
          : mode === "other"
            ? "This address can sign for the snapshot and confirm its one-time Ethereum claim at its first vote."
            : "When you first vote, the vote panel will ask you to sign for the snapshot and confirm a one-time Ethereum claim."
        : bySignature
          ? null
          : removed
            ? "Nothing to do. On Arbitrum One, this address names no Ethereum address."
            : !ethereum || !arbitrum
              ? mode === "holder"
                ? "Nothing to do yet. Pick a voting wallet above."
                : `Nothing to do yet. Choose the ${arbitrum ? "Ethereum" : "Arbitrum One"} address above.`
              : "Nothing to do. This pairing is set up.";

  return { removed, rows, left, nothingToDo };
}
/** One contract call, as listed under "Transaction details". */
function Call({ children }: { children: ReactNode }) {
  return <code className="break-all text-[11px]">{children}</code>;
}

function Notice({
  testId,
  children,
}: {
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <p
      data-testid={testId}
      className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
      <span>{children}</span>
    </p>
  );
}

function SwitchWallet({
  testId,
  text,
  onSwitch,
}: {
  testId: string;
  text: React.ReactNode;
  onSwitch: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid={testId}>
      <p className="flex-1 text-sm text-muted-foreground">{text}</p>
      <Button variant="outline" onClick={onSwitch}>
        <Wallet className="mr-2 h-4 w-4" />
        Switch wallet
      </Button>
    </div>
  );
}
