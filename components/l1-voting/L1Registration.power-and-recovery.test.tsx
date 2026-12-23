// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";

import {
  addr,
  afterTiles,
  ALICE,
  barParts,
  BOB,
  chain,
  clickAction,
  connect,
  expectClaim,
  expectSteps,
  findRegElement,
  findRegText,
  L1_MAPPING,
  L2_MAPPING,
  MILLION_ARB,
  mocks,
  openAdvanced,
  OTHER,
  queryRegElement,
  regElement,
  regText,
  renderPage,
  SAFE,
  SAFE_TX_HASH,
  savePair,
  SENT_HASH,
  shown,
  source,
  status,
  step1Control,
  stepState,
  suggestSources,
  todayText,
  type,
  VOTER,
  voters,
} from "./L1Registration.fixtures";

describe("pairing states", () => {
  it("lets a full address in an After this tile and in the bar's legend break inside its box", async () => {
    renderPage({ arbitrum: SAFE, ethereum: ALICE });
    await openAdvanced();
    await findRegElement("power-bar");
    // jsdom has no layout: this holds the rule, not the widths.
    const boxes = [
      regElement("after-ethereum").querySelector("p")!,
      ...regElement("after").querySelectorAll("li[data-part]"),
    ];
    expect(boxes.length).toBeGreaterThan(1);
    for (const box of boxes)
      expect(box.className).toContain("[overflow-wrap:anywhere]");
  });

  it.each([
    [
      "Not started",
      "removes the Ethereum address it names",
      ALICE,
      { l2: VOTER },
      zeroAddress,
      "1 left",
    ],
    [
      "Not started",
      "is a Safe and removes the Ethereum address it names",
      SAFE,
      { l2: VOTER },
      zeroAddress,
      "1 left",
    ],
    [
      "Not started",
      "goes back to its own voting power from a claim on Arbitrum One",
      ALICE,
      { l2: VOTER },
      ALICE,
      "1 left",
    ],
    [
      "Not started",
      "goes back to its own voting power from a claim on Ethereum",
      ALICE,
      { l1: SAFE },
      ALICE,
      "1 left",
    ],
    [
      "Not started",
      "goes back to its own voting power from claims on both chains",
      ALICE,
      { l2: VOTER, l1: SAFE },
      ALICE,
      "2 left",
    ],
    [
      "Half done",
      "has sent the first of its two steps back to its own voting power",
      ALICE,
      { l2: ALICE, l1: SAFE },
      ALICE,
      "1 left",
    ],
  ] as const)(
    'says "%s" with nothing sent from this page for a wallet that %s',
    async (badge, _, wallet, claims, ethereum, left) => {
      connect(wallet);
      if ("l2" in claims) chain.l2.set(wallet.toLowerCase(), claims.l2);
      if ("l1" in claims) chain.l1.set(wallet.toLowerCase(), claims.l1);
      renderPage({ arbitrum: wallet, ethereum });
      expect(await status()).toBe("half");
      expect(regText("status")).toBe(badge);
      expect(regText("todo")).toContain(left);
    }
  );

  it("calls what a source has beyond the wallet's own delegated ARB the rest of its voting power", async () => {
    // The wallet holds 80M ARB, all delegated to the Safe, whose voting power is 85M ARB.
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.votes.set(SAFE.toLowerCase(), BigInt(85) * MILLION_ARB);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    chain.delegatesTo.set(ALICE.toLowerCase(), SAFE);
    renderPage({ arbitrum: SAFE, ethereum: ALICE });
    await openAdvanced();
    await waitFor(() =>
      expect(barParts()).toEqual([
        ["yours", "The ARB you hold: 80M ARB"],
        ["theirs", `Rest of ${SAFE}'s voting power: 5M ARB`],
      ])
    );
    expect(regElement("power-bar").getAttribute("aria-label")).toBe(
      `The ARB you hold: 80M ARB; Rest of ${SAFE}'s voting power: 5M ARB`
    );
    expect(afterTiles()[1]).toBe("Ethereum · You vote with85M ARB");
  });

  it("doesn't say that nobody votes with a wallet's voting power while that wallet picks another voting wallet", async () => {
    renderPage();
    await openAdvanced();
    fireEvent.click(await findRegElement("l1-voter-change"));
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayOn Arbitrum One, this wallet names no other Ethereum wallet: it votes on Ethereum from itself."
      )
    );
    expect(queryRegElement("after")).toBeNull();
    expect(document.body.textContent).not.toContain("Nobody votes with it");
    // With a wallet picked, the page says again what follows.
    fireEvent.change(regElement("l1-voter-input"), {
      target: { value: OTHER },
    });
    fireEvent.click(regElement("l1-voter-continue"));
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · This wallet votes with5M ARB",
        `Ethereum · ${OTHER} votes with5M ARB`,
      ])
    );
  });

  it.each([
    [
      "no address",
      zeroAddress,
      "On Arbitrum One, this wallet names no other Ethereum wallet: it votes on Ethereum from itself.",
      true,
    ],
    [
      "another address",
      OTHER,
      `On Arbitrum One, this wallet names no other Ethereum wallet, but on Ethereum it names ${OTHER}, so its votes there don't use its own voting power.`,
      false,
    ],
  ] as const)(
    "waits for a wallet's own Ethereum claim, which names %s, before saying whether it votes on Ethereum from itself",
    async (_, names, line, current) => {
      const gate = Promise.withResolvers<typeof names>();
      chain.l1.set(ALICE.toLowerCase(), gate.promise);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await openAdvanced();
      // The pair is read. The wallet's own claim on Ethereum isn't.
      await findRegElement("status");
      const itself = () => voters().find((row) => row.ethereum === ALICE)!;
      expect(itself().text).toMatch(/^This wallet itself/);
      expect(queryRegElement("today")).toBeNull();
      expect(itself().text).not.toContain("Current");
      await act(async () => gate.resolve(names));
      await waitFor(() => expect(todayText()).toBe(`Today${line}`));
      expect(itself().text.includes("Current")).toBe(current);
    }
  );

  it("doesn't mark a contract as naming no Ethereum address before its Arbitrum One claim is read", async () => {
    connect(SAFE);
    const gate = Promise.withResolvers<typeof OTHER>();
    chain.l2.set(SAFE.toLowerCase(), gate.promise);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    await openAdvanced();
    const row = (ethereum: string) =>
      voters().find((voter) => voter.ethereum === ethereum);
    await waitFor(() => expect(row("")?.text).toMatch(/^None yet/));
    expect(row("")!.text).not.toContain("Current");
    await act(async () => gate.resolve(OTHER));
    await waitFor(() => expect(row(OTHER)?.text).toContain("Current"));
    expect(row("")).toBeUndefined();
  });

  it("says a full address with a typo doesn't match its checksum, where a partial one isn't full", async () => {
    renderPage();
    await openAdvanced();
    fireEvent.click(await findRegElement("delegate-change"));
    const input = regElement("delegate-input");
    const next = regElement("delegate-continue") as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "0x5afe" } });
    expect(screen.getByText("Enter a full address.")).toBeTruthy();
    // All 42 characters, one letter in the wrong case.
    fireEvent.change(input, { target: { value: SAFE.replace("5A", "5a") } });
    expect(next.disabled).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(
      screen.getByText(
        "This address doesn't match its checksum. Check it for a typo."
      )
    ).toBeTruthy();
    expect(screen.queryByText("Enter a full address.")).toBeNull();
  });

  it("takes the zero address for the Ethereum side only: no voting power comes from it", async () => {
    renderPage();
    await openAdvanced();
    fireEvent.click(await findRegElement("delegate-change"));
    const input = regElement("delegate-input");
    fireEvent.change(input, { target: { value: zeroAddress } });
    expect(
      (regElement("delegate-continue") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter a valid, nonzero address.")).toBeTruthy();
    // Enter in the box doesn't take it either: the box stays open, on the same pair.
    fireEvent.submit(input.closest("form")!);
    expect(regElement("delegate-input")).toBe(input);
    expect(queryRegElement("steps")).toBeNull();
    // On the Ethereum side the zero address is a choice: it removes the address named.
    fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(regElement("l1-voter-change"));
    fireEvent.change(regElement("l1-voter-input"), {
      target: { value: zeroAddress },
    });
    expect(
      (regElement("l1-voter-continue") as HTMLButtonElement).disabled
    ).toBe(false);
    expect(screen.queryByText("Enter a valid, nonzero address.")).toBeNull();
  });

  it("says from which proposals a pairing counts, also while Ethereum can't read the source's claim yet", async () => {
    // This wallet names the Safe on Ethereum, and the Safe's claim on Arbitrum One isn't confirmed.
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    mocks.registration.mockResolvedValue({
      delegate: SAFE,
      l2Claim: {
        l2Delegate: SAFE,
        l1Address: ALICE.toLowerCase(),
        timestamp: 1_700_000_000,
      },
      l2ClaimProvable: false,
      l1Claimers: [],
    });
    renderPage();
    expect(await status()).toBe("paired");
    expect(await findRegText("provable")).toMatch(/^Not yet\./);
    await waitFor(() =>
      expect(todayText()).toBe(
        `TodayOn Arbitrum One, ${SAFE} names this wallet, so it votes on Ethereum with ${SAFE}'s voting power (5M ARB) only on proposals whose first vote comes after Ethereum confirms ${SAFE}'s Arbitrum One claim.`
      )
    );
  });

  it.each(["pending", "another wallet"])(
    "withholds the removal forecast when the holder's Ethereum claim is unavailable (%s)",
    async (mode) => {
      const gate = Promise.withResolvers<typeof zeroAddress>();
      if (mode === "pending") chain.l1.set(ALICE.toLowerCase(), gate.promise);
      else connect(VOTER);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: zeroAddress });
      await openAdvanced();
      await findRegElement("status");
      expect(queryRegElement("after-ethereum")).toBeNull();
      if (mode === "pending") {
        await act(async () => gate.resolve(zeroAddress));
        await waitFor(() =>
          expect(regText("after-ethereum")).toContain("This wallet votes with")
        );
      }
    }
  );

  it("lets a wallet with voting power of its own pick another source, and shows what each uses", async () => {
    suggestSources(ALICE, SAFE);
    chain.votes.set(ALICE.toLowerCase(), BigInt(601) * MILLION_ARB);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    // Today it names nothing on Ethereum, so it votes with its own: that row is current.
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis wallet votes on Ethereum with its own voting power: 601M ARB."
      )
    );
    const own = await source(ALICE);
    // None of the 601M is ARB it holds: all of it was delegated to it.
    await waitFor(() =>
      expect(own.textContent).toBe(
        "Your own voting powerCurrentAll of it delegated to you by other holders601M ARB"
      )
    );
    const safe = await source(SAFE);
    await waitFor(() =>
      expect(safe.textContent).toMatch(
        /Names this wallet on Arbitrum One5M ARB$/
      )
    );

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    // Afterwards it votes with its own on Arbitrum One and the Safe's on Ethereum.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with601M ARB",
      "Ethereum · You vote with5M ARB",
    ]);
    expect(barParts().map(([part]) => part)).toEqual(["unused", "theirs"]);
    // The Safe already names it: only this wallet's step is left, to name the Safe on Ethereum.
    expect(stepState("arbitrum")).toBe("done");
    expect(regElement("step-ethereum").contains(regElement("l1-submit"))).toBe(
      true
    );
    expect(regText("tx-details")).toMatch(
      new RegExp(
        `claim\\(0x5afe.*\\) on the delegate mapping at ${L1_MAPPING} on Ethereum$`,
        "i"
      )
    );

    // Back to its own: nothing to do.
    fireEvent.click(own);
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(queryRegElement("l1-submit")).toBeNull();
    expect(regElement("nothing")).toBeTruthy();
  });

  it("keeps what the wallet votes with today on screen while a picked source is read", async () => {
    const today =
      "TodayThis wallet votes on Ethereum with its own voting power: 5M ARB.";
    const gate = Promise.withResolvers<typeof zeroAddress>();
    chain.l2.set(SAFE.toLowerCase(), gate.promise);
    renderPage();
    await openAdvanced();
    await waitFor(() => expect(todayText()).toBe(today));
    await type("l1-reg-delegate", SAFE);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(queryRegElement("status")).toBeNull();
    expect(todayText()).toBe(today);
    expect((await source(ALICE)).textContent).toContain("Current");
    await act(async () => gate.resolve(zeroAddress));
    expect(await status()).toBe("half");
    expect(todayText()).toBe(today);
  });

  it("doesn't say it's checking today's source when the pair with that source can't be read", async () => {
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    mocks.failClaimed = (who) => who === SAFE;
    renderPage();
    await findRegElement("pairing-error");
    expect(queryRegElement("today")).toBeNull();
  });

  it("pairs with the typed Safe without moving any of the wallet’s own ARB", async () => {
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * MILLION_ARB);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    await waitFor(async () =>
      expect((await source(ALICE)).textContent).toMatch(
        /80M ARB you hold \+ 20M ARB delegated to you by others100M ARB$/
      )
    );
    await type("l1-reg-delegate", SAFE);
    const submit = await findRegElement("l1-submit");
    // The only steps are the two claims: none moves the wallet's ARB.
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-testid^="l1-reg-step-"]'
        ),
      ].map((row) => row.dataset.testid)
    ).toEqual(["l1-reg-step-arbitrum", "l1-reg-step-ethereum"]);
    expect(regText("tx-details")).not.toMatch(/delegate\(/);
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · You vote with100M ARB",
        "Ethereum · You vote with5M ARB",
      ])
    );
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L1_MAPPING, SAFE, 1);
  });

  it("keeps today's pairing as the current option when the wallet already votes with another address", async () => {
    savePair(SAFE, ALICE);
    chain.votes.set(ALICE.toLowerCase(), BigInt(601) * MILLION_ARB);
    chain.votes.set(OTHER.toLowerCase(), BigInt(7) * MILLION_ARB);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // On Ethereum ALICE names OTHER, which names her back: she votes with OTHER's 7M today.
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), ALICE);
    renderPage();
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayOn Arbitrum One, 0x\S+ names this wallet, so it votes on Ethereum with 0x\S+'s voting power \(7M ARB\) on proposals whose first vote comes after Ethereum confirms 0x\S+'s Arbitrum One claim\.$/
      )
    );
    const today = await source(OTHER);
    expect(today.textContent).toMatch(/Current7M ARB$/);
    expect(today.getAttribute("aria-checked")).toBe("false");
    expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
    expect(await findRegText("replaces")).toMatch(
      /^After this step, this wallet votes with 0x5afe\S+'s voting power \(5M ARB now\) only on proposals .* It then can't vote with 0x\S+'s \(7M ARB now\), on open proposals either\./i
    );
  });

  it("keeps today's voting power unknown after a failed read and lets the wallet retry", async () => {
    savePair(SAFE, ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // ALICE names OTHER on Ethereum; OTHER names BOB, so her votes don't count.
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), BOB);
    mocks.failClaimed = (who) => who.toLowerCase() === OTHER.toLowerCase();
    renderPage();
    const error = await findRegElement("today-error");
    expect(error.textContent).toMatch(
      /^Couldn't read whether 0x.* names this wallet back on Arbitrum One: RPC rate limited/
    );
    expect(todayText()).toMatch(/^TodayThis wallet names 0x.* on Ethereum\.$/);
    expect((await source(OTHER)).textContent).not.toMatch(/Current/);
    mocks.failClaimed = null;
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(todayText()).toMatch(/names another wallet on Arbitrum One/)
    );
    expect(queryRegElement("today-error")).toBeNull();
  });

  it("picking its own voting power is the reset: it drops the saved pair", async () => {
    savePair(SAFE, ALICE);
    chain.votes.set(ALICE.toLowerCase(), BigInt(10) ** BigInt(24));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    fireEvent.click(await source(ALICE));
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("shows existing delegation only once and offers no token write", async () => {
    suggestSources(ALICE, SAFE);
    // It holds 80M and delegates all of it to the Safe; nobody delegates to it.
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.votes.set(SAFE.toLowerCase(), BigInt(85) * MILLION_ARB);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    chain.delegatesTo.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    expect(await findRegText("existing-delegation")).toMatch(
      /80M ARB you already delegate to 0x5afe/i
    );
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · You vote with0 ARB",
        "Ethereum · You vote with85M ARB",
      ])
    );
    expect(barParts().map(([part]) => part)).toEqual(["yours", "theirs"]);
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-testid^="l1-reg-step-"]'
        ),
      ].map((row) => row.dataset.testid)
    ).toEqual(["l1-reg-step-arbitrum", "l1-reg-step-ethereum"]);
    expect(regText("tx-details")).not.toMatch(/delegate\(/);
  });

  it("doesn't call ARB that isn't delegated part of a removed source's voting power", async () => {
    savePair(zeroAddress, ALICE);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    renderPage();
    const own = await source(ALICE);
    // The wallet's balance and its delegate, the zero address, are read.
    await waitFor(() =>
      expect(own.textContent).toContain("delegated to you by other holders")
    );
    expect(queryRegElement("existing-delegation")).toBeNull();
  });

  it("says so when a connected Safe's claim can't be read, instead of saying it names nobody", async () => {
    connect(SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = (who) => who.toLowerCase() === SAFE.toLowerCase();
    renderPage({ arbitrum: SAFE });
    expect(await findRegText("arbitrum-claim-error")).toMatch(
      /^Couldn't read what Connected wallet names on Arbitrum One: RPC rate limited/i
    );
    expect(queryRegElement("today")).toBeNull();
    expect(voters().some((v) => /Current/.test(v.text ?? ""))).toBe(false);

    mocks.failClaimed = null;
    fireEvent.click(
      within(regElement("arbitrum-claim-error")).getByText("Try again")
    );
    await waitFor(() =>
      expect(todayText()).toMatch(
        /names 0x0000.*00e1 as its Ethereum wallet\./i
      )
    );
    expect(queryRegElement("arbitrum-claim-error")).toBeNull();
  });

  for (const link of [
    {},
    { arbitrum: SAFE },
    { arbitrum: SAFE, ethereum: SAFE },
  ] as Record<string, string>[])
    it(`connected as a Safe with no code on Ethereum, opens ?${new URLSearchParams(link)} with the Ethereum side to choose`, async () => {
      connect(SAFE);
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      renderPage(link);
      await findRegElement("safe-setup");
      await openAdvanced();
      // A Safe has no key on Ethereum, and with no code there it can't pair with its own address.
      await waitFor(() =>
        expect(voters().map((v) => v.ethereum)).toEqual([""])
      );
      expect(voters()[0]).toMatchObject({ checked: true });
      expect(voters()[0]!.text).toMatch(/^None yetCurrent/);
      expect(queryRegElement("copy-link")).toBeNull();
      expect(shown("l1-reg-delegate")).toBe(SAFE);
      expect(queryRegElement("delegate-change")).toBeNull();
      expect(regElement("l1-voter-change")).toBeTruthy();
      expect(todayText()).toMatch(
        /names no Ethereum wallet, so its voting power isn't used on Ethereum\./
      );
      expect(queryRegElement("status")).toBeNull();
      expect(regText("nothing")).toBe(
        "Nothing to do yet. Pick a voting wallet above."
      );
    });

  it("connected as a Safe on both chains, keeps a link's pair with its own address and gives it both steps", async () => {
    connect(SAFE);
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    await openAdvanced();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(voters()).toContainEqual(
      expect.objectContaining({ ethereum: SAFE, checked: true })
    );
    expectSteps("now", "later");
    expect(queryRegElement("nothing")).toBeNull();
  });

  it("connected as a Safe that names an Ethereum address, shows that pair", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    await findRegElement("l1-voter");
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(queryRegElement("l1-voter-input")).toBeNull();
    // Each address links to the explorer of the chain it's on.
    expect(
      [...regElement("step-ethereum").querySelectorAll("a")].map((link) =>
        link.getAttribute("href")
      )
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${SAFE}`,
      // The vote panel can ask the Ethereum wallet for it once that source is chosen there.
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${SAFE}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    expect(
      [...regElement("step-arbitrum").querySelectorAll("a")].map((link) =>
        link.getAttribute("href")
      )
    ).toEqual([
      `https://arbiscan.io/address/${SAFE}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    // Step 2 says which address does it, not "your Ethereum address".
    const step2 = regText("step-ethereum");
    expect(step2).toMatch(
      new RegExp(
        `On Ethereum, ${VOTER} names Connected wallet as its Arbitrum One address`,
        "i"
      )
    );
    // The pill still links to the connected wallet's explorer page.
    const pill = regElement("step-ethereum").querySelector(
      "[data-connected-wallet]"
    );
    expect(pill?.textContent).toBe("Connected wallet");
    expect(pill?.getAttribute("href")).toBe(
      `https://arbiscan.io/address/${SAFE}`
    );
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(regText("delegate")).toBe("Connected wallet");
    expect(step2).toMatch(
      new RegExp(`Only ${VOTER} can send this, on Ethereum\\.`, "i")
    );
    // This wallet is the Safe: its side is fixed, and the Ethereum side can change.
    expect(queryRegElement("delegate-change")).toBeNull();
    expect(regElement("l1-voter-change")).toBeTruthy();
  });

  it("step 1 says which Arbitrum One address names which Ethereum address", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(await findRegText("step-arbitrum")).toMatch(
      new RegExp(
        `On Arbitrum One, ${ALICE} names Connected wallet as its Ethereum address`,
        "i"
      )
    );
    expect(regText("switch-arbitrum")).toMatch(
      /^Only .* can send this, on Arbitrum One\. If it's your wallet, switch to it\./
    );
  });

  it("a same-address wallet changes nothing until it lets another wallet vote with its voting power", async () => {
    connect(VOTER);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    expect(queryRegElement("steps")).toBeNull();

    fireEvent.click(regElement("l1-voter-change"));
    // This wallet stays the Arbitrum One side; only the Ethereum side is asked for.
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    const input = regElement("l1-voter-input");
    const next = regElement("l1-voter-continue") as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "0x1234" } });
    expect(next.disabled).toBe(true);
    expect(screen.getByText("Enter a full address.")).toBeTruthy();
    // Typing reads nothing: the pair waits for Continue.
    fireEvent.change(input, { target: { value: OTHER } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queryRegElement("steps")).toBeNull();
    expect(queryRegElement("status")).toBeNull();
    fireEvent.click(next);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expectSteps("now", "later");
    // The chosen side can change again (Cancel keeps it); this wallet's side can't.
    fireEvent.click(regElement("l1-voter-change"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(queryRegElement("delegate-change")).toBeNull();
    // "This wallet itself" goes back to voting with its own.
    const itself = screen
      .getAllByTestId("l1-reg-voter")
      .find((row) => row.getAttribute("data-ethereum") === VOTER)!;
    expect(itself.textContent).toMatch(/^This wallet itself/);
    fireEvent.click(itself);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it.each([
    [
      2,
      (due: string) =>
        `Not yet. Ethereum can read this step about 7 days after it's made, around ${due} (up to 14 days if confirmation is delayed).`,
    ],
    // A date that has passed is no longer given as what to expect.
    [10, () => "Not yet. Confirmation is taking longer than the usual 7 days."],
  ])(
    "says when a done step 1 isn't confirmed on Ethereum yet, and how long that takes, %i days after it was made",
    async (daysAgo, text) => {
      const made = Math.floor(Date.now() / 1000) - daysAgo * 86_400;
      connect(VOTER);
      chain.l2.set(VOTER.toLowerCase(), OTHER);
      mocks.registration.mockResolvedValue({
        delegate: VOTER,
        l2Claim: {
          l2Delegate: VOTER,
          l1Address: OTHER.toLowerCase(),
          timestamp: made,
        },
        l2ClaimProvable: false,
        l1Claimers: [],
      });
      renderPage();
      const due = new Date((made + 7 * 86_400) * 1000).toLocaleDateString(
        undefined,
        { month: "short", day: "numeric", year: "numeric" }
      );
      await waitFor(() => expect(regText("provable")).toBe(text(due)));
    }
  );

  it.each([
    ["an older claim", SAFE, false, true],
    ["a revoked record", OTHER, true, true],
    ["an invalid confirmation flag", OTHER, false, "false"],
  ] as const)(
    "doesn't confirm step 1 from %s",
    async (_, voter, revoked, provableFlag) => {
      connect(VOTER);
      chain.l2.set(VOTER.toLowerCase(), OTHER);
      mocks.registration.mockResolvedValue({
        delegate: VOTER,
        l2Claim: {
          l2Delegate: VOTER,
          l1Address: voter.toLowerCase(),
          revoked,
          timestamp: 1_700_000_000,
        },
        l2ClaimProvable: provableFlag,
        l1Claimers: [],
      });
      renderPage();
      const provable = await findRegElement("provable");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(mocks.registration).toHaveBeenCalled();
      expect(provable.textContent).toBe(
        "Not known yet. It usually takes 7 days after the transaction, up to 14."
      );
    }
  );

  it.each([
    ["wrong voter", SAFE, SAFE, OTHER],
    ["wrong lookup", OTHER, SAFE, VOTER],
    ["wrong record", SAFE, OTHER, VOTER],
  ] as const)(
    "ignores a mismatched indexer claim (%s)",
    async (_, delegate, l2Delegate, voter) => {
      connect(VOTER);
      chain.l1.set(VOTER.toLowerCase(), SAFE);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      // Neither transaction describes the two sides of the live pairing.
      mocks.registration.mockResolvedValue({
        delegate,
        l2Claim: {
          l2Delegate,
          l1Address: voter.toLowerCase(),
          timestamp: 1_700_000_000,
          txHash: `0x${"a2".repeat(32)}`,
        },
        l2ClaimProvable: true,
        l1Claimers: [
          {
            l2Delegate,
            l1Address: voter.toLowerCase(),
            txHash: `0x${"a1".repeat(32)}`,
          },
        ],
      });
      renderPage();
      expect(await status()).toBe("paired");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(mocks.registration).toHaveBeenCalled();
      expect(screen.queryByText(/View transaction/)).toBeNull();
      expect(regText("provable")).toBe(
        "Not known yet. It usually takes 7 days after the transaction, up to 14."
      );
      // With nothing to link, step 1's line under the title is hidden, not an empty gap.
      expect(regElement("l2-claim").hidden).toBe(true);
      expect(regElement("l2-claim").getAttribute("data-names")).toBe(VOTER);
    }
  );

  it.each([
    ["holds an empty entry", [null]],
    ["is not a list", {}],
    ["holds an address wrapped in a list", [{ l1Address: [OTHER] }]],
  ])(
    "keeps the steps up when the indexer's list of Ethereum claims %s",
    async (_, l1Claimers) => {
      mocks.registration.mockResolvedValue({
        delegate: ALICE,
        l2Claim: null,
        l2ClaimProvable: null,
        l1Claimers,
      });
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      await step1Control("l1-reg-l2-submit");
      await waitFor(() => expect(mocks.registration).toHaveBeenCalled());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(regElement("l2-submit")).toBeTruthy();
      expect(stepState("ethereum")).toBe("later");
    }
  );

  it("keeps the steps up when the indexer's Arbitrum One claim has its address wrapped in a list", async () => {
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    mocks.registration.mockResolvedValue({
      delegate: ALICE,
      l2Claim: { l2Delegate: ALICE, l1Address: [OTHER] },
      l2ClaimProvable: null,
      l1Claimers: [],
    });
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    await waitFor(() => expect(mocks.registration).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(stepState("arbitrum")).toBe("done");
    expect(stepState("ethereum")).toBe("now");
  });

  it("lets a wallet named by several Arbitrum One addresses pick one", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    chain.l2.set(OTHER.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE, OTHER);
    renderPage();
    await source(OTHER);
    expect(
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"))
    ).toEqual([VOTER, SAFE, OTHER]);
    fireEvent.click(await source(OTHER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(OTHER));
  });

  it("still reads a visible suggestion's power if the batch fails", async () => {
    mocks.failMulticall = true;
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE, l1Address: ALICE },
    ]);
    renderPage();
    const row = await source(SAFE);
    await waitFor(() => expect(row.textContent).toMatch(/5M ARB$/));
  });

  it("lists three addresses that named this wallet at a time, most voting power first", async () => {
    const namers = Array.from({ length: 30 }, (_, i) => addr(0x10000 + i));
    mocks.registrations.mockResolvedValue(
      namers.map((n) => ({ l2Delegate: n, l1Address: ALICE }))
    );
    chain.votes.set(namers[29]!.toLowerCase(), BigInt(9) * MILLION_ARB);
    chain.votes.set(namers[5]!.toLowerCase(), BigInt(7) * MILLION_ARB);
    // One of them can't be read: it goes last, and only its row goes without an amount.
    mocks.failVotes = (who) => who.toLowerCase() === namers[0]!.toLowerCase();
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    const rows = () =>
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"));
    await waitFor(() =>
      expect(rows()).toEqual([ALICE, namers[29], namers[5], namers[1]])
    );
    await waitFor(async () =>
      expect((await source(namers[29]!)).textContent).toMatch(/9M ARB$/)
    );
    expect(regText("named-by-note")).toBe(
      '"Names this wallet on Arbitrum One" proves nothing: any Arbitrum One address can name any Ethereum address. Pick one only if you know who runs it.'
    );
    const more = regElement("named-by-more");
    expect(more.textContent).toBe("Show more (27 not shown)");
    fireEvent.click(more);
    await waitFor(() => expect(rows()).toHaveLength(7));
    while (queryRegElement("named-by-more"))
      fireEvent.click(regElement("named-by-more"));
    await waitFor(() => expect(rows()).toHaveLength(31));
    expect(rows()[30]).toBe(namers[0]);
    await waitFor(async () =>
      expect((await source(namers[1]!)).textContent).toMatch(/5M ARB$/)
    );
    expect((await source(namers[0]!)).textContent).not.toMatch(/ARB/);
  });

  it("keeps a signer's wallet as itself when its Safe is on the Arbitrum One side", async () => {
    connect(ALICE);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(await findRegElement("safe-handoff")).toBeTruthy();
    expect(shown("l1-reg-l1-voter")).toBe(ALICE);
    expect(regElement("delegate-change")).toBeTruthy();
    expect(screen.queryByText(/signers?$/)).toBeNull();
  });

  it("doesn't tell a personal wallet that is picking a voting wallet that its voting power is unused", async () => {
    connect(VOTER);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    // Until it picks one, it still votes on Ethereum from itself.
    fireEvent.click(regElement("l1-voter-change"));
    await waitFor(() =>
      expect(regText("nothing")).toBe(
        "Nothing to do yet. Pick a voting wallet above."
      )
    );
  });
});

