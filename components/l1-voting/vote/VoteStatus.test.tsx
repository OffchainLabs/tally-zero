// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { type Address, getAddress, isAddressEqual } from "viem";
import { afterEach, describe, expect, it } from "vitest";

import type { LaterVoteBlocker } from "@/lib/l1-voting/later-vote";

import { Blocked, type CopyCtx, type PairingNow } from "./VoteStatus";

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
/** A contract (a Safe). Prints as 0x0000...5aFE. */
const SAFE = addr(0x5afe);
/** Prints as 0x0000...00A1. */
const WALLET = addr(0xa1);
/** Prints as 0x0000...00b2. */
const OTHER = addr(0xb2);

const BEFORE_FIRST_VOTE: LaterVoteBlocker[] = [
  { code: "NOT_STARTED", snapshotBlock: BigInt(200) },
  { code: "NOT_LOCKED" },
];
/** What a wallet with its own key reads before the first vote, voting with its own voting power. */
const READY =
  "Ready. When voting opens, this address signs a free message and sends up to 3 Ethereum transactions, so keep some ETH on Ethereum.";

function needsClaim(
  claimed: Address | null,
  claimedNow: Address | null
): LaterVoteBlocker {
  return {
    code: "NEEDS_L2_CLAIM",
    claimed,
    claimedNow,
    votingPower: BigInt(1),
    l2Block: BigInt(5000),
  };
}

/** Blocked as the panel renders it: what it says, and where its links go. */
function show(
  blocker: LaterVoteBlocker,
  who: Pick<CopyCtx, "delegate" | "voter" | "connected"> & Partial<CopyCtx>,
  pairing: PairingNow | null = null,
  contractOnEthereum = false
) {
  render(
    <Blocked
      blocker={blocker}
      ctx={{ chainId: 1, head: BigInt(100), ...who }}
      pairing={pairing}
      contractOnEthereum={contractOnEthereum}
    />
  );
  const readiness = screen.queryByTestId("l1-vote-readiness");
  return {
    text: screen.getByTestId("l1-vote-blocked").textContent,
    readiness: readiness?.querySelector("p")?.textContent ?? null,
    tone: readiness?.getAttribute("data-tone"),
    links: screen
      .queryAllByRole("link")
      .map((a) => [a.textContent, a.getAttribute("href")]),
  };
}

afterEach(cleanup);

describe("a contract on both chains, voting with its own voting power, that names another wallet on Arbitrum One", () => {
  const own = { delegate: SAFE, voter: SAFE, connected: SAFE };
  const names: PairingNow = { arbitrumNames: WALLET, arbitrumSigns: false };
  const pairWithItself = `/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${SAFE}`;

  it("named it in time: that wallet votes on this proposal, and nothing links to a pair with itself", () => {
    const shown = show(needsClaim(WALLET, WALLET), own, names, true);
    expect(shown.text).toBe(
      "Another Ethereum address votes with this voting powerFor this proposal, 0x0000...5aFE votes from 0x0000...00A1. Connect that wallet to vote."
    );
    expect(shown.links).toEqual([]);
  });

  it("named it too late: says so, and that it applies to later proposals, with no link", () => {
    const shown = show(needsClaim(null, WALLET), own, names, true);
    expect(shown.text).toBe(
      "Paired too late for this proposalOn Arbitrum One, 0x0000...5aFE named 0x0000...00A1 as its Ethereum address too late for this proposal. A pairing takes about 7 days to count on Ethereum, so it applies to later proposals."
    );
    expect(shown.links).toEqual([]);
  });

  it.each(BEFORE_FIRST_VOTE)(
    "$code: is told to connect that wallet once voting opens",
    (blocker) => {
      const shown = show(blocker, own, names, true);
      expect(shown.readiness).toBe(
        "On Arbitrum One, this address names 0x0000...00A1 as its Ethereum address now. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14. Connect 0x0000...00A1 to vote once voting opens."
      );
      expect(shown.tone).toBe("ok");
      expect(shown.links).toEqual([]);
    }
  );

  it("still sends one that names nobody to the pair with itself", () => {
    const nobody = { arbitrumNames: null, arbitrumSigns: false };
    expect(show(needsClaim(null, null), own, nobody, true).links).toEqual([
      ["Finish pairing", pairWithItself],
    ]);
    cleanup();
    expect(show(BEFORE_FIRST_VOTE[0]!, own, nobody, true).links).toEqual([
      ["Pair on Arbitrum One", pairWithItself],
    ]);
  });

  it("still sends another wallet that picked it to the pair of the two", () => {
    const picked = { delegate: SAFE, voter: WALLET, connected: WALLET };
    const shown = show(needsClaim(OTHER, OTHER), picked, {
      arbitrumNames: OTHER,
      arbitrumSigns: false,
    });
    expect(shown.text).toMatch(/has to name this address/);
    expect(shown.links).toEqual([
      [
        "Finish pairing",
        `/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${WALLET}`,
      ],
    ]);
  });
});

