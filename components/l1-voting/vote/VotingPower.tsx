import { type Address, isAddressEqual } from "viem";

import { formatVotingPower as arb } from "@/lib/format-utils";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";

import type { ShownPower } from "./use-voting-power";
import { Addr } from "./VoteStatus";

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