describe("Safe steps", () => {
  it("tells a signer only the Safe sends its step 1, from Safe{Wallet}, and sends nothing itself", async () => {
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    const handoff = await findRegElement("safe-handoff");
    expect(handoff.textContent).toMatch(
      /^Only .* can send this, from Safe\{Wallet\} ?\. If it's your Safe, open WalletConnect in Safe\{Wallet\} and connect it to this page\./
    );
    expect(
      within(handoff).getByTestId("l1-reg-safe-open").getAttribute("href")
    ).toBe(`https://app.safe.global/home?safe=arb1:${SAFE}`);
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("sends a connected Safe's step 1 to its queue and waits for the chain, not a receipt", async () => {
    connect(SAFE);
    // Safe{Wallet} queues it for the signers: nothing runs on chain yet.
    mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    const submit = await step1Control("l1-reg-l2-submit");
    await clickAction(submit);
    expectClaim(L2_MAPPING, VOTER, 42161);
    expect((await screen.findByTestId("tx-queued")).textContent).toContain(
      "In the Safe's queue."
    );
    expect(submit.textContent).toBe("Send to the queue again");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/View transaction/)).toBeNull();
  });

  it("queues step 2 for a contract wallet on Ethereum", async () => {
    connect(SAFE);
    // Step 1 is done: OTHER names the Safe on Arbitrum One.
    chain.l2.set(OTHER.toLowerCase(), SAFE);
    mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    const submit = await findRegElement("l1-submit");
    await clickAction(submit);
    expectClaim(L1_MAPPING, OTHER, 1);
    const queued = await screen.findByTestId("tx-queued");
    expect(
      within(queued)
        .getByText(/Open the queue/)
        .getAttribute("href")
    ).toBe(`https://app.safe.global/transactions/queue?safe=eth:${SAFE}`);
    expect(chain.l1.get(SAFE.toLowerCase())).toBeUndefined();
  });
});

