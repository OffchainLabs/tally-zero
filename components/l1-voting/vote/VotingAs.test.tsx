// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { getAddress } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VotingAs } from "./VotingAs";

vi.mock("wagmi", () => ({ useAccount: () => ({ address: undefined }) }));
vi.mock("@/hooks/use-profile-name", () => ({ useProfileName: () => null }));

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
/** Prints as 0x0000...5aFE. */
const SOURCE = addr(0x5afe);
/** Prints as 0x0000...00b2. */
const OTHER = addr(0xb2);

/** The header as the panel renders it for a voter that names nobody on Ethereum. */
function renderVotingAs(props: Partial<ComponentProps<typeof VotingAs>> = {}) {
  render(
    <VotingAs
      voter={VOTER}
      delegate={VOTER}
      power={null}
      linked={false}
      brokenLink={null}
      signsPerSnapshot={false}
      open={false}
      disabled={false}
      input=""
      suggested={[]}
      suggestedPowers={undefined}
      onToggle={() => {}}
      onInput={() => {}}
      onPick={() => {}}
      {...props}
    />
  );
}

afterEach(cleanup);

it("says in the Change box that a personal wallet signs when you vote, and that only a contract has to pair first", () => {
  renderVotingAs({ open: true });
  const box = screen.getByTestId("l1-vote-options");
  const label = "The Arbitrum One address whose voting power to use";
  expect(box.querySelector("label > span")?.textContent).toBe(label);
  expect(screen.getByLabelText(label)).toBe(
    screen.getByTestId("l1-vote-delegate-input")
  );
  expect(box.querySelector(":scope > p")?.textContent).toBe(
    "A personal wallet can sign for this address when you vote. A Safe or other contract has to name this address on Arbitrum One first, which takes about 7 days to count on Ethereum. Pair your addresses"
  );
  expect(box.textContent).not.toMatch(/Not paired yet|that named this wallet/);
  const link = screen.getByTestId("l1-vote-start-pairing");
  expect(link.textContent).toBe("Pair your addresses");
  expect(link.getAttribute("href")).toBe("/delegates/l1-registration");
});

describe("a voter that names a source on Ethereum which doesn't name it on Arbitrum One", () => {
  /** The yellow box's paragraph, for a source that signs with its own key or is a contract. */
  function boxText(names: typeof OTHER | null, signs: boolean) {
    renderVotingAs({
      delegate: SOURCE,
      linked: true,
      brokenLink: { names, signs },
    });
    return screen.getByTestId("l1-vote-link-broken").querySelector("p + p")
      ?.textContent;
  }

  it.each([
    {
      who: "nobody",
      names: null,
      now: "hasn't named this address as its Ethereum address",
    },
    {
      who: "another wallet",
      names: OTHER,
      now: "names 0x0000...00b2 as its Ethereum address",
    },
  ])(
    "a contract source that names $who: says which proposals a new pairing counts on by their first vote",
    ({ names, now }) => {
      const text = boxText(names, false);
      expect(text).toBe(
        `On Ethereum this address names 0x0000...5aFE, but on Arbitrum One 0x0000...5aFE ${now}. 0x0000...5aFE has to name this address there, and a new pairing counts only on proposals whose first vote comes after Ethereum confirms it, about 7 days later.`
      );
      // A proposal that exists already, with no first vote yet, is not a new proposal.
      expect(text).not.toMatch(/new proposals/);
    }
  );

  it("still tells a source with its own key that it can sign, and how long a new pairing takes", () => {
    expect(boxText(null, true)).toBe(
      "On Ethereum this address names 0x0000...5aFE, but on Arbitrum One 0x0000...5aFE hasn't named this address as its Ethereum address. 0x0000...5aFE can sign to authorize this address for a new snapshot. The signature counts only if it is recorded on Ethereum first, and covers all proposals sharing that snapshot. A new pairing takes about 7 days to count on Ethereum."
    );
  });
});
