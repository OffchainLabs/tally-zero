import { AlertTriangle } from "lucide-react";
import { type Address, isAddressEqual, zeroAddress } from "viem";

import { ChainLogo } from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import { type EthereumToday } from "@/components/l1-voting/registration/voting-power";
import {
  type Part,
  PowerBar,
  Tile,
} from "@/components/l1-voting/registration/VotingChoice";
import { Button } from "@/components/ui/Button";
import { type AddressFormat } from "@/lib/address-format";
import { formatVotingPower, shortenAddress } from "@/lib/format-utils";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { readErrorText } from "@/lib/l1-voting/read-error";
import { cn } from "@/lib/utils";

import type { Registration } from "./use-registration";

export function registrationPowerSummary(
  registration: Registration,
  format: AddressFormat
) {
  const {
    draft,
    power,
    todayInfo,
    arbitrumIsWallet,
    mode,
    claim,
    fmt,
    delegation,
  } = registration;
  const { arbitrum, ethereum } = draft;
  // What's in place today, before any change.
  const today = (() => {
    if (draft.unavailableSide === "arbitrum")
      return {
        warn: true,
        text: "The selected source is only deployed on Ethereum, so it can't supply voting power on Arbitrum One.",
      };
    if (mode === "voter") {
      if (
        !todayInfo.ethereumToday ||
        draft.ownEthereumCode.data === undefined ||
        draft.ownArbitrumCode.data === undefined
      )
        return null;
      // A contract can't sign for itself, and with no code on Ethereum it can't send there. The
      // source on screen is already chosen, so this says only what holds today.
      if (
        (todayInfo.ethereumToday.own || draft.unavailableSide === "ethereum") &&
        !(
          signsWithOwnKey(draft.ownEthereumCode.data) &&
          signsWithOwnKey(draft.ownArbitrumCode.data)
        )
      ) {
        const named = draft.ownArbitrumNames;
        const self = (a: Address | null | undefined) =>
          !!a && isAddressEqual(a, draft.address);
        if (!draft.contractOnEthereum)
          return {
            warn: true,
            text: (
              <>
                This contract is only deployed on Arbitrum One, so it can&apos;t
                vote on Ethereum.
                {named && !self(named) && (
                  <>
                    {" "}
                    On Arbitrum One it names{" "}
                    <AddressName address={named} on="ethereum" />.
                  </>
                )}
              </>
            ),
          };
        // Both claims name the contract itself: nothing left to send.
        if (!draft.ethereumOnly && self(named) && self(draft.ownEthereumNames))
          return {
            warn: false,
            text: (
              <>
                This contract names itself on Arbitrum One and on Ethereum. It
                votes on Ethereum with its own voting power (
                {fmt(todayInfo.ethereumToday.votes)}) only on proposals whose
                first vote comes after Ethereum confirms its Arbitrum One claim.
              </>
            ),
          };
        return {
          warn: true,
          text: draft.ethereumOnly ? (
            "This contract is only deployed on Ethereum, so it can't vote with its own voting power."
          ) : self(named) ? (
            "This contract names itself on Arbitrum One. Confirm the Ethereum claim before voting."
          ) : named ? (
            <>
              On Arbitrum One this contract names{" "}
              <AddressName address={named} on="ethereum" /> as its Ethereum
              address, so it can&apos;t vote on Ethereum with its own voting
              power.
            </>
          ) : (
            "On Arbitrum One this contract names no Ethereum address, so its own voting power isn't used on Ethereum yet."
          ),
        };
      }
      return {
        warn: todayInfo.ethereumToday.counts === false,
        text: (
          <EthereumTodayText
            today={todayInfo.ethereumToday}
            signing={todayInfo.todayStatus === "signing"}
            sourceSigns={todayInfo.todaySigns === true}
            failed={todayInfo.todayFailed}
            alsoVotes={draft.ownNamesOtherOnArbitrum}
          />
        ),
      };
    }
    if (
      mode !== "holder" ||
      !arbitrum ||
      draft.arbitrumClaim.isPending ||
      claim.arbitrumClaimFailed ||
      // Naming nobody, an EOA votes from itself and a contract doesn't: unknown until the code read.
      // And the EOA only while it names no other address on Ethereum: unknown until that claim is
      // read.
      (!claim.arbitrumNamesNow &&
        (!draft.ownArbitrumCode.isSuccess ||
          (signsWithOwnKey(draft.ownArbitrumCode.data) &&
            !draft.ownEthereumSide.isSuccess)))
    )
      return null;
    return {
      warn: false,
      text: claim.arbitrumNamesNow ? (
        isAddressEqual(claim.arbitrumNamesNow, draft.address) ? (
          "On Arbitrum One, this wallet names its own address as its Ethereum wallet."
        ) : (
          <>
            On Arbitrum One, this wallet names{" "}
            <AddressName address={claim.arbitrumNamesNow} on="ethereum" /> as
            its Ethereum wallet.
          </>
        )
      ) : signsWithOwnKey(draft.ownArbitrumCode.data) ? (
        draft.ownNamesOtherOnEthereum ? (
          <>
            On Arbitrum One, this wallet names no other Ethereum wallet, but on
            Ethereum it names{" "}
            <AddressName address={draft.ownEthereumNames!} on="arbitrum" />, so
            its votes there don&apos;t use its own voting power.
          </>
        ) : (
          "On Arbitrum One, this wallet names no other Ethereum wallet: it votes on Ethereum from itself."
        )
      ) : (
        <>
          On Arbitrum One, this wallet names no Ethereum wallet, so its voting
          power isn&apos;t used on Ethereum.
        </>
      ),
    };
  })();

  // After this: what each side votes with once the To do list is done.
  const shown = (a: Address) => (format === "full" ? a : shortenAddress(a));
  const theirsLabel = arbitrum
    ? `${shown(arbitrum)}'s voting power`
    : "Their voting power";
  const afterThis = (() => {
    if (draft.unavailableSide)
      return (
        <Tile
          chain={draft.unavailableSide}
          who="Contract not deployed"
          value="Choose another address"
          testId={`l1-reg-after-${draft.unavailableSide}`}
        />
      );
    if (mode === "voter" && arbitrum) {
      const onEthereum = arbitrumIsWallet ? power.ownVotes : power.votingPower;
      const vp = power.votingPower;
      const own = power.ownVotes;
      // An address the wallet names on Arbitrum One can vote with the wallet's own voting power, so
      // that part isn't drawn as unused.
      const alsoVotes = arbitrumIsWallet ? null : draft.ownNamesOtherOnArbitrum;
      const parts: { part: Part; value: bigint; label: string }[] =
        arbitrumIsWallet || vp === undefined || own === undefined
          ? []
          : delegation.alreadyDelegated
            ? [
                {
                  part: "yours",
                  value: delegation.delegatedToArbitrum!,
                  label: "The ARB you hold",
                },
                {
                  part: "theirs",
                  value:
                    vp > delegation.delegatedToArbitrum!
                      ? vp - delegation.delegatedToArbitrum!
                      : BigInt(0),
                  // Not the whole of it: the part before this one is in it too.
                  label: `Rest of ${theirsLabel}`,
                },
                {
                  part: "unused",
                  value: own,
                  label: "Delegated to you by others, not used",
                },
              ]
            : [
                {
                  part: "unused",
                  value: own,
                  label: "Your voting power, not used",
                },
                { part: "theirs", value: vp, label: theirsLabel },
              ];
      const drawn = parts.filter((p) => !(alsoVotes && p.part === "unused"));
      return (
        <div className="space-y-2.5">
          <div className="grid gap-2 sm:grid-cols-2">
            {/* A contract only on Ethereum has no account to vote from on Arbitrum One. */}
            <Tile
              chain="arbitrum"
              who={draft.ethereumOnly ? "This contract" : "You vote with"}
              value={draft.ethereumOnly ? "Not deployed" : fmt(power.ownVotes)}
              testId="l1-reg-after-arbitrum"
            />
            <Tile
              chain="ethereum"
              who="You vote with"
              value={fmt(onEthereum)}
              testId="l1-reg-after-ethereum"
            />
          </div>
          {drawn.length > 0 && (
            <PowerBar
              parts={drawn.map((p) => ({ ...p, amount: fmt(p.value) }))}
            />
          )}
          {alsoVotes && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="l1-reg-after-also-votes"
            >
              On Arbitrum One this wallet still names{" "}
              <AddressName address={alsoVotes} on="ethereum" />, which can vote
              on Ethereum with your voting power ({fmt(power.ownVotes)}).
            </p>
          )}
        </div>
      );
    }
    // While the voting wallet is being picked, the empty side isn't a choice of nobody.
    if (!arbitrum || (!ethereum && draft.choosing === "ethereum")) return null;
    const holder = arbitrumIsWallet ? "This wallet" : shown(arbitrum);
    let voter = ethereum ? shown(ethereum) : null;
    if (ethereum === zeroAddress) {
      // Only the connected holder's Ethereum claim is available here.
      const signs = draft.pairing?.arbitrumSigns;
      if (signs === undefined) return null;
      if (signs && (!arbitrumIsWallet || !draft.ownEthereumSide.isSuccess))
        return null;
      voter = signs && !draft.ownNamesOtherOnEthereum ? holder : null;
    }
    return (
      <div className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Tile
            chain="arbitrum"
            who={`${holder} votes with`}
            value={fmt(power.votingPower)}
            testId="l1-reg-after-arbitrum"
          />
          <Tile
            chain="ethereum"
            who={voter ? `${voter} votes with` : "Nobody votes with it"}
            value={voter ? fmt(power.votingPower) : "Not used"}
            testId="l1-reg-after-ethereum"
          />
        </div>
      </div>
    );
  })();

  return {
    afterThis,
    current: (
      <>
        {today && (
          <p
            className={cn(
              "flex items-start gap-2 rounded-md px-3 py-2 text-sm",
              today.warn ? "bg-amber-500/10" : "bg-muted/40"
            )}
            data-testid="l1-reg-today"
          >
            {today.warn ? (
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
                aria-hidden
              />
            ) : (
              <span className="flex h-5 items-center">
                <ChainLogo
                  chain={mode === "holder" ? "arbitrum" : "ethereum"}
                />
              </span>
            )}
            <span>
              <span className="mr-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Today
              </span>
              {today.text}
            </span>
          </p>
        )}
        {mode === "voter" &&
          todayInfo.ethereumToday &&
          todayInfo.todayFailed && (
            <div className="space-y-2" data-testid="l1-reg-today-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read whether{" "}
                <AddressName
                  address={todayInfo.ethereumToday.source}
                  on="arbitrum"
                />{" "}
                names this wallet back on Arbitrum One:{" "}
                {readErrorText(todayInfo.todayPairingError)}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void todayInfo.refetchTodayPairing()}
              >
                Try again
              </Button>
            </div>
          )}
      </>
    ),
  };
}
/** What the connected wallet votes with on Ethereum now, in one line. */
function EthereumTodayText({
  today,
  signing,
  sourceSigns,
  failed,
  alsoVotes,
}: {
  today: EthereumToday;
  /**
   * The source is an EOA that names nobody on Arbitrum One. It can authorize
   * this wallet for a snapshot by signing.
   */
  signing: boolean;
  /** The source signs with its own key, so it can sign for this wallet on a proposal. */
  sourceSigns: boolean;
  /** Whether the source names this wallet back couldn't be read. */
  failed: boolean;
  /** The Ethereum address the wallet names on Arbitrum One, if another: it can vote too. */
  alsoVotes: Address | null;
}) {
  const amount = (
    <span className="font-medium">
      {today.votes === undefined
        ? "…"
        : `${formatVotingPower(today.votes)} ARB`}
    </span>
  );
  if (today.own)
    return alsoVotes ? (
      <>
        This wallet can sign to use its own voting power ({amount}). On Arbitrum
        One it still names <AddressName address={alsoVotes} on="ethereum" />.
        Once either wallet is recorded on Ethereum for a snapshot, only that
        wallet can vote with this power on all proposals sharing it.
      </>
    ) : (
      <>This wallet votes on Ethereum with its own voting power: {amount}.</>
    );
  const X = <AddressName address={today.source} on="arbitrum" />;
  // Not known yet whether the source counts: no claim either way.
  if (today.counts === undefined)
    return (
      <>
        This wallet names {X} on Ethereum.
        {!failed && <> Checking whether {X} names it back on Arbitrum One…</>}
      </>
    );
  if (today.counts === false)
    return sourceSigns ? (
      <>
        This wallet names {X} on Ethereum. {X} names another wallet on Arbitrum
        One. Its signature can authorize this wallet only if it is recorded on
        Ethereum first.
      </>
    ) : (
      <>
        This wallet names {X} on Ethereum, but {X} doesn&apos;t name it back on
        Arbitrum One. It needs that to vote with {X}&apos;s voting power.
      </>
    );
  if (signing)
    return (
      <>
        This wallet names {X} on Ethereum. To use its voting power ({amount}),
        ask {X} to sign for each new snapshot or register this wallet on
        Arbitrum One.
      </>
    );
  // The claim may be too new for Ethereum to read, and nothing here reads whether it is: the
  // condition holds before and after the confirmation.
  return (
    <>
      On Arbitrum One, {X} names this wallet, so it votes on Ethereum with {X}
      &apos;s voting power ({amount}) {sourceSigns ? "" : "only "}on proposals
      whose first vote comes after Ethereum confirms {X}&apos;s Arbitrum One
      claim.
    </>
  );
}
