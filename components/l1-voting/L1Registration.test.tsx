// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { encodeFunctionData, encodeFunctionResult, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";

import { SAFE_ABI } from "@/lib/l1-voting/safe";

import {
  addr,
  afterTiles,
  ALICE,
  BOB,
  chain,
  clickAction,
  connect,
  expectClaim,
  expectPair,
  expectSteps,
  findRegElement,
  findRegText,
  L1_MAPPING,
  MILLION_ARB,
  mocks,
  openAdvanced,
  OTHER,
  queryRegElement,
  regElement,
  regText,
  renderPage,
  SAFE,
  SENT_HASH,
  shown,
  source,
  status,
  suggestSources,
  todayText,
  type,
  VOTER,
} from "./L1Registration.fixtures";

describe("pairing states", () => {
  it.each([
    [
      "Arbitrum One",
      "Ethereum wallet",
      SAFE,
      "Choose the Ethereum Safe that casts this Safe's votes. For any other Ethereum wallet, open Advanced.",
    ],
    [
      "Ethereum",
      "Arbitrum One address",
      OTHER,
      "Choose the Arbitrum One Safe whose voting power this Ethereum Safe will use. Its signers must approve the pairing on Arbitrum One. For any other Arbitrum One address, open Advanced.",
    ],
  ])(
    "tells a Safe on %s that Advanced takes any other %s",
    async (_, __, safe, text) => {
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
      chain.owners.set(OTHER.toLowerCase(), [BOB]);
      connect(safe);
      renderPage();
      const form = await findRegElement("safe-setup");
      expect(within(form).getByText(text)).toBeTruthy();
    }
  );

  it.each([
    ["a partial address", "0x1234", "Enter a full address."],
    [
      "a full address with one letter in the wrong case",
      SAFE.replace("5A", "5a"),
      "This address doesn't match its checksum. Check it for a typo.",
    ],
    ["the zero address", zeroAddress, "Enter a valid, nonzero address."],
  ])("tells a Safe's form what is wrong with %s", async (_, typed, problem) => {
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    connect(SAFE);
    renderPage();
    const form = await findRegElement("safe-setup");
    fireEvent.change(
      within(form).getByRole("textbox", { name: "Ethereum Safe address" }),
      { target: { value: typed } }
    );
    expect(within(form).getByText(problem)).toBeTruthy();
    expect(
      within(form)
        .getByRole("button", { name: "Review pairing" })
        .hasAttribute("disabled")
    ).toBe(true);
  });

  it.each(["Ethereum", "Arbitrum One"])(
    "keeps a contract only on %s in its deployed role",
    async (network) => {
      const eth = network === "Ethereum";
      const wallet = eth ? OTHER : SAFE;
      connect(wallet);
      mocks.walletChainId = eth ? 1 : 42161;
      chain.ethereumCode.set(wallet.toLowerCase(), eth ? "0x6080" : "0x");
      if (!eth) chain.l2.set(OTHER.toLowerCase(), SAFE);
      renderPage({ arbitrum: OTHER, ethereum: SAFE });
      await openAdvanced();
      await waitFor(() =>
        expect(regText("status")).toBe("Contract unavailable")
      );
      expect(regText("after")).toContain("Contract not deployed");
      expect(todayText()).toContain(`only deployed on ${network}`);
      expect(queryRegElement("copy-link")).toBeNull();
      expect(queryRegElement("steps")).toBeNull();
      fireEvent.click(screen.getByText(`Use this contract on ${network}`));
      await type(eth ? "l1-reg-delegate" : "l1-reg-l1-voter", ALICE);
      expectPair(eth ? ALICE : wallet, eth ? wallet : ALICE);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    }
  );

  it.each([null, ALICE, OTHER])(
    "forecasts removal with Ethereum source %s",
    async (source) => {
      if (source) chain.l1.set(ALICE.toLowerCase(), source);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: zeroAddress });
      await openAdvanced();
      await findRegElement("arbitrum-replaces");
      expect(regText("after-ethereum")).toContain(
        source === OTHER ? "Not used" : "This wallet votes with"
      );
    }
  );

  it("uses the live claim for the current source while previewing another", async () => {
    suggestSources(ALICE, SAFE);
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    renderPage({ arbitrum: VOTER, ethereum: ALICE });
    const row = await source(SAFE);
    await waitFor(() =>
      expect(row.textContent).toContain("doesn't name this wallet")
    );
    expect(row.textContent).not.toContain("Names this wallet on Arbitrum One");
  });

  it("withholds proportions when the selected source's power is unknown", async () => {
    mocks.failVotes = (who) => who === SAFE;
    renderPage({ arbitrum: SAFE, ethereum: ALICE });
    await openAdvanced();
    await waitFor(() => expect(regText("after-arbitrum")).toContain("5M ARB"));
    expect(regText("after-ethereum")).toContain("…");
    expect(queryRegElement("power-bar")).toBeNull();
  });

  it("explains the same EOA's first vote without requiring advance registration", async () => {
    renderPage();
    expect(await status()).toBe("same");
    expect(regText("nothing")).toBe(
      "When you first vote, the vote panel will ask you to sign for the snapshot and confirm a one-time Ethereum claim."
    );
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(queryRegElement("step-ethereum")).toBeNull();
    expect(regText("pairing-summary")).toContain("Vote with the same wallet");
    expect(queryRegElement("delegate-change")).toBeNull();
    await openAdvanced();
    // Today's source is the one selected, and marked current.
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis wallet votes on Ethereum with its own voting power: 5M ARB."
      )
    );
    const own = await source(ALICE);
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(own.textContent).toMatch(/^Your own voting powerCurrent/);
    expectPair(ALICE, ALICE);
    // Voting with its own, there's no bar: nothing goes unused.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with5M ARB",
      "Ethereum · You vote with5M ARB",
    ]);
    expect(queryRegElement("power-bar")).toBeNull();
    expect(regText("how")).toMatch(
      /A personal wallet can be on either network: each step switches it when needed\. A Safe or other contract wallet connects on the network of each step\./
    );
  });

  it.each([
    ["finished", ALICE, VOTER, ALICE, "paired"],
    ["half done", ALICE, VOTER, zeroAddress, "half"],
    ["half done, from a Safe", SAFE, VOTER, zeroAddress, "half"],
    ["with itself", ALICE, ALICE, zeroAddress, "same"],
  ] as const)(
    "opens a wallet that also names itself on Ethereum on its Arbitrum One pairing (%s)",
    async (_, wallet, voter, voterNames, expected) => {
      connect(wallet);
      chain.l1.set(voter.toLowerCase(), voterNames);
      chain.l1.set(wallet.toLowerCase(), wallet);
      chain.l2.set(wallet.toLowerCase(), voter);
      renderPage();
      expect(await status()).toBe(expected);
      await openAdvanced();
      expectPair(wallet, voter);
    }
  );

  it("lets the connected EOA open Advanced on the registration card and return to the same pair", async () => {
    renderPage();
    await findRegElement("pairing-summary");
    const toggle = within(screen.getByTestId("l1-registration")).getByRole(
      "button",
      { name: /^Advanced/ }
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryRegElement("delegate-change")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expectPair(ALICE, ALICE);
    fireEvent.click(regElement("l1-voter-change"));
    expect(regElement("l1-voter-input")).toBeTruthy();
    fireEvent.click(toggle);
    expect(await status()).toBe("same");
    expect(regElement("pairing-summary")).toBeTruthy();
    expect(regElement("copy-link")).toBeTruthy();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("offers the same-address Safe shortcut and keeps Advanced separate from consent", async () => {
    connect(SAFE);
    renderPage();
    const useSame = await screen.findByRole("button", {
      name: /Use the same Safe address/,
    });
    expect(regElement("advanced").getAttribute("aria-expanded")).toBe("false");
    expect(queryRegElement("copy-link")).toBeNull();
    fireEvent.click(useSame);
    await findRegElement("pairing-summary");
    expect(regText("status")).toBe("Not started");
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
    await openAdvanced();
    expect(regElement("l1-voter-change")).toBeTruthy();
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it.each(["arbitrum", "ethereum"] as const)(
    "starts from a Safe on %s and checks the other Safe before review",
    async (on) => {
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
      chain.owners.set(OTHER.toLowerCase(), [BOB]);
      connect(on === "arbitrum" ? SAFE : OTHER);
      renderPage();
      const form = await findRegElement("safe-setup");
      expect(regText("safe-timing")).toMatch(
        /execute.*within 3 days.*Queuing.*7 days.*14 days/
      );
      const field = within(form).getByRole("textbox", {
        name:
          on === "arbitrum"
            ? "Ethereum Safe address"
            : "Arbitrum One Safe address",
      });
      const review = within(form).getByRole("button", {
        name: "Review pairing",
      });
      expect(queryRegElement("copy-link")).toBeNull();
      expect(queryRegElement("status")).toBeNull();
      fireEvent.change(field, { target: { value: ALICE } });
      await within(form).findByText(/No Safe found/);
      expect(review.hasAttribute("disabled")).toBe(true);
      fireEvent.change(field, {
        target: { value: on === "arbitrum" ? OTHER : SAFE },
      });
      await waitFor(() => expect(review.hasAttribute("disabled")).toBe(false));
      fireEvent.click(review);
      await findRegElement("pairing-summary");
      expect(regText("arbitrum-wallet")).toContain(SAFE);
      expect(regText("ethereum-wallet")).toContain(OTHER);
      expect(regElement("copy-link")).toBeTruthy();
      expect(regElement("advanced").getAttribute("aria-expanded")).toBe(
        "false"
      );
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    }
  );

  it("never tells the Ethereum Safe, or a Safe connected on the wrong chain, that the Arbitrum One Safe is its own", async () => {
    // SAFE is a Safe on Arbitrum One only, OTHER a Safe on Ethereum only, BOTH a Safe on both.
    const BOTH = addr(0x5b07);
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
    chain.owners.set(OTHER.toLowerCase(), [BOB]);
    chain.code.set(BOTH.toLowerCase(), "0x6080");
    chain.owners.set(BOTH.toLowerCase(), [BOB]);
    chain.balances.set(SAFE.toLowerCase(), BigInt(5) * MILLION_ARB);
    chain.delegatesTo.set(SAFE.toLowerCase(), SAFE);

    mocks.walletChainId = 1;
    connect(OTHER);
    renderPage();
    const form = await findRegElement("safe-setup");
    expect(form.textContent).not.toMatch(/\byour\b/i);
    fireEvent.change(
      within(form).getByRole("textbox", { name: "Arbitrum One Safe address" }),
      { target: { value: SAFE } }
    );
    const review = within(form).getByRole("button", { name: "Review pairing" });
    await waitFor(() => expect(review.hasAttribute("disabled")).toBe(false));
    fireEvent.click(review);
    await waitFor(() =>
      expect(regText("power")).toContain(
        "All from ARB held by the Arbitrum One Safe"
      )
    );
    expect(regText("pairing-summary")).not.toMatch(/\byour\b/i);

    cleanup();
    sessionStorage.clear();
    chain.l1.set(OTHER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("paired");
    expect(await findRegText("pairing-summary")).not.toMatch(/\byour\b/i);

    cleanup();
    sessionStorage.clear();
    chain.l1.clear();
    chain.l2.clear();
    mocks.walletChainId = 42161;
    connect(BOTH);
    renderPage({ arbitrum: SAFE, ethereum: BOTH });
    await findRegElement("pairing-summary");
    expect(regText("pairing-summary")).not.toMatch(/\byour\b/i);
  });

  it("points an Ethereum Safe's form to the Arbitrum One addresses that named it", async () => {
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
    chain.owners.set(OTHER.toLowerCase(), [BOB]);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    suggestSources(OTHER, SAFE);
    mocks.walletChainId = 1;
    connect(OTHER);
    renderPage();
    await findRegElement("safe-setup");
    const summary = await findRegElement("named-by-summary");
    expect(summary.textContent).toContain(
      "Review Arbitrum One addresses naming this wallet (1)"
    );
    fireEvent.click(within(summary).getByRole("button"));
    expect(regElement("advanced").getAttribute("aria-expanded")).toBe("true");
    expect((await source(SAFE)).textContent).toContain(
      "Names this wallet on Arbitrum One"
    );
  });

  it("moves focus to Advanced when the review of addresses naming this wallet opens it", async () => {
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    suggestSources(ALICE, SAFE);
    renderPage();
    const summary = await findRegElement("named-by-summary");
    const review = within(summary).getByRole("button");
    expect(review.getAttribute("aria-expanded")).toBe("false");
    review.focus();
    fireEvent.click(review);
    const advanced = regElement("advanced");
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(advanced);
  });

  it("keeps the warning and both addresses when Advanced opens on a linked Safe pair", async () => {
    connect(SAFE);
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    await findRegElement("pairing-summary");
    expect(regElement("from-link")).toBeTruthy();
    await openAdvanced();
    expect(regElement("from-link")).toBeTruthy();
    expectPair(SAFE, SAFE);
    expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
      false
    );
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
  });

  it("opens a signer on its own pairing, with no Safe to set up, even signed in acting as the Safe", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    expectPair(ALICE, ALICE);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(regText("nothing")).toBe(
      "When you first vote, the vote panel will ask you to sign for the snapshot and confirm a one-time Ethereum claim."
    );
    expect(queryRegElement("steps")).toBeNull();
    // Nothing on the page names the Safe: no row, link or step for it.
    expect(document.body.innerHTML.toLowerCase()).not.toContain(
      SAFE.slice(2).toLowerCase()
    );
    expect(
      document.querySelector(
        `[data-testid="l1-reg-source"][data-arbitrum="${SAFE}"]`
      )
    ).toBeNull();
    expect(screen.queryByText(/signers?$/)).toBeNull();
  });

  it.each([
    ["holder", ALICE, OTHER],
    ["visitor", SAFE, OTHER],
  ] as const)(
    "skips voter-only reads for a %s",
    async (_, arbitrum, ethereum) => {
      renderPage({ arbitrum, ethereum });
      await status();
      await waitFor(() =>
        expect(regText("after-arbitrum")).toContain("5M ARB")
      );
      expect(mocks.tokenRead.mock.calls).toEqual([["getVotes", arbitrum]]);
      expect(mocks.registrations).not.toHaveBeenCalled();
    }
  );

  it("shows the on-chain default while indexer suggestions are still loading", async () => {
    mocks.registrations.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(await status()).toBe("same");
    expect(mocks.registrations).toHaveBeenCalledOnce();
  });

  it("says so when the wallet's own claims can't be read, instead of showing a fresh pair", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = () => true;
    renderPage();
    expect(await findRegText("claims-error")).toMatch(/rate limited/);
    expect(queryRegElement("status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("paired");
    // Paired, the fields are read-only explorer links, each on its own chain.
    const delegate = await findRegElement("delegate");
    expect(delegate.querySelector("a")?.getAttribute("href")).toBe(
      `https://arbiscan.io/address/${SAFE}`
    );
    expect(
      regElement("l1-voter").querySelector("a")?.getAttribute("href")
    ).toBe(`https://etherscan.io/address/${VOTER}`);
  });

  it("says so when the pairing can't be read", async () => {
    // The connected wallet's claims succeed, the selected source's does not.
    mocks.failClaimed = (who) => who === SAFE;
    renderPage({ arbitrum: SAFE, ethereum: ALICE });
    expect(await findRegText("pairing-error")).toMatch(/rate limited/);
    expect(queryRegElement("status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("half");
  });

  /** A voter picks a contract on Arbitrum One with no owners entry, read through real viem. */
  async function pickContractSource(
    answer: NonNullable<typeof mocks.ownersCall>
  ) {
    const contract = addr(0xc0de);
    chain.code.set(contract.toLowerCase(), "0x6080");
    mocks.ownersCall = answer;
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", contract);
  }

  it.each([
    [
      "reverts",
      () =>
        Promise.reject(
          Object.assign(new Error("execution reverted"), {
            code: 3,
            data: "0x",
          })
        ),
    ],
    [
      "reverts with no reason",
      () =>
        Promise.reject(
          Object.assign(new Error("execution reverted"), { code: -32000 })
        ),
    ],
    ["returns no data", () => Promise.resolve("0x")],
  ])(
    "tells a contract that isn't a Safe (getOwners or getThreshold %s) to send its claim itself",
    async (_, answer) => {
      await pickContractSource(answer);
      expect(
        await screen.findByText(/is a contract this page can't drive/)
      ).toBeTruthy();
      expect(queryRegElement("safe-owners-error")).toBeNull();

      // Another wallet type can have getOwners too. Only a Safe has a threshold with it.
      cleanup();
      const getOwners = { abi: SAFE_ABI, functionName: "getOwners" } as const;
      await pickContractSource(async (request) =>
        request.params?.[0]?.data === encodeFunctionData(getOwners)
          ? encodeFunctionResult({ ...getOwners, result: [BOB] })
          : answer()
      );
      expect(
        await screen.findByText(/is a contract this page can't drive/)
      ).toBeTruthy();
      expect(queryRegElement("safe-handoff")).toBeNull();
      expect(queryRegElement("safe-owners-error")).toBeNull();
    }
  );

  it("says when a contract's owners can't be read, with Try again", async () => {
    await pickContractSource(() => Promise.reject(new Error("fetch failed")));
    const error = await findRegElement("safe-owners-error");
    expect(error.textContent).toMatch(/^Couldn't read who owns/);
    expect(within(error).getByText("Try again")).toBeTruthy();
    expect(
      screen.queryByText(/is a contract this page can't drive/)
    ).toBeNull();
  });

  it("says it's checking a contract's owners, and reads them again on Try again", async () => {
    let fail!: (error: Error) => void;
    await pickContractSource(() => new Promise((_, reject) => (fail = reject)));
    expect(await findRegText("safe-owners-loading")).toBe(
      "Checking the Safe's owners…"
    );
    expect(queryRegElement("safe-handoff")).toBeNull();
    expect(
      screen.queryByText(/is a contract this page can't drive/)
    ).toBeNull();

    await act(async () => fail(new Error("fetch failed")));
    const error = await findRegElement("safe-owners-error");
    expect(queryRegElement("safe-owners-loading")).toBeNull();
    mocks.ownersCall = () => Promise.resolve("0x");
    fireEvent.click(within(error).getByText("Try again"));
    expect(
      await screen.findByText(/is a contract this page can't drive/)
    ).toBeTruthy();
    expect(queryRegElement("safe-owners-error")).toBeNull();
  });

  it("shows a failed Arbitrum One claim read once, not again as the pairing's error", async () => {
    mocks.failClaimed = (who) => who.toLowerCase() === ALICE.toLowerCase();
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await findRegText("arbitrum-claim-error")).toMatch(/rate limited/);
    expect(queryRegElement("pairing-error")).toBeNull();
    expect(screen.getAllByText("Try again")).toHaveLength(1);
  });

  it("opens on its own voting power, lists the Safe that named it, and finishes that pairing on Ethereum", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();

    // Nothing changes until the wallet picks: it opens on today's source, its own.
    expect(await status()).toBe("same");
    const safe = await source(SAFE);
    expect(safe.getAttribute("aria-checked")).toBe("false");
    await waitFor(() =>
      expect(safe.textContent).toMatch(
        /Names this wallet on Arbitrum One.*5M ARB$/
      )
    );
    expect(queryRegElement("l1-submit")).toBeNull();

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    // The Safe's side is done; only this wallet's side is left.
    expectSteps("done", "now");
    const submit = await findRegElement("l1-submit");
    expect(submit.textContent).toMatch(
      /Name 0x5afe.*beef as the voting power source/i
    );
    await clickAction(submit);
    expectClaim(L1_MAPPING, SAFE, 1);
    await waitFor(async () => expect(await status()).toBe("paired"));
    // The done row says Done once, and links the transaction just sent.
    const step2 = regElement("step-ethereum");
    expect(step2.getAttribute("data-state")).toBe("done");
    expect(step2.textContent!.match(/Done/g)).toHaveLength(1);
    expect(
      within(step2)
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href")
    ).toBe(`https://etherscan.io/tx/${SENT_HASH}`);
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");
  });
});