describe("before the first vote, a contract delegate that doesn't name the voter", () => {
  const picked = { delegate: SAFE, voter: WALLET, connected: WALLET };
  const pair = `/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${WALLET}`;

  it.each(
    BEFORE_FIRST_VOTE.flatMap((blocker) => [
      { blocker, who: "nobody", names: null, now: "" },
      {
        blocker,
        who: "another wallet",
        names: OTHER,
        now: " (it names 0x0000...00b2 now)",
      },
    ])
  )(
    "$blocker.code, it names $who: says when a pairing counts, with no day count from the proposal's creation",
    ({ blocker, names, now }) => {
      const shown = show(blocker, picked, {
        arbitrumNames: names,
        arbitrumSigns: false,
      });
      expect(shown.readiness).toBe(
        `0x0000...5aFE is a contract, so it can't sign. On Arbitrum One it has to name this address as its Ethereum address${now}. That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14.`
      );
      expect(shown.tone).toBe("warn");
      // Once voting is open, a pairing made now would be late: no button.
      expect(shown.links).toEqual(
        blocker.code === "NOT_STARTED" ? [["Pair on Arbitrum One", pair]] : []
      );
    }
  );
});

describe("before the first vote, a delegate that names the voter on Arbitrum One", () => {
  const COUNTS =
    "That counts for this proposal only if Ethereum confirms it before the first vote, usually 7 days after the transaction and up to 14.";
  const cases: {
    who: string;
    ctx: Pick<CopyCtx, "delegate" | "voter" | "connected">;
    signs: boolean;
    text: string;
  }[] = [
    {
      who: "a personal wallet that names its voter",
      ctx: { delegate: OTHER, voter: WALLET, connected: WALLET },
      signs: true,
      text: "On Arbitrum One, 0x0000...00b2 names this address as its Ethereum address now. If Ethereum doesn't confirm that before the first vote, 0x0000...00b2 can sign a free message for this address instead.",
    },
    {
      who: "a personal wallet that names itself",
      ctx: { delegate: WALLET, voter: WALLET, connected: WALLET },
      signs: true,
      text: READY,
    },
    {
      who: "a contract that names its voter",
      ctx: { delegate: SAFE, voter: WALLET, connected: WALLET },
      signs: false,
      text: `On Arbitrum One, 0x0000...5aFE names this address as its Ethereum address now. ${COUNTS}`,
    },
    {
      who: "a contract on both chains that names itself",
      ctx: { delegate: SAFE, voter: SAFE, connected: SAFE },
      signs: false,
      text: `On Arbitrum One, 0x0000...5aFE names this address as its Ethereum address now. ${COUNTS}`,
    },
  ];

  it.each(
    BEFORE_FIRST_VOTE.flatMap((blocker) =>
      cases.map((c) => ({ blocker, ...c }))
    )
  )(
    "$blocker.code, $who: asks only a contract's pairing to be confirmed before the first vote",
    ({ blocker, ctx, signs, text }) => {
      const shown = show(
        blocker,
        ctx,
        { arbitrumNames: ctx.voter, arbitrumSigns: signs },
        !signs && isAddressEqual(ctx.delegate, ctx.voter)
      );
      expect(shown.readiness).toBe(text);
      expect(shown.tone).toBe("ok");
      expect(shown.links).toEqual([]);
    }
  );
});