describe("registration recovery and wallet handoff", () => {
  it("keeps a link's pair on the page while a second wallet is asked to connect and declines", async () => {
    connect(OTHER);
    const client = renderPage({ arbitrum: SAFE, ethereum: VOTER });
    const notice = await findRegElement("from-link");
    // The page has taken the link's query out of the URL by now.
    mocks.params = new URLSearchParams();
    // The page is imported here, after the fixtures have set up its mocks.
    const { L1Registration } = await import("./L1Registration");
    const container = notice.closest<HTMLElement>("body > div")!;
    // Renders the mounted page again, as when wagmi reports the account anew.
    const report = (isConnected: boolean) => {
      mocks.account.isConnected = isConnected;
      render(
        <QueryClientProvider client={client}>
          <L1Registration />
        </QueryClientProvider>,
        { container }
      );
    };
    try {
      // While the second wallet is asked, wagmi keeps the first wallet's address and reports
      // isConnected false.
      report(false);
      expect(regElement("from-link")).toBe(notice);
      report(true);
      expect(regElement("from-link")).toBe(notice);
      expect(shown("l1-reg-delegate")).toBe(SAFE);
      expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    } finally {
      mocks.account.isConnected = true;
    }
  });

  it("waits for both code checks before accepting a self-pairing link", async () => {
    mocks.ethereumDown = true;
    connect(SAFE);
    mocks.walletChainId = 42161;
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    expect(await findRegText("claims-error")).toContain("code RPC failed");
    expect(queryRegElement("l2-submit")).toBeNull();
    mocks.ethereumDown = false;
    await clickAction(screen.getByText("Try again"));
    await waitFor(() =>
      expect(document.body.textContent).toContain("only exists on Arbitrum One")
    );
    expect(queryRegElement("l2-submit")).toBeNull();
  });

  it("stops if the account changes while connecting to the right chain", async () => {
    mocks.ensure.mockImplementationOnce(async () => {
      connect(BOB);
      cleanup();
    });
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    expect(mocks.ensure).toHaveBeenCalled();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("doesn't pair a Safe with its own address when a later read of its code fails", async () => {
    connect(SAFE);
    const client = renderPage();
    await findRegElement("safe-setup");
    const failCode = vi.spyOn(chain.code, "get").mockImplementation(() => {
      throw new Error("RPC rate limited");
    });
    try {
      await act(() =>
        client.refetchQueries({ queryKey: ["l1-voting", "l2-code"] })
      );
      expect(queryRegElement("steps")).toBeNull();
      expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
      expect(regText("own-read-error")).toMatch(/rate limited/);
    } finally {
      failCode.mockRestore();
    }
  });

  it("preserves the linked authorization method when a pairing read fails", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mocks.failClaimed = (who) => who.toLowerCase() === VOTER.toLowerCase();
    renderPage({ arbitrum: ALICE, ethereum: VOTER, method: "signature" });
    await findRegElement("pairing-error");
    await clickAction(await findRegElement("copy-link"));
    expect(new URL(writeText.mock.calls[0][0]).searchParams.get("method")).toBe(
      "signature"
    );
  });

  it("does not replace a mined claim while the mapping read lags", async () => {
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    const submit = await step1Control("l1-reg-l2-submit");
    await clickAction(submit);
    await waitFor(() => expect(submit.textContent).toContain("Confirmed"));
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
  });

  it("still holds a mined claim after a reload while the mapping read lags, until a read shows it", async () => {
    // The claim is mined, but the read still answers the claim from before.
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(regText("l2-submit")).toContain("Confirmed"));

    cleanup();
    mocks.params = new URLSearchParams();
    const client = renderPage();
    const submit = (await step1Control(
      "l1-reg-l2-submit"
    )) as HTMLButtonElement;
    expect(submit.textContent).toBe(
      "Confirmed. Waiting for the updated pairing…"
    );
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);

    chain.l2.set(ALICE.toLowerCase(), VOTER);
    await act(() =>
      client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
    );
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    const link = within(regElement("step-arbitrum")).getByText(
      /View transaction/
    );
    expect(link.closest("a")!.getAttribute("href")).toContain(SENT_HASH);
  });

  it("stops holding a mined claim that no read has shown after a few minutes, also across a reload", async () => {
    // The claim was mined, then changed back elsewhere before any read here showed it, so every
    // read answers the claim from before.
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(regText("l2-submit")).toContain("Confirmed"));

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 4 * 60 * 1000);
    try {
      cleanup();
      mocks.params = new URLSearchParams();
      renderPage();
      const submit = (await step1Control(
        "l1-reg-l2-submit"
      )) as HTMLButtonElement;
      expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`);
      expect(submit.disabled).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("stops holding a mined claim that no read has shown after a few minutes on the open page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await clickAction(await step1Control("l1-reg-l2-submit"));
      await waitFor(() => expect(regText("l2-submit")).toContain("Confirmed"));

      await act(() => vi.advanceTimersByTimeAsync(2 * 60 * 1000));
      expect(regText("l2-submit")).toContain("Confirmed");
      await act(() => vi.advanceTimersByTimeAsync(61 * 1000));
      const submit = (await step1Control(
        "l1-reg-l2-submit"
      )) as HTMLButtonElement;
      expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`);
      expect(submit.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("frees a held claim once a read shows neither it nor the claim it replaced", async () => {
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(regText("l2-submit")).toContain("Confirmed"));

    // After a reload, the read shows a later claim made elsewhere.
    cleanup();
    mocks.params = new URLSearchParams();
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    const submit = (await step1Control(
      "l1-reg-l2-submit"
    )) as HTMLButtonElement;
    expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`);
    expect(submit.disabled).toBe(false);
  });

  it("frees a step sent earlier on the page when the user comes back to that pair", async () => {
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    await type("l1-reg-l1-voter", OTHER);
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(chain.l2.get(ALICE.toLowerCase())).toBe(OTHER);

    await type("l1-reg-l1-voter", VOTER);
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    const submit = (await step1Control(
      "l1-reg-l2-submit"
    )) as HTMLButtonElement;
    expect(regText("l2-claim")).toBe(`Today it names ${OTHER}.`);
    expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`);
    expect(submit.disabled).toBe(false);
  });

  it("frees step 2 sent earlier on the page when the voter comes back to that source", async () => {
    connect(VOTER);
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l2.set(OTHER.toLowerCase(), VOTER);
    suggestSources(VOTER, ALICE, OTHER);
    renderPage();
    fireEvent.click(await source(ALICE));
    await clickAction(await findRegElement("l1-submit"));
    await waitFor(() => expect(stepState("ethereum")).toBe("done"));
    fireEvent.click(await source(OTHER));
    await clickAction(await findRegElement("l1-submit"));
    await waitFor(() => expect(stepState("ethereum")).toBe("done"));
    expect(chain.l1.get(VOTER.toLowerCase())).toBe(OTHER);

    fireEvent.click(await source(ALICE));
    const submit = (await findRegElement("l1-submit")) as HTMLButtonElement;
    expect(submit.textContent).toBe(`Name ${ALICE} as the voting power source`);
    expect(submit.disabled).toBe(false);
  });

  it("keeps the last good pair and consent visible but prevents sending on a poll error", async () => {
    const client = renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await step1Control("l1-reg-l2-submit");
    mocks.failClaimed = (who) => who.toLowerCase() === VOTER.toLowerCase();
    await act(() =>
      client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
    );
    await findRegElement("pairing-error");
    expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
      true
    );
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(true);
  });
});

