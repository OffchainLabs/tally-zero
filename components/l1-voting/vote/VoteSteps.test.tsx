// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { getAddress, keccak256, toHex } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import type { CopyCtx } from "./VoteStatus";
import { Ready, type ReadyVote } from "./VoteSteps";

vi.mock("@/env", () => ({ env: {} }));

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
/** Prints as 0x0000...00A1. */
const VOTER = addr(0xa1);
/** Prints as 0x0000...00D1. */
const DELEGATE = addr(0xd1);

const vote: ReadyVote = {
  status: "ready",
  head: BigInt(100),
  snapshotBlock: BigInt(90),
  assertionHash: keccak256(toHex("assertion")),
  l2Block: BigInt(5000),
  votingPower: BigInt(1),
  proofCalls: [],
  signer: null,
  votesProven: false,
  addressProven: false,
  l1Claim: { replaces: null },
};

/** The name of one step, as the list prints it before anything is sent. */
function stepName(
  kind: string,
  who: Pick<CopyCtx, "delegate" | "voter" | "connected">,
  authorize = false
) {
  render(
    <Ready
      vote={vote}
      plan={null}
      rows={[]}
      running={false}
      authorize={authorize}
      authorizeChecked={false}
      codePending={false}
      inputInvalid={false}
      queued={false}
      queuedPlan={null}
      support={1}
      queuedVote={false}
      waitingForTx={false}
      supportLabel="For"
      onSupport={() => {}}
      onVote={() => {}}
      ctx={{ chainId: 1, head: BigInt(100), ...who }}
    />
  );
  return screen
    .getByTestId("l1-vote-steps")
    .querySelector(`li[data-kind="${kind}"] > span > span`)?.textContent;
}

afterEach(cleanup);

it.each([
  {
    who: "a wallet voting with its own voting power",
    ctx: { delegate: VOTER, voter: VOTER, connected: VOTER },
    authorize: false,
    text: "Prove that this address votes with its own voting power",
  },
  {
    who: "a voter using another address's voting power",
    ctx: { delegate: DELEGATE, voter: VOTER, connected: VOTER },
    authorize: false,
    text: "Prove that this address can vote with 0x0000...00D1's voting power",
  },
  {
    who: "a delegate on a signing link",
    ctx: { delegate: DELEGATE, voter: VOTER, connected: DELEGATE },
    authorize: true,
    text: "Prove that 0x0000...00A1 can vote with this address's voting power",
  },
])(
  'names the address step for $who without "votes for", which the list uses for the choice',
  ({ ctx, authorize, text }) => {
    expect(stepName("address", ctx, authorize)).toBe(text);
  }
);