describe("before the first vote, a wallet with its own key voting with its own voting power", () => {
  it.each(BEFORE_FIRST_VOTE)(
    "$code: is told what voting will ask of it on Ethereum, not that nothing is left to do",
    (blocker) => {
      const shown = show(
        blocker,
        { delegate: WALLET, voter: WALLET, connected: WALLET },
        { arbitrumNames: null, arbitrumSigns: true }
      );
      expect(shown.readiness).toBe(READY);
      expect(shown.tone).toBe("ok");
      expect(shown.links).toEqual([]);
    }
  );
});

describe("a voter whose delegate is a contract on Ethereum with no code on Arbitrum One", () => {
  const picked = {
    delegate: SAFE,
    voter: WALLET,
    connected: WALLET,
    delegateOnEthereumOnly: true,
  };
  const why =
    "0x0000...5aFE is a contract deployed only on Ethereum, so it can't sign or pair on Arbitrum One. To vote, choose another voting power source.";
  const chooseSource = [
    ["Choose a voting power source", "/delegates/l1-registration"],
  ];

  it("after the first vote: isn't sent to pair the two, but to choose another source", () => {
    // The blocker the panel builds for a delegate whose signature is needed and that has no key.
    const shown = show(needsClaim(null, null), picked);
    expect(shown.text).toBe(
      `0x0000...5aFE can't sign for this address${why}Choose a voting power source`
    );
    expect(shown.links).toEqual(chooseSource);
  });

  it.each(BEFORE_FIRST_VOTE)(
    "$code: isn't asked to pair on Arbitrum One, but to choose another source",
    (blocker) => {
      const shown = show(blocker, picked, {
        arbitrumNames: null,
        arbitrumSigns: false,
      });
      expect(shown.readiness).toBe(why);
      expect(shown.tone).toBe("warn");
      expect(shown.links).toEqual(chooseSource);
    }
  );
});

describe("a contract delegate that named the voter after the Arbitrum One block this proposal counts", () => {
  it("says the pairing came too late, not that it was made after the proposal's snapshot", () => {
    // The snapshot is an Ethereum block. The claim can be up to two weeks older and still late.
    const shown = show(needsClaim(null, WALLET), {
      delegate: SAFE,
      voter: WALLET,
      connected: WALLET,
    });
    expect(shown.text).toBe(
      "Paired too late for this proposalOn Arbitrum One, 0x0000...5aFE named this address as its Ethereum address too late for this proposal. A pairing takes about 7 days to count on Ethereum, so it applies to later proposals."
    );
    expect(shown.links).toEqual([]);
  });
});

describe("what this proposal counts", () => {
  it.each([
    {
      who: "the voter",
      ctx: { delegate: SAFE, voter: WALLET, connected: WALLET },
      body: "For this proposal, 0x0000...5aFE votes from 0x0000...00b2. Connect that wallet to vote.",
    },
    {
      who: "the delegate on a signing link",
      ctx: { delegate: SAFE, voter: WALLET, connected: SAFE },
      body: "For this proposal, your voting power already goes to 0x0000...00b2, so 0x0000...00A1 can't vote with it.",
    },
  ])(
    "tells $who that another Ethereum address votes with this voting power, not that it is paired with another",
    ({ ctx, body }) => {
      // Both chains can pair these two now: the address on record for this proposal is what counts.
      const shown = show({ code: "OTHER_L1_ADDRESS", registered: OTHER }, ctx);
      expect(shown.text).toBe(
        `Another Ethereum address votes with this voting power${body}`
      );
    }
  );

  it("names the Arbitrum One block without calling it the snapshot", () => {
    const shown = show(
      { code: "NO_VOTING_POWER", l2Block: BigInt(5000) },
      { delegate: SAFE, voter: WALLET, connected: WALLET }
    );
    expect(shown.text).toBe(
      "No voting power for this proposal0x0000...5aFE had no delegated ARB at Arbitrum One block 5,000, the block this proposal's snapshot uses."
    );
  });
});
