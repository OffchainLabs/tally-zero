import Link from "next/link";
import { type Address, isAddressEqual } from "viem";

import { Button } from "@/components/ui/Button";
import { REGISTRATION_PATH } from "@/lib/l1-voting/pairing";

import type { ShownPower } from "./use-voting-power";
import { VoteRoute } from "./VoteRoute";
import { Addr, PAIRING_WAIT } from "./VoteStatus";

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