it("keeps the unconfirmed Ethereum claim visible in signature mode", async () => {
  renderPage({ arbitrum: OTHER, ethereum: ALICE, method: "signature" });
  await findRegElement("signing-instructions");
  expect(regText("todo")).toContain("1 left");
  expect(regText("status")).toBe("Not started");
  expect(regElement("l1-submit")).toBeTruthy();
});

it("uses neutral queue wording for a contract that has no Safe owners", async () => {
  connect(SAFE);
  chain.owners.set(SAFE.toLowerCase(), []);
  mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
  renderPage({ arbitrum: SAFE, ethereum: VOTER });
  await clickAction(await step1Control("l1-reg-l2-submit"));
  const queue = await screen.findByTestId("tx-queued");
  expect(queue.textContent).toContain("contract wallet");
  expect(queue.textContent).toContain(SAFE_TX_HASH);
  expect(queue.querySelector("a")).toBeNull();
});

it("withholds the wallet’s own power summary when only its other claim failed", async () => {
  mocks.failClaimed = (who) => who.toLowerCase() === ALICE.toLowerCase();
  renderPage({ arbitrum: OTHER, ethereum: VOTER });
  const error = await findRegElement("own-read-error");
  expect(queryRegElement("today")).toBeNull();
  mocks.failClaimed = null;
  await clickAction(within(error).getByText("Try again"));
  await waitFor(() => expect(queryRegElement("own-read-error")).toBeNull());
});

