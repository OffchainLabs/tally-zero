import Link from "next/link";
import { useState } from "react";
import { type Address, isAddress, isAddressEqual } from "viem";

import { Button } from "@/components/ui/Button";
import { formatVotingPower as arb } from "@/lib/format-utils";
import { REGISTRATION_PATH, registrationHref } from "@/lib/l1-voting/pairing";

import type { ShownPower } from "./use-voting-power";
import { VoteRoute } from "./VoteRoute";
import { Addr, PAIRING_WAIT } from "./VoteStatus";

/** Suggested Arbitrum One addresses listed before "Show more". */
const SUGGESTED_SHOWN = 3;

/**
 * Arbitrum One addresses that, the indexer says, named this address as their Ethereum address on
 * Arbitrum One.
 * Anyone can name any address, so the ones with voting power come first, each shows in full, and
 * only a few show until asked.
 */
function SuggestedDelegates({
  suggested,
  powers,
  disabled,
  onPick,
}: {
  suggested: Address[];
  powers: ReadonlyMap<Address, bigint> | undefined;
  disabled: boolean;
  onPick: (delegate: Address) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  if (suggested.length === 0) return null;
  const shown = showAll ? suggested : suggested.slice(0, SUGGESTED_SHOWN);
  return (
    <div className="space-y-1">
      <p
        className="text-xs text-muted-foreground"
        data-testid="l1-vote-suggested-note"
      >
        Anyone on Arbitrum One can name this address as its Ethereum address, so
        being listed here proves nothing. Pick one only if you know who runs it.
      </p>
      <ul className="space-y-1" data-testid="l1-vote-suggested">
        {shown.map((d) => {
          const power = powers?.get(d);
          return (
            <li
              key={d}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs"
            >
              <span className="min-w-0 flex-1">
                The indexer says <Addr value={d} on="arbitrum" full /> named
                this address as its Ethereum address on Arbitrum One.
                {power !== undefined && (
                  <span
                    className="block text-muted-foreground"
                    data-testid="l1-vote-suggested-power"
                  >
                    Voting power on Arbitrum One: {arb(power)} ARB now
                  </span>
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="l1-vote-use-suggested"
                data-delegate={d}
                disabled={disabled}
                onClick={() => onPick(d)}
              >
                Vote with its votes
              </Button>
            </li>
          );
        })}
      </ul>
      {suggested.length > shown.length && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline"
          data-testid="l1-vote-suggested-more"
          onClick={() => setShowAll(true)}
        >
          Show {suggested.length - shown.length} more
        </button>
      )}
    </div>
  );
}

export function VotingAs({
  voter,
  delegate,
  power,
  linked,
  brokenLink,
  signsPerSnapshot,
  open,
  disabled,
  input,
  suggested,
  suggestedPowers,
  onToggle,
  onInput,
  onPick,
}: {
  voter: Address;
  delegate: Address;
  /** The delegate's voting power, once read. */
  power: ShownPower | null;
  /** This address already names the delegate on Ethereum: changing it is the pairing page's job. */
  linked: boolean;
  /**
   * Linked on Ethereum, but on Arbitrum One the delegate doesn't name this address. An EOA
   * delegate (`signs`) can still authorize it for a snapshot.
   */
  brokenLink: { names: Address | null; signs: boolean } | null;
  /**
   * Only the Ethereum side has claimed the EOA. The delegate can authorize
   * this wallet via the signing link for each new snapshot.
   */
  signsPerSnapshot: boolean;
  /** The "Change" box is open. */
  open: boolean;
  disabled: boolean;
  input: string;
  suggested: Address[];
  /** Arbitrum One voting power by suggested address, where it could be read. */
  suggestedPowers: ReadonlyMap<Address, bigint> | undefined;
  onToggle: () => void;
  onInput: (value: string) => void;
  onPick: (delegate: Address) => void;
}) {
  const self = isAddressEqual(voter, delegate);
  const others = linked
    ? []
    : suggested.filter((d) => !isAddressEqual(d, delegate));
  const invalid = open && input !== "" && !isAddress(input);
  // 40 hex characters whose mixed case fails the checksum: a typo, or a letter in the wrong case.
  const badChecksum = invalid && isAddress(input, { strict: false });

  return (
    <div
      className="space-y-2 text-sm"
      data-testid="l1-vote-as"
      data-linked={linked ? (brokenLink ? "broken" : "true") : undefined}
    >
      <VoteRoute
        voter={voter}
        delegate={delegate}
        power={power}
        action={
          linked ? (
            !brokenLink &&
            !signsPerSnapshot && (
              <Link
                href={registrationHref({ arbitrum: delegate, ethereum: voter })}
                data-testid="l1-vote-change-delegate"
                className="text-xs text-muted-foreground underline"
              >
                Change pairing
              </Link>
            )
          ) : (
            <button
              type="button"
              data-testid="l1-vote-change"
              aria-expanded={open}
              className="text-xs text-muted-foreground underline"
              onClick={onToggle}
              disabled={disabled}
            >
              {open ? "Close" : "Change"}
            </button>
          )
        }
      />

      {linked && brokenLink && (
        <div
          data-testid="l1-vote-link-broken"
          className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
        >
          <p className="font-medium">
            <Addr value={delegate} on="arbitrum" /> doesn&apos;t name this
            address on Arbitrum One
          </p>
          <p className="text-xs text-muted-foreground">
            On Ethereum this address names{" "}
            <Addr value={delegate} on="arbitrum" />, but on Arbitrum One{" "}
            <Addr value={delegate} on="arbitrum" />{" "}
            {brokenLink.names ? (
              <>
                names <Addr value={brokenLink.names} on="ethereum" /> as its
                Ethereum address
              </>
            ) : (
              "hasn't named this address as its Ethereum address"
            )}
            .{" "}
            {brokenLink.signs ? (
              <>
                <Addr value={delegate} on="arbitrum" /> can sign to authorize
                this address for a new snapshot. The signature counts only if it
                is recorded on Ethereum first, and covers all proposals sharing
                that snapshot. A new pairing takes {PAIRING_WAIT} to count on
                Ethereum.
              </>
            ) : (
              <>
                <Addr value={delegate} on="arbitrum" /> has to name this address
                there, and a new pairing counts only on proposals whose first
                vote comes after Ethereum confirms it, {PAIRING_WAIT} later.
              </>
            )}
          </p>
          <Button asChild size="sm" variant="outline">
            <Link
              href={registrationHref({ arbitrum: delegate, ethereum: voter })}
              data-testid="l1-vote-fix-link"
            >
              Fix pairing
            </Link>
          </Button>
        </div>
      )}

      {linked && signsPerSnapshot && (
        <div
          data-testid="l1-vote-link-signing"
          className="space-y-1 rounded-md border bg-muted/30 px-3 py-2 text-xs"
        >
          <p className="text-sm font-medium">
            <Addr value={delegate} on="arbitrum" /> may need to sign for each
            new snapshot
          </p>
          <p className="text-muted-foreground">
            This address names <Addr value={delegate} on="arbitrum" /> on
            Ethereum, but <Addr value={delegate} on="arbitrum" /> hasn&apos;t
            named it on Arbitrum One. When prompted, send it a signing link from
            this panel. One signature covers all proposals that use the same
            Arbitrum One snapshot. Registering this address on Arbitrum One
            avoids future signatures and takes {PAIRING_WAIT} to count on
            Ethereum.{" "}
            <Link
              href={registrationHref({
                arbitrum: delegate,
                ethereum: voter,
                method: "register",
              })}
              className="underline"
            >
              Pair on Arbitrum One
            </Link>
          </p>
        </div>
      )}

      <SuggestedDelegates
        suggested={others}
        powers={suggestedPowers}
        disabled={disabled}
        onPick={onPick}
      />

      {open && !linked && (
        <div
          data-testid="l1-vote-options"
          className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs"
        >
          <label className="block space-y-1">
            <span className="text-muted-foreground">
              The Arbitrum One address whose voting power to use
            </span>
            <input
              data-testid="l1-vote-delegate-input"
              className="w-full rounded border bg-background p-2 font-mono text-sm"
              placeholder="0x…"
              value={input}
              disabled={disabled}
              aria-invalid={invalid}
              onChange={(e) => onInput(e.target.value.trim())}
            />
            {invalid && (
              <span
                data-testid="l1-vote-delegate-invalid"
                className="block text-destructive"
              >
                {badChecksum
                  ? "This address doesn't match its checksum. Check it for a typo."
                  : "Enter a full address: 0x followed by 40 hex characters."}
              </span>
            )}
          </label>
          {!self && (
            <button
              type="button"
              data-testid="l1-vote-use-own"
              className="block text-left text-muted-foreground underline"
              onClick={() => onPick(voter)}
              disabled={disabled}
            >
              Use this address&apos;s own votes instead
            </button>
          )}
          <p className="text-muted-foreground">
            A personal wallet can sign for this address when you vote. A Safe or
            other contract has to name this address on Arbitrum One first, which
            takes {PAIRING_WAIT} to count on Ethereum.{" "}
            <Link
              href={REGISTRATION_PATH}
              data-testid="l1-vote-start-pairing"
              className="underline"
            >
              Pair your addresses
            </Link>
          </p>
        </div>
      )}
    </div>
  );
}
