import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { type LaterVote, readCurrentVotes } from "@/lib/l1-voting/later-vote";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import {
  type Address,
  type PublicClient,
  isAddress,
  isAddressEqual,
} from "viem";

import {
  type Chain,
  ChainLogo,
  chainName,
} from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import { Button } from "@/components/ui/Button";
import { formatVotingPower as arb } from "@/lib/format-utils";
import { REGISTRATION_PATH, registrationHref } from "@/lib/l1-voting/pairing";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";

import { Addr, PAIRING_WAIT } from "./VoteStatus";

/** Suggested Arbitrum One addresses listed before "Show more". */
const SUGGESTED_SHOWN = 3;

/**
 * Who votes with what, as two labelled rows: the Ethereum wallet that votes, and the Arbitrum One
 * address whose voting power it uses, with that power once read. The connected wallet shows as a
 * "Connected wallet" pill, as on the registration page. `action` sits at the end of the second row.
 */
function VoteRoute({
  voter,
  delegate,
  power,
  action,
  noVoter = "None yet",
}: {
  /** Null: no Ethereum wallet is named yet. */
  voter: Address | null;
  delegate: Address;
  power: ShownPower | null;
  action?: ReactNode;
  /** Shown in place of a null `voter`. */
  noVoter?: string;
}) {
  const label = "w-28 shrink-0 text-xs text-muted-foreground";
  return (
    <dl
      className="space-y-1"
      data-testid="l1-vote-as-route"
      data-same={voter && isAddressEqual(voter, delegate) ? "true" : undefined}
    >
      <div className="flex gap-x-2">
        <dt className={label}>Voting wallet</dt>
        <dd className="flex flex-wrap items-center gap-x-2">
          <ChainTag chain="ethereum" />
          {voter ? (
            <AddressName address={voter} on="ethereum" />
          ) : (
            <span className="text-muted-foreground">{noVoter}</span>
          )}
        </dd>
      </div>
      <div className="flex gap-x-2">
        <dt className={label}>Voting power from</dt>
        <dd className="min-w-0 flex-1 space-y-0.5">
          <span className="flex flex-wrap items-center gap-x-2">
            <ChainTag chain="arbitrum" />
            <AddressName address={delegate} on="arbitrum" />
            {power && (
              <>
                <span aria-hidden className="text-muted-foreground">
                  ·
                </span>
                <PowerAmount power={power} />
              </>
            )}
            {action}
          </span>
          {power && (
            <span className="block text-xs text-muted-foreground">
              <PowerDetail power={power} voter={voter} />
            </span>
          )}
        </dd>
      </div>
    </dl>
  );
}

/**
 * The connected address is a contract wallet (a Safe) on Arbitrum One. It exists only there, so
 * it can't vote from this address on Ethereum: the wallet it names on Arbitrum One votes for it.
 * Same rows as any voter, with that wallet as the voting wallet, and what to do under them.
 */