it("keeps an unread own claim out of the summary when a pairing poll fails too", async () => {
  chain.l2.set(ALICE.toLowerCase(), OTHER);
  const failing = new Set([ALICE.toLowerCase()]);
  const read = chain.l2.get.bind(chain.l2);
  const failArbitrum = vi
    .spyOn(chain.l2, "get")
    .mockImplementation((key: string) => {
      if (failing.has(key)) throw new Error("RPC rate limited");
      return read(key);
    });
  try {
    const client = renderPage({ arbitrum: SAFE, ethereum: ALICE });
    await findRegElement("own-read-error");
    failing.add(SAFE.toLowerCase());
    await act(() =>
      client.refetchQueries({ queryKey: ["l1-voting", "claim"] })
    );
    expect(regText("own-read-error")).toMatch(/rate limited/);
    expect(queryRegElement("pairing-error")).toBeNull();
    expect(queryRegElement("today")).toBeNull();
    expect(queryRegElement("power-bar")).toBeNull();
    expect(screen.getAllByText("Try again")).toHaveLength(1);
  } finally {
    failArbitrum.mockRestore();
  }
});

it("says why the wallet's own claim couldn't be read, and reads every failed read again with one Try again", async () => {
  savePair(ALICE, OTHER);
  chain.l2.set(ALICE.toLowerCase(), OTHER);
  const failEthereum = vi.spyOn(chain.l1, "get").mockImplementation(() => {
    throw new Error("RPC rate limited");
  });
  try {
    renderPage();
    expect(await findRegText("own-read-error")).toMatch(/rate limited/);
    expect(queryRegElement("pairing-error")).toBeNull();
    expect(screen.getAllByText("Try again")).toHaveLength(1);

    failEthereum.mockRestore();
    await clickAction(screen.getByText("Try again"));
    await waitFor(() => expect(queryRegElement("own-read-error")).toBeNull());
    expect(queryRegElement("pairing-error")).toBeNull();
  } finally {
    failEthereum.mockRestore();
  }
});
