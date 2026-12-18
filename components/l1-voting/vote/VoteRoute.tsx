import type { ReactNode } from "react";
import { type Address, isAddressEqual } from "viem";

import {
  type Chain,
  ChainLogo,
  chainName,
} from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";

import type { ShownPower } from "./use-voting-power";
import { PowerAmount, PowerDetail } from "./VotingPower";

/**
 * Who votes with what, as two labelled rows: the Ethereum wallet that votes, and the Arbitrum One
 * address whose voting power it uses, with that power once read. The connected wallet shows as a
 * "Connected wallet" pill, as on the registration page. `action` sits at the end of the second row.
 */
export function VoteRoute({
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