export function ArbitrumContractSelf({
  address,
  names,
  atSnapshot,
  noVote,
  power,
}: {
  address: Address;
  /** The Ethereum address it names on Arbitrum One now. */
  names: Address | null;
  /**
   * Once the snapshot is locked: the Ethereum address it named there, if any. "unknown": the vote
   * read hasn't answered, or couldn't read Arbitrum One, so no wallet is named.
   */
  atSnapshot: { claimed: Address | null } | "unknown" | null;
  /** No wallet can vote with it on this proposal (closed, or no voting power): nothing to do. */
  noVote: boolean;
  power: ShownPower | null;
}) {
  // No query: for a connected contract the page leaves the Ethereum side empty.
  const pairHref = REGISTRATION_PATH;
  // On a locked proposal the wallet named at the snapshot votes; one named since counts later.
  const unknown = atSnapshot === "unknown";
  const voting = unknown ? null : atSnapshot ? atSnapshot.claimed : names;
  const namedSince =
    atSnapshot &&
    !unknown &&
    names &&
    !(voting && isAddressEqual(voting, names))
      ? names
      : null;
  const since = namedSince && (
    <p
      data-testid="l1-vote-arbitrum-contract-since"
      className="text-xs text-muted-foreground"
    >
      It names <Addr value={namedSince} on="ethereum" /> now. That pairing came
      too late for this proposal&apos;s snapshot, so it applies to later
      proposals, not this one.
    </p>
  );
  return (
    <div data-testid="l1-vote-arbitrum-contract" className="space-y-2 text-sm">
      <VoteRoute
        voter={voting}
        noVoter={
          unknown
            ? "Not known yet"
            : atSnapshot
              ? "None in time for this proposal's snapshot"
              : undefined
        }
        delegate={address}
        power={power}
        action={
          names && (
            <Link
              href={pairHref}
              data-testid="l1-vote-arbitrum-contract-pair"
              className="text-xs text-muted-foreground underline"
            >
              Change pairing
            </Link>
          )
        }
      />
      {noVote || unknown ? null : voting ? (
        <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2">
          <p className="font-medium">
            Connect <Addr value={voting} on="ethereum" /> to vote
          </p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so its
            votes are cast from the Ethereum wallet it names. A change takes{" "}
            {PAIRING_WAIT} to count.
          </p>
          {since}
        </div>
      ) : atSnapshot ? (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
          <p className="font-medium">
            No Ethereum wallet was paired in time for this proposal&apos;s
            snapshot
          </p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so it
            votes through an Ethereum wallet it names there.
            {!names &&
              ` A pairing takes ${PAIRING_WAIT} to count on Ethereum, so one made now applies to later proposals.`}
          </p>
          {since}
          {!names && (
            <Button asChild size="sm" variant="outline">
              <Link
                href={pairHref}
                data-testid="l1-vote-arbitrum-contract-pair"
              >
                Pair on Arbitrum One
              </Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
          <p className="font-medium">Name an Ethereum wallet to vote</p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so it
            votes through an Ethereum wallet it names there. Pairing takes{" "}
            {PAIRING_WAIT} to count.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link href={pairHref} data-testid="l1-vote-arbitrum-contract-pair">
              Pair on Arbitrum One
            </Link>
          </Button>
        </div>
      )}
    </div>
  );
}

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
                that snapshot.
              </>
            ) : (
              <>
                Votes from this address won&apos;t count on new proposals until{" "}
                <Addr value={delegate} on="arbitrum" /> names it on Arbitrum
                One.
              </>
            )}{" "}
            A new pairing takes {PAIRING_WAIT} to count on Ethereum.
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
              An Arbitrum One address that named this wallet as its Ethereum
              address, for example your Safe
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
            Not paired yet? Pairing starts on Arbitrum One and takes{" "}
            {PAIRING_WAIT} to count on Ethereum.{" "}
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

/** A chain's logo and name, in front of an address on that chain. */
function ChainTag({ chain }: { chain: Chain }) {
  return (
    <span
      data-chain={chain}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      <ChainLogo chain={chain} />
      {chainName(chain)}
    </span>
  );
}

type SnapshotPowerValue = {
  votingPower: bigint;
  l2Block: bigint;
  /**
   * Set on a NEEDS_L2_CLAIM read: the Ethereum wallet the delegate named at the snapshot, the only
   * one that can vote with this power on this proposal, or null for none.
   */
  onlyFrom?: Address | null;
};

/**
 * The delegate's voting power as the panel shows it: at the snapshot's Arbitrum One block (what
 * the proposal counts), or before the first vote fixes that block, now, as a preview.
 */
type ShownPower =
  | ({ kind: "snapshot"; l2BlockTime: Date | null } & SnapshotPowerValue)
  | { kind: "now"; votingPower: bigint };

export function PowerAmount({ power }: { power: ShownPower }) {
  return power.kind === "snapshot" ? (
    <strong data-testid="l1-vote-power">{arb(power.votingPower)} ARB</strong>
  ) : (
    <strong data-testid="l1-vote-power-now">
      {arb(power.votingPower)} ARB{" "}
      <span className="font-normal text-muted-foreground">now</span>
    </strong>
  );
}

