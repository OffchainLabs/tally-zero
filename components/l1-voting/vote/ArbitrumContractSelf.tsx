import Link from "next/link";
import { type Address, isAddressEqual } from "viem";

import { Button } from "@/components/ui/Button";
import { REGISTRATION_PATH } from "@/lib/l1-voting/pairing";
import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
} from "@/lib/l1-voting/timing";

import type { ShownPower } from "./use-voting-power";
import { VoteRoute } from "./VoteRoute";
import { Addr, PAIRING_WAIT } from "./VoteStatus";

// Before the first vote a pairing can still count for this proposal: what it has to be on time for.
const inTime = (after: string) =>
  `counts for this proposal only if Ethereum confirms it before the first vote, usually ${ARBITRUM_CONFIRMATION_DAYS} days after ${after} and up to ${ARBITRUM_CONFIRMATION_WORST_DAYS}.`;

/**
 * The connected address is a contract wallet (a Safe) on Arbitrum One. It exists only there, so
 * it can't vote from this address on Ethereum: the wallet it names on Arbitrum One votes for it.
 * Same rows as any voter, with that wallet as the voting wallet, and what to do under them. One
 * that names its own address is told to deploy on Ethereum first, or to name a wallet.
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
  // It names its own address, where no contract is deployed on Ethereum to vote from.
  const self = (a: Address | null) => !!a && isAddressEqual(a, address);
  const votesItself = self(voting);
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
      {self(namedSince) ? (
        <>
          It names its own address now. That pairing came too late for this
          proposal&apos;s snapshot. It applies to later proposals once this
          contract is deployed on Ethereum at the same address.
        </>
      ) : (
        <>
          It names <Addr value={namedSince} on="ethereum" /> now. That pairing
          came too late for this proposal&apos;s snapshot, so it applies to
          later proposals, not this one.
        </>
      )}
    </p>
  );
  return (
    <div data-testid="l1-vote-arbitrum-contract" className="space-y-2 text-sm">
      <VoteRoute
        voter={votesItself ? null : voting}
        noVoter={
          unknown
            ? "Not known yet"
            : votesItself
              ? "This address, not deployed on Ethereum"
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
      {noVote || unknown ? null : votesItself ? (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
          <p className="font-medium">
            This contract exists only on Arbitrum One
          </p>
          <p className="text-xs text-muted-foreground">
            {atSnapshot ? (
              <>
                For this proposal&apos;s snapshot it named its own address as
                its Ethereum address, and there is no contract at this address
                on Ethereum. To vote, deploy the contract on Ethereum at the
                same address before voting ends, and connect it there.
                {!namedSince &&
                  ` An Ethereum wallet named on Arbitrum One now takes ${PAIRING_WAIT} to count on Ethereum, so it applies to later proposals, not this one.`}
              </>
            ) : (
              <>
                On Arbitrum One it names its own address as its Ethereum
                address, and there is no contract at this address on Ethereum.
                To vote, deploy the contract on Ethereum at the same address, or
                name an Ethereum wallet on Arbitrum One. A pairing{" "}
                {inTime("it was made")}
              </>
            )}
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
      ) : voting ? (
        <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2">
          <p className="font-medium">
            Connect <Addr value={voting} on="ethereum" />{" "}
            {atSnapshot ? "to vote" : "when voting opens"}
          </p>
          <p className="text-xs text-muted-foreground">
            This contract wallet exists only on Arbitrum One, so its votes are
            cast from the Ethereum wallet it names there.
            {!atSnapshot && ` The pairing ${inTime("it was made")}`}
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
            This contract wallet exists only on Arbitrum One, so it votes
            through an Ethereum wallet it names there.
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
            This contract wallet exists only on Arbitrum One, so it votes
            through an Ethereum wallet it names there. That{" "}
            {inTime("the transaction")}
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