export function PowerDetail({
  power,
  voter,
}: {
  power: ShownPower;
  /** The voting wallet shown beside it, if any. */
  voter?: Address | null;
}) {
  // Not counted for the voting wallet shown when only another wallet, or none, can use it.
  const elsewhere =
    power.kind === "snapshot" &&
    power.onlyFrom !== undefined &&
    !(power.onlyFrom && voter && isAddressEqual(power.onlyFrom, voter));
  return power.kind === "snapshot" ? (
    <span data-testid="l1-vote-power-at">
      {elsewhere ? "Voting power" : "Counted"} at Arbitrum One block{" "}
      {power.l2Block.toLocaleString()}
      {power.l2BlockTime ? ` (${power.l2BlockTime.toLocaleDateString()})` : ""},
      the block this proposal&apos;s snapshot uses
      {elsewhere &&
        (power.onlyFrom ? (
          <>
            . Only <Addr value={power.onlyFrom} on="ethereum" /> can vote with
            it on this proposal.
          </>
        ) : (
          ". No Ethereum wallet can vote with it on this proposal."
        ))}
    </span>
  ) : (
    <span data-testid="l1-vote-power-now-note">
      This number can change before you vote. This proposal counts voting power
      at an Arbitrum One block from about {ARBITRUM_CONFIRMATION_DAYS} days
      before its snapshot. The first vote fixes that block, and this panel then
      shows the power that counts.
    </span>
  );
}

export function useVotingPower(
  vote: LaterVote | undefined,
  forDelegate: Address | null,
  l2: PublicClient | undefined,
  l2Url: string,
  deployment: PinnedDeployment | null | undefined
): ShownPower | null {
  // The delegate's power at the snapshot, once the read knows it: on a ready vote, and on a
  // contract delegate's NEEDS_L2_CLAIM read, where only the wallet it named then (if any) can use it.
  const snapshotPower: SnapshotPowerValue | null =
    vote?.status === "ready"
      ? { votingPower: vote.votingPower, l2Block: vote.l2Block }
      : vote?.status === "blocked" && vote.blocker.code === "NEEDS_L2_CLAIM"
        ? {
            votingPower: vote.blocker.votingPower,
            l2Block: vote.blocker.l2Block,
            onlyFrom: vote.blocker.claimed,
          }
        : null;
  // Before the first vote there is no snapshot block to read: show the delegate's power now, as a
  // preview. A failed read only leaves the preview out.
  const beforeFirstVote =
    vote?.status === "blocked" &&
    (vote.blocker.code === "NOT_STARTED" || vote.blocker.code === "NOT_LOCKED");
  const { data: powerNow } = useQuery({
    queryKey: [
      "l1-voting",
      "votes-now",
      deployment?.l2ChainId,
      deployment?.l2Token,
      forDelegate,
      l2Url,
    ],
    queryFn: () =>
      readCurrentVotes({ l2: l2!, deployment: deployment! }, forDelegate!),
    enabled: beforeFirstVote && !!l2 && !!deployment && !!forDelegate,
    staleTime: 60_000,
    // Delegations can move while the panel is open. Off once the snapshot's power shows.
    refetchInterval: 60_000,
    retry: 1,
  });

  // The snapshot's Arbitrum block, dated, for the voting power line.
  const l2Block = snapshotPower?.l2Block ?? null;
  const { data: l2BlockTime } = useQuery({
    queryKey: ["l1-voting", "l2-block-time", l2Url, l2Block?.toString()],
    queryFn: async () =>
      new Date(
        Number((await l2!.getBlock({ blockNumber: l2Block! })).timestamp) * 1000
      ),
    enabled: !!l2 && l2Block !== null,
    staleTime: Infinity,
  });

  return snapshotPower
    ? { kind: "snapshot", ...snapshotPower, l2BlockTime: l2BlockTime ?? null }
    : beforeFirstVote && powerNow != null
      ? { kind: "now", votingPower: powerNow }
      : null;
}
