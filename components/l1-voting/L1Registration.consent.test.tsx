// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type Address, type Hex, zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";

import {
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
  L2_MAPPING,
  MILLION_ARB,
  mocks,
  openAdvanced,
  OTHER,
  queryRegElement,
  regElement,
  regText,
  renderPage,
  reopen,
  SAFE,
  SAFE_TX_HASH,
  savedPair,
  savePair,
  SENT_HASH,
  shown,
  source,
  status,
  step1Control,
  stepState,
  submitArbitrumClaim,
  suggestSources,
  todayText,
  type,
  VOTER,
  voters,
} from "./L1Registration.fixtures";

describe("pairing states", () => {
  it.each([
    [
      "with neither address of the pair",
      OTHER,
      ["Change the Arbitrum One address", "Change the Ethereum address"],
    ],
    ["that votes on Ethereum", VOTER, ["Change the Ethereum address"]],
  ] as const)(
    "names what each Change button changes, for a wallet %s",
    async (_, wallet, names) => {
      connect(wallet);
      renderPage({ arbitrum: SAFE, ethereum: VOTER });
      await openAdvanced();
      await findRegElement("l1-voter-change");
      for (const name of names)
        expect(screen.getAllByRole("button", { name })).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    }
  );

  it.each(["source", "voter"])(
    "requires the unconnected %s to be deployed on its signing network",
    async (role) => {
      const source = role === "source";
      chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      renderPage(
        source
          ? { arbitrum: OTHER, ethereum: ALICE }
          : { arbitrum: ALICE, ethereum: SAFE }
      );
      await waitFor(() =>
        expect(regText("status")).toBe("Contract unavailable")
      );
      await openAdvanced();
      expect(regText("after")).toContain("Contract not deployed");
      expect(queryRegElement("copy-link")).toBeNull();
      expect(queryRegElement("steps")).toBeNull();
      fireEvent.click(regElement("advanced"));
      fireEvent.click(screen.getByRole("button", { name: /Choose another/ }));
      const id = source ? "l1-reg-delegate" : "l1-reg-l1-voter";
      expect(screen.getByTestId(id + "-input")).toBeTruthy();
      await type(id, VOTER);
      await waitFor(() => expect(regText("status")).toBe("Not started"));
      expectSteps("now", "later");
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    }
  );

  it("rechecks the other wallet's deployment after a network switch", async () => {
    renderPage({ arbitrum: ALICE, ethereum: SAFE });
    const submit = await step1Control("l1-reg-l2-submit");
    mocks.ensure.mockImplementationOnce(async () => {
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    });
    await clickAction(submit);
    await waitFor(() => expect(regText("status")).toBe("Contract unavailable"));
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  // What the guard before a write reads again, besides the Arbitrum One claim.
  it.each([
    [
      "the Ethereum claim changes",
      () => chain.l1.set(OTHER.toLowerCase(), BOB),
    ],
    [
      "the Ethereum claim can't be read again",
      () => {
        mocks.failClaimed = (who) => who.toLowerCase() === OTHER.toLowerCase();
      },
    ],
    [
      "code appears at the Arbitrum One address on Arbitrum One",
      () => {
        chain.ethereumCode.set(ALICE.toLowerCase(), "0x");
        chain.code.set(ALICE.toLowerCase(), "0x6080");
      },
    ],
  ])("sends nothing if %s during the network switch", async (_, change) => {
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    const submit = await step1Control("l1-reg-l2-submit");
    mocks.ensure.mockImplementationOnce(async () => void change());
    await clickAction(submit);
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Nothing was sent: the pairing changed or could not be read again. Check it and try again.",
        { id: "l1-registration" }
      )
    );
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("sends no Ethereum claim if code appears at this wallet during the network switch", async () => {
    connect(VOTER);
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await openAdvanced();
    await waitFor(() => expectSteps("done", "now"));
    mocks.ensure.mockImplementationOnce(async () => {
      chain.ethereumCode.set(VOTER.toLowerCase(), "0x6080");
    });
    await clickAction(regElement("l1-submit"));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("accepts a voter with EIP-7702 code only on Arbitrum One", async () => {
    chain.code.set(VOTER.toLowerCase(), `0xef0100${"ab".repeat(20)}`);
    chain.ethereumCode.set(VOTER.toLowerCase(), "0x");
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    expectClaim(L2_MAPPING, VOTER, 42161);
  });

  function renderRemoval() {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage({
      arbitrum: ALICE,
      ethereum: zeroAddress,
    });
  }

  it("says what each side names when an EOA this wallet names on Ethereum names another wallet", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    expect(regText("status")).toBe("Not named back");
    // The EOA can still sign for this wallet on a proposal, as step 1's wait line says.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x\S+ on Ethereum\. 0x\S+ names another wallet on Arbitrum One\. Its signature can authorize this wallet only if it is recorded on Ethereum first\.$/
      )
    );
    const current = await source(ALICE);
    expect(current.textContent).toMatch(
      /CurrentIt names another wallet on Arbitrum One\. Its signature can authorize this wallet only if it is recorded on Ethereum first\./
    );
    expect(regText("step1-wait")).toMatch(
      new RegExp(
        `One signature covers every proposal that uses the same Arbitrum One snapshot\\. On Arbitrum One ${ALICE} names ${OTHER} today, so the signature counts only if it is recorded on Ethereum first\\.$`
      )
    );
    expect(regElement("l2-claim").getAttribute("data-names")).toBe(OTHER);
    // This wallet named the Arbitrum One side on Ethereum, which doesn't make that side its own:
    // the page says what that side names and who can change it, and offers no replacement.
    expect(regText("switch-arbitrum")).toMatch(/^Only 0x\S+ can send this/);
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(regText("arbitrum-names-other")).toMatch(
      /names 0x\S+ as its Ethereum address, not Connected wallet\. Only 0x\S+ can change that\.$/
    );
  });

  it("keeps Not named back when signing is chosen for an EOA that names another wallet", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    await openAdvanced();
    fireEvent.click(await findRegElement("method-signature"));
    await findRegElement("signing-instructions");
    expect(await status()).toBe("broken");
    expect(regText("status")).toBe("Not named back");
  });

  it("says a signature counts only if it is recorded on Ethereum first", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    await status();
    await openAdvanced();
    fireEvent.click(await findRegElement("method-signature"));
    const text = await findRegText("signing-instructions");
    expect(text).toContain(
      `On Arbitrum One, ${ALICE} names ${OTHER} today, so the signature counts only if it is recorded on Ethereum first. The signature lets Connected wallet vote on every proposal that uses the same Arbitrum One snapshot. Anyone can submit it. It has no expiry, and the voting wallet cannot be changed for that snapshot once it is recorded.`
    );
    expect(text).not.toContain("confirmed first");
  });

  it("says votes from a wallet naming a Safe that names another wallet don't count", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x\S+ on Ethereum, but 0x\S+ doesn't name it back on Arbitrum One\. It needs that to vote with 0x\S+'s voting power\.$/
      )
    );
    expect((await source(SAFE)).textContent).toMatch(
      /CurrentDoesn't count today: this wallet names it on Ethereum, but it doesn't name this wallet on Arbitrum One\./
    );
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(await findRegElement("arbitrum-names-other")).toBeTruthy();
  });

  it("shows an existing signature route without asking for an Arbitrum transaction", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    expect(regText("status")).toBe("Signature for each new snapshot");
    await waitFor(() =>
      expect(todayText()).toMatch(
        /voting power \(5M ARB\).*sign for each new snapshot or register/
      )
    );
    expect((await source(ALICE)).textContent).toMatch(
      /Current.*sign for each new snapshot/
    );
    expect(regText("signing-instructions")).toMatch(
      /every proposal.*same Arbitrum One snapshot.*Anyone can submit.*no expiry/
    );
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(stepState("ethereum")).toBe("done");
    expect(queryRegElement("tx-details")).toBeNull();
    fireEvent.click(regElement("method-register"));
    expect(stepState("arbitrum")).toBe("now");
    expect(regText("step1-wait")).toContain(
      "One signature covers every proposal"
    );
  });

  it("shows a working pairing as current and done, and picking its own voting power undoes it on Ethereum", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("paired");
    const safe = await source(SAFE);
    expect(safe.getAttribute("aria-checked")).toBe("true");
    expect(safe.textContent).toMatch(/Current/);
    for (const step of ["arbitrum", "ethereum"]) {
      const row = screen.getByTestId(`l1-reg-step-${step}`);
      expect(row.getAttribute("data-state")).toBe("done");
      // Each step shows the logo of the chain its transaction goes to.
      expect(
        row
          .querySelector("img[data-chain-logo]")
          ?.getAttribute("data-chain-logo")
      ).toBe(step);
    }
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");

    // Its own voting power: the Ethereum side names this wallet itself instead, and says what that
    // replaces.
    fireEvent.click(await source(VOTER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(VOTER));
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(await findRegText("replaces")).toContain(
      `It then can't vote with ${SAFE}'s (5M ARB now), on open proposals either.`
    );
    const undo = regElement("l1-submit");
    expect(undo.textContent).toMatch(
      /^Name this wallet as its own Arbitrum One address/
    );
    await clickAction(undo);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L1_MAPPING, VOTER, 1);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("undoes the wallet's Arbitrum One claim when it picks itself to vote with its voting power", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("half");
    await waitFor(() =>
      expect(voters().find((v) => v.ethereum === ALICE)?.text).toMatch(
        /^This wallet itself/
      )
    );
    fireEvent.click(
      screen
        .getAllByTestId("l1-reg-voter")
        .find((row) => row.getAttribute("data-ethereum") === ALICE)!
    );
    const step = await findRegElement("step-arbitrum");
    expect(step.textContent).toMatch(
      /^1On Arbitrum One, this wallet names itself/
    );
    // Until step 1 counts, the wallet signs as itself and VOTER can still use its voting power.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet can sign to use its own voting power \(5M ARB\).*still names 0x\S+.*only that wallet can vote with this power on all proposals sharing it\.$/
      )
    );
    const wait = regText("step1-wait");
    expect(wait).toMatch(
      /Until then, this wallet can sign for itself\. Once a voting wallet is recorded on Ethereum for a snapshot, only that wallet can use this voting power on every proposal that shares it\.$/
    );
    expect(wait).not.toMatch(/Connected wallet|can't use/);
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.textContent).toMatch(
      /^Name this wallet as its own Ethereum address/
    );
    // It replaces what the wallet names today, so it waits for the confirm.
    expect(submit.disabled).toBe(true);
    fireEvent.click(regElement("arbitrum-replace-confirm"));
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L2_MAPPING, ALICE, 42161);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("shows both sides with Change when the linked pair has neither side this wallet", async () => {
    connect(OTHER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    expect(await status()).toBe("half");
    await findRegElement("l1-voter");
    expectPair(SAFE, VOTER);
    expect(regElement("delegate-change")).toBeTruthy();
    expect(regElement("l1-voter-change")).toBeTruthy();
    expect(queryRegElement("source")).toBeNull();
    expect(queryRegElement("voter")).toBeNull();
    expect(await findRegText("safe-handoff")).toMatch(
      /^Only .* can send this, from Safe\{Wallet\}/
    );
  });

  it("shows a partial pairing when only another wallet has made an Ethereum claim", async () => {
    // OTHER names ALICE on Ethereum; ALICE names no one. A link pairs them.
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await status()).toBe("half");
    expect(regText("status")).toBe("Half done");
    const step2 = regElement("step-ethereum");
    expect(step2.getAttribute("data-state")).toBe("done");
    expect(
      within(step2).getByTestId("l1-reg-l1-claim-unchecked").textContent
    ).toBe(
      `${OTHER} sent this on Ethereum. Any address can name any Arbitrum One address there, so it doesn't show who controls ${OTHER}.`
    );
  });

  it("warns that naming a new Arbitrum address replaces the current pairing", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), OTHER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    // Paired on Ethereum with OTHER, an EOA that never named it back: it signs for each new snapshot.
    expect(await status()).toBe("signing");
    await type("l1-reg-delegate", SAFE);
    expect(await findRegText("replaces")).toContain(
      `It then can't vote with ${OTHER}'s`
    );
  });

  it("spells out and confirms a step 1 that replaces what the Arbitrum address names", async () => {
    // ALICE is paired with VOTER. A link pairs her with OTHER instead.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await status()).toBe("half");
    const notice = await findRegElement("arbitrum-replaces");
    expect(notice.textContent).toContain(VOTER);
    expect(notice.textContent).toContain(OTHER);
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // From a link, the button names the full address.
    expect(submit.textContent).toContain(OTHER);

    fireEvent.click(regElement("arbitrum-replace-confirm"));
    // The replace is confirmed; OTHER still has to be ticked as the user's.
    expect(queryRegElement("arbitrum-replace-confirm")).toBeNull();
    expect(submit.disabled).toBe(true);
    fireEvent.click(regElement("handover-confirm"));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(chain.l2.get(ALICE.toLowerCase())).toBe(OTHER));
  });

  it.each([
    ["changes", "before"],
    ["becomes unreadable", "before"],
    ["changes", "after"],
    ["becomes unreadable", "after"],
  ])(
    "stops if a claim %s and the network switch ends %s the poll",
    async (state, timing) => {
      const network = Promise.withResolvers<void>();
      mocks.ensure.mockReturnValueOnce(network.promise);
      if (timing === "after") chain.l2.set(ALICE.toLowerCase(), BOB);
      const client = renderPage({ arbitrum: ALICE, ethereum: OTHER });
      if (timing === "after")
        fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
      await clickAction(await step1Control("l1-reg-l2-submit"));
      expect(mocks.ensure).toHaveBeenCalledOnce();

      if (state === "changes") chain.l2.set(ALICE.toLowerCase(), VOTER);
      else
        mocks.failClaimed = (who) => who.toLowerCase() === ALICE.toLowerCase();
      if (timing === "after") {
        await act(() =>
          client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
        );
        if (state === "changes") {
          await waitFor(() =>
            expect(regText("arbitrum-replaces")).toContain(VOTER)
          );
          // Restoring the reviewed value must not revive the pending request.
          chain.l2.set(ALICE.toLowerCase(), BOB);
          await act(() =>
            client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
          );
          await waitFor(() =>
            expect(regText("arbitrum-replaces")).toContain(BOB)
          );
        } else await findRegElement("pairing-error");
      }
      await act(async () => network.resolve());
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
      expect(mocks.toastError.mock.calls).toEqual([
        [
          "Nothing was sent: the pairing changed or could not be read again. Check it and try again.",
          { id: "l1-registration" },
        ],
      ]);
    }
  );

  it("leaves the message to the network switch when that fails, and offers the step again", async () => {
    mocks.ensure.mockRejectedValueOnce(new Error("Switching isn't supported"));
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    const submit = await step1Control("l1-reg-l2-submit");
    await clickAction(submit);
    expect(mocks.ensure).toHaveBeenCalledOnce();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(submit.textContent).toBe(`Name ${OTHER} as your Ethereum address`);
    expect((submit as HTMLButtonElement).disabled).toBe(false);
  });

  it("holds a mined claim across voter edits until the changed mapping can be reviewed", async () => {
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    const client = renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await clickAction(await step1Control("l1-reg-l2-submit"));
    await waitFor(() => expect(regText("l2-submit")).toContain("Confirmed"));
    await type("l1-reg-l1-voter", OTHER);
    await waitFor(() => expectPair(ALICE, OTHER));
    const submit = await step1Control("l1-reg-l2-submit");
    expect(submit.textContent).toContain("previous claim");
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    await act(() =>
      client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
    );
    expect((await findRegElement("arbitrum-replaces")).textContent).toContain(
      VOTER
    );
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("holds a mined Ethereum claim after selecting a different source", async () => {
    connect(VOTER);
    for (const source of [ALICE, OTHER])
      chain.l2.set(source.toLowerCase(), VOTER);
    suggestSources(VOTER, ALICE, OTHER);
    mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
    renderPage();
    await clickAction(await source(ALICE));
    await clickAction(await findRegElement("l1-submit"));
    await waitFor(() => expect(regText("l1-submit")).toContain("Confirmed"));
    await clickAction(await source(OTHER));
    await waitFor(() => expectPair(OTHER, VOTER));
    const submit = await findRegElement("l1-submit");
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
  });

  it("drops a stale indexer badge when the selected source names another wallet", async () => {
    connect(VOTER);
    suggestSources(VOTER, ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    const row = await source(ALICE);
    expect((await findRegElement("l2-claim")).getAttribute("data-names")).toBe(
      OTHER
    );
    expect(row.textContent).not.toContain("Names this wallet on Arbitrum One");
  });

  it.each([VOTER, OTHER])(
    "retires an executed Safe request while previewing %s",
    async (selected) => {
      connect(SAFE);
      mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
      const client = renderPage({ arbitrum: SAFE, ethereum: VOTER });
      await clickAction(await step1Control("l1-reg-l2-submit"));
      await screen.findByTestId("tx-queued");
      const setClaim = async (target: Address) => {
        chain.l2.set(SAFE.toLowerCase(), target);
        await act(() =>
          client.invalidateQueries({ queryKey: ["l1-voting", "claim"] })
        );
      };
      if (selected === OTHER) {
        await type("l1-reg-l1-voter", OTHER);
        await waitFor(() => expectPair(SAFE, OTHER));
      }
      await setClaim(VOTER);
      if (selected === VOTER)
        await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
      else
        await waitFor(() =>
          expect(regText("arbitrum-replaces")).toContain(VOTER)
        );
      await setClaim(OTHER);
      if (selected === OTHER) {
        await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
        await type("l1-reg-l1-voter", VOTER);
      }
      await waitFor(() =>
        expect(regText("arbitrum-replaces")).toContain(OTHER)
      );
      expect(screen.queryByTestId("tx-queued")).toBeNull();
    }
  );

  describe("step 1 for another Ethereum address", () => {
    const check = () => queryRegElement("handover-check");

    it("prints the address in full, says what step 1 does, and waits for a tick", async () => {
      chain.votes.set(ALICE.toLowerCase(), BigInt(20) * MILLION_ARB);
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      const box = await findRegElement("handover-check");
      expect(
        within(box).getByTestId("l1-reg-handover-address").textContent
      ).toBe(OTHER);
      expect(box.textContent).toBe(
        `Check this Ethereum address before you continue${OTHER}This step lets it vote on Ethereum with your voting power (20M ARB now) until you change it. After a change, it can still vote on proposals whose first vote comes before Ethereum confirms that change. Being sent a link or a message about it, or seeing it name your address on Ethereum, doesn't show who controls it.It's my Ethereum wallet, or I confirmed it with its owner`
      );
      const submit = regElement("l2-submit") as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(submit);
      expect(chain.l2.get(ALICE.toLowerCase())).toBeUndefined();

      const tick = within(box).getByTestId(
        "l1-reg-handover-confirm"
      ) as HTMLInputElement;
      fireEvent.click(tick);
      expect(submit.disabled).toBe(false);
      // Unticking takes it back.
      fireEvent.click(tick);
      expect(submit.disabled).toBe(true);
    });

    it("asks again if the claim being replaced changes on chain", async () => {
      chain.l2.set(ALICE.toLowerCase(), BOB);
      const client = renderPage({ arbitrum: ALICE, ethereum: OTHER });
      fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
      fireEvent.click(await findRegElement("handover-confirm"));
      const submit = () => regElement("l2-submit") as HTMLButtonElement;
      expect(submit().disabled).toBe(false);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      await act(async () => {
        await client.invalidateQueries({ queryKey: ["l1-voting", "claim"] });
      });
      await waitFor(() =>
        expect(regText("arbitrum-replaces")).toContain(VOTER)
      );
      expect(submit().disabled).toBe(true);
      expect(queryRegElement("arbitrum-replace-confirm")).toBeTruthy();
      expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
        false
      );
    });

    it("asks again after a change, even when returning to the first address", async () => {
      chain.l2.set(ALICE.toLowerCase(), BOB);
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
      fireEvent.click(await findRegElement("handover-confirm"));
      for (const target of [VOTER, OTHER]) {
        await type("l1-reg-l1-voter", target);
        await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(target));
        expect(await findRegElement("arbitrum-replace-confirm")).toBeTruthy();
        const tick = await findRegElement("handover-confirm");
        expect((tick as HTMLInputElement).checked).toBe(false);
        expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(
          true
        );
      }
    });

    it("isn't asked when the wallet names itself or removes its Ethereum address", async () => {
      renderRemoval();
      await findRegElement("l2-submit");
      expect(check()).toBeNull();
    });

    it("isn't shown to the Ethereum wallet, which doesn't send step 1", async () => {
      connect(VOTER);
      chain.l1.set(VOTER.toLowerCase(), ALICE);
      renderPage();
      fireEvent.click(await findRegElement("method-register"));
      await findRegElement("switch-arbitrum");
      expect(check()).toBeNull();
    });

    it("isn't shown to a signer looking at a Safe's step, only to the Safe connected", async () => {
      renderPage({ arbitrum: SAFE, ethereum: VOTER });
      expect(await findRegElement("safe-handoff")).toBeTruthy();
      expect(check()).toBeNull();

      cleanup();
      connect(SAFE);
      renderPage();
      const box = await findRegElement("handover-check");
      expect(box.textContent).toContain("your voting power");
      const submit = regElement("l2-submit") as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(within(box).getByTestId("l1-reg-handover-confirm"));
      expect(submit.disabled).toBe(false);
    });

    // An owner change on one chain doesn't reach the Safe at the same address on the other.
    it.each([
      [
        "tells a Safe that names its own address that its owners on Ethereum differ",
        SAFE,
        [ALICE, OTHER],
        `The Safe at this address on Ethereum has different owners. ${ALICE}, ${OTHER}`,
      ],
      [
        "says nothing about owners on Ethereum that are the same in another order",
        SAFE,
        [BOB, ALICE],
        null,
      ],
      [
        "says nothing about the owners of another Safe on Ethereum",
        OTHER,
        [VOTER],
        null,
      ],
    ])("%s", async (_, ethereum, owners, line) => {
      connect(SAFE);
      chain.ethereumCode.set(ethereum.toLowerCase(), "0x6080");
      chain.ethereumOwners.set(ethereum.toLowerCase(), owners);
      renderPage({ arbitrum: SAFE, ethereum });
      // The two Safes are summed up once both owner lists are read.
      expect(await findRegText("pairing-summary")).toContain(
        "Pair these Safes"
      );
      const box = await findRegElement("handover-check");
      expect(
        within(box).queryByTestId("l1-reg-handover-owners")?.textContent ?? null
      ).toBe(line);
      // Other owners can be meant, so the step stays available.
      fireEvent.click(within(box).getByTestId("l1-reg-handover-confirm"));
      expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(
        false
      );
    });
  });

  describe("Copy pairing link", () => {
    it("hands a Safe's unfinished pair to the second wallet without sending anything", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      connect(SAFE);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      renderPage({ ref: "vote-panel" });
      await status();
      await clickAction(
        screen.getByRole("button", { name: "Copy pairing link" })
      );
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${VOTER}`
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Pairing link copied",
        expect.anything()
      );

      cleanup();
      sessionStorage.clear();
      connect(VOTER);
      const link = new URL(writeText.mock.calls[0]![0]);
      renderPage(Object.fromEntries(link.searchParams));
      await findRegElement("from-link");
      expectSteps("done", "now");
      expect(await findRegText("l1-submit")).toContain(SAFE);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    });

    it("copies the selected addresses, including a self-pair, and waits for edits to be confirmed", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      renderPage();
      await openAdvanced();
      await clickAction(await findRegElement("copy-link"));
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${ALICE}&ethereum=${ALICE}`
      );
      fireEvent.click(regElement("delegate-change"));
      fireEvent.change(regElement("delegate-input"), {
        target: { value: SAFE },
      });
      expect(queryRegElement("copy-link")).toBeNull();
      fireEvent.click(regElement("delegate-continue"));
      await clickAction(await findRegElement("copy-link"));
      expect(writeText).toHaveBeenLastCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${ALICE}`
      );
    });

    it("offers the link for manual copying when clipboard access is denied", async () => {
      vi.stubGlobal("navigator", {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error("Denied")),
        },
      });
      renderPage({ arbitrum: SAFE, ethereum: VOTER });
      await clickAction(await findRegElement("copy-link"));
      const fallback = screen.getByRole<HTMLInputElement>("textbox", {
        name: /copy this pairing link manually/i,
      });
      expect(fallback.readOnly).toBe(true);
      expect(fallback.value).toBe(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${VOTER}`
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      // The notice renders once the pair's claims are read, which can be after the copy button.
      fireEvent.click(await findRegElement("from-link-own"));
      expect(fallback.isConnected).toBe(false);
    });
  });

  describe("a pair from a link", () => {
    const linkNotice = () => queryRegElement("from-link");

    it("says where it came from and prints both addresses", async () => {
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      expect(await status()).toBe("half");
      expect(await findRegText("from-link")).toBe(
        `This pair came from a link. Before you send anything, check both addresses. If someone sent you the link, confirm the addresses with them.Arbitrum OneConnected walletEthereum${OTHER}Use my own pairing instead`
      );
      expect(savedPair()).toEqual({
        arbitrum: ALICE,
        ethereum: OTHER,
        fromLink: true,
      });
    });

    it("doesn't ask to confirm with a sender when the link pairs a Safe with its own address", async () => {
      connect(SAFE);
      mocks.walletChainId = 1;
      renderPage({ arbitrum: SAFE, ethereum: SAFE });
      expect(await status()).toBe("half");
      const notice = await findRegText("from-link");
      expect(notice).toMatch(
        /^This pair came from a link\. Before you send anything, check both addresses\.Arbitrum One/
      );
      expect(notice).not.toContain("If someone sent you the link");
    });

    it("says so again after the wallet switch", async () => {
      sessionStorage.setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify({ arbitrum: ALICE, ethereum: OTHER, fromLink: true })
      );
      connect(OTHER);
      renderPage();
      expect(await status()).toBe("half");
      expect(await findRegElement("from-link")).toBeTruthy();
    });

    it.each([
      ["a cut off Ethereum address", { arbitrum: SAFE, ethereum: "0x123" }],
      ["an empty Arbitrum One address", { arbitrum: "", ethereum: ALICE }],
      ["no source at all", { arbitrum: zeroAddress, ethereum: ALICE }],
    ])(
      "isn't used when it has %s, and says so until a pair is picked",
      async (_, link) => {
        renderPage(link);
        expect(await status()).toBe("same");
        expect(regText("link-unreadable")).toBe(
          "This link has an address that could not be read, so it was not used. Ask for the link again."
        );
        expect(linkNotice()).toBeNull();
        expect(
          sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)
        ).toBeNull();
        expect(mocks.replace).not.toHaveBeenCalled();

        await type("l1-reg-l1-voter", VOTER);
        expect(queryRegElement("link-unreadable")).toBeNull();
        // The link's query goes, so the next wallet isn't told about it again.
        expect(mocks.replace).toHaveBeenCalledWith(
          "/delegates/l1-registration",
          { scroll: false }
        );
      }
    );

    it.each([
      ["came from an earlier link", { fromLink: true }, "same"],
      ["the user typed", {}, "same"],
      ["was worked out for another wallet", { derivedFor: ALICE }, "same"],
      ["isn't the wallet's own", { derivedFor: ALICE }, "signing"],
    ])(
      "isn't replaced by a saved pair that %s when it can't be read",
      async (_, mark, own) => {
        const saved = { arbitrum: ALICE, ethereum: VOTER, ...mark };
        sessionStorage.setItem(
          STORAGE_KEYS.L1_PAIRING_DRAFT,
          JSON.stringify(saved)
        );
        chain.l2.set(ALICE.toLowerCase(), VOTER);
        if (own === "signing") chain.l1.set(VOTER.toLowerCase(), BOB);
        connect(VOTER);
        renderPage({ arbitrum: SAFE, ethereum: `${VOTER}.` });
        expect(await status()).toBe(own);
        expect(regElement("link-unreadable")).toBeTruthy();
        expect(linkNotice()).toBeNull();
        expect(savedPair()).toEqual(saved);

        // Without the link, the saved pair is back.
        reopen(VOTER);
        expect(await findRegText("l1-submit")).toContain(ALICE);
      }
    );

    it("leaves the saved pair alone after the query of an unreadable link goes without a reload", async () => {
      savePair(ALICE, VOTER);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      connect(VOTER);
      renderPage({ arbitrum: SAFE, ethereum: `${VOTER}.` });
      expect(await status()).toBe("same");

      mocks.params = new URLSearchParams();
      // Opening Advanced renders the page again, now without the query.
      await openAdvanced();
      await waitFor(() =>
        expect(queryRegElement("link-unreadable")).toBeNull()
      );
      expect(savedPair()).toEqual({ arbitrum: ALICE, ethereum: VOTER });
    });

    it.each([
      ["a wallet in it", ALICE],
      ["another wallet", BOB],
    ])(
      "goes back to the wallet's own pairing on request (%s)",
      async (_, wallet) => {
        connect(wallet);
        renderPage({ arbitrum: ALICE, ethereum: OTHER });
        fireEvent.click(await findRegElement("from-link-own"));
        expect(await status()).toBe("same");
        expect(linkNotice()).toBeNull();
        expect(
          sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)
        ).toBeNull();
      }
    );
  });

  it("says what a Safe names on Arbitrum One, and that only the Safe sends its step 1", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await findRegElement("arbitrum-names-other");
    expect(await findRegElement("safe-handoff")).toBeTruthy();
    expect(queryRegElement("l2-submit")).toBeNull();
  });

  it("confirms a step 1 that removes the Arbitrum address's Ethereum address", async () => {
    renderRemoval();
    expect(await findRegText("arbitrum-replaces")).toMatch(/removes it/);
    expect(queryRegElement("copy-link")).toBeNull();
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(regText("arbitrum-replace-confirm")).toBe("Remove it");
  });

  it("says a finished removal is done, and doesn't offer it again", async () => {
    renderRemoval();
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    await clickAction(regElement("l2-submit"));
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(queryRegElement("step-arbitrum")).toBeNull());
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(regText("nothing")).toBe(
      "Nothing to do. On Arbitrum One, this address names no Ethereum address."
    );
    expect(queryRegElement("status")).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Removed on Arbitrum One");
    expect(chain.l2.get(ALICE.toLowerCase())).toBe(zeroAddress);
    // The next visit opens on the wallet's own pairing.
    reopen();
    expect(await status()).toBe("same");
  });

  it("can replace an existing Ethereum source with an EOA without a claim on Arbitrum One", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("paired");
    await type("l1-reg-delegate", ALICE);
    fireEvent.click(await findRegElement("method-signature"));
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(stepState("ethereum")).toBe("now");
    expect(regText("replaces")).toContain(
      `, with a signature from ${ALICE}. It then can't vote with ${SAFE}'s`
    );
    expect(queryRegElement("claim-can-wait")).toBeNull();
    expect(regText("tx-details")).toContain(`claim(${ALICE})`);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    await clickAction(regElement("l1-submit"));
    await waitFor(() => expect(stepState("ethereum")).toBe("done"));
    expectClaim(L1_MAPPING, ALICE, 1);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(chain.l2.has(ALICE.toLowerCase())).toBe(false);
    expect(regText("signing-instructions")).toContain("signing link");
  });

  it("shares the signature choice across wallets and keeps the pairing link distinct from a signing link", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    fireEvent.click(await findRegElement("handover-confirm"));
    fireEvent.click(regElement("method-signature"));
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(regText("signing-instructions")).toContain(
      "pairing link above only shares the setup"
    );
    await clickAction(regElement("copy-link"));
    const url = new URL(writeText.mock.calls[0]![0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      arbitrum: ALICE,
      ethereum: VOTER,
      method: "signature",
    });
    cleanup();
    connect(VOTER);
    renderPage();
    expect(await findRegElement("l1-submit")).toBeTruthy();
    expect(regText("claim-can-wait")).toContain("required before voting");
    expect(queryRegElement("step-arbitrum")).toBeNull();
    cleanup();
    sessionStorage.clear();
    connect(ALICE);
    renderPage(Object.fromEntries(url.searchParams));
    expect(await findRegElement("signing-instructions")).toBeTruthy();
    expect(regElement("from-link")).toBeTruthy();
    fireEvent.click(regElement("method-register"));
    expect(regElement("from-link")).toBeTruthy();
    expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
      false
    );
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("ignores the signature preference on a link when the source is a Safe", async () => {
    connect(VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER, method: "signature" });
    expect(await findRegElement("step2-waits")).toBeTruthy();
    expect(stepState("arbitrum")).toBe("now");
    expect(queryRegElement("method-signature")).toBeNull();
    expect(queryRegElement("l1-submit")).toBeNull();
    expect(queryRegElement("signing-instructions")).toBeNull();
  });

  it("lets an Ethereum Safe claim an EOA source by signature without touching its Arbitrum registration", async () => {
    connect(SAFE);
    chain.l2.set(OTHER.toLowerCase(), ALICE);
    mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
    renderPage({ arbitrum: OTHER, ethereum: SAFE, method: "signature" });
    expect(await findRegElement("signing-instructions")).toBeTruthy();
    expect(queryRegElement("step-arbitrum")).toBeNull();
    await clickAction(regElement("l1-submit"));
    expectClaim(L1_MAPPING, OTHER, 1);
    expect(await screen.findByTestId("tx-queued")).toBeTruthy();
    expect(stepState("ethereum")).toBe("now");
    expect(chain.l2.get(OTHER.toLowerCase())).toBe(ALICE);
  });

  it("resets the signature preference when a new source is selected", async () => {
    connect(VOTER);
    renderPage({ arbitrum: OTHER, ethereum: VOTER, method: "signature" });
    expect(await findRegElement("l1-submit")).toBeTruthy();
    await type("l1-reg-delegate", ALICE);
    expect(await findRegElement("step2-waits")).toBeTruthy();
    expect((regElement("method-register") as HTMLInputElement).checked).toBe(
      true
    );
    expect(queryRegElement("signing-instructions")).toBeNull();
    expect(queryRegElement("l1-submit")).toBeNull();
  });

  it("does not ask for another Ethereum claim when a same-address EOA already made one", async () => {
    chain.l1.set(ALICE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("same");
    expect(regText("nothing")).toContain("Ethereum claim is complete");
    expect(queryRegElement("l1-submit")).toBeNull();
  });

  it("waits for the Arbitrum One claim when registering a persistent pairing", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(await findRegText("step2-waits")).toBe(
      "Available after the step above."
    );
    expect(regElement("step-arbitrum")).toBeTruthy();
    expect(queryRegElement("l1-submit")).toBeNull();
  });

  it("keeps the pair across the switch to the wallet that does step 1", async () => {
    // VOTER names ALICE on Ethereum; ALICE, an EOA, names no one on Arbitrum One.
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    fireEvent.click(await findRegElement("method-register"));
    expect(await findRegElement("switch-arbitrum")).toBeTruthy();

    // The user switches to ALICE in the wallet; the page remounts for her.
    cleanup();
    connect(ALICE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect((await step1Control("l1-reg-l2-submit")).textContent).toContain(
      `Name ${VOTER} as your Ethereum address`
    );
  });

  it.each([
    ["leaving the page", async () => {}],
    [
      "Switch wallet",
      () => clickAction(screen.getByRole("button", { name: "Switch wallet" })),
    ],
    [
      "the other wallet declines its step",
      async () => {
        reopen(VOTER);
        mocks.writeContractAsync.mockRejectedValueOnce(
          Object.assign(new Error("User rejected"), { code: 4001 })
        );
        await clickAction(await findRegElement("l1-submit"));
      },
    ],
  ])(
    "opens a wallet on its newer claim, not on the pair worked out for it before (%s)",
    async (_, leave) => {
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage();
      expect(await status()).toBe("half");
      await leave();
      expect(savedPair()).toMatchObject({ arbitrum: ALICE, ethereum: VOTER });

      // ALICE has named OTHER since, from another page.
      chain.l2.set(ALICE.toLowerCase(), OTHER);
      reopen(ALICE);
      expect(await status()).toBe("half");
      await waitFor(() => expectPair(ALICE, OTHER));
      reopen(OTHER);
      expect(await findRegText("l1-submit")).toContain(ALICE);
    }
  );

  it.each([
    ["one choice", ["method-register"]],
    ["two choices", ["method-register", "method-signature"]],
  ])(
    "opens a wallet on its newer claim after %s for the pair worked out for it",
    async (_, choices) => {
      chain.l1.set(VOTER.toLowerCase(), ALICE);
      reopen(VOTER);
      for (const choice of choices)
        fireEvent.click(await findRegElement(choice));
      expect(savedPair()).toMatchObject({ arbitrum: ALICE, ethereum: VOTER });

      // VOTER has paired with OTHER since, from another page.
      chain.l1.set(VOTER.toLowerCase(), OTHER);
      chain.l2.set(OTHER.toLowerCase(), VOTER);
      reopen(VOTER);
      expect(await status()).toBe("paired");
      expectPair(OTHER, VOTER);
    }
  );

  it.each([
    ["the voting wallet", VOTER],
    ["its source", ALICE],
  ])(
    "keeps the choice to register through a reload, for both wallets, when %s made it",
    async (_, chooser) => {
      chain.l1.set(VOTER.toLowerCase(), ALICE);
      reopen(VOTER);
      expect(await status()).toBe("signing");
      reopen(chooser);
      fireEvent.click(await findRegElement("method-register"));

      for (let visit = 0; visit < 2; visit++) {
        reopen(VOTER);
        const register = await findRegElement("method-register");
        expect((register as HTMLInputElement).checked).toBe(true);
        expect(savedPair()).toMatchObject({ method: "register" });
      }
      reopen(ALICE);
      expect(await status()).toBe("half");
      expect(await findRegElement("l2-submit")).toBeTruthy();
    }
  );

  it("doesn't carry the choice to register over to a source the wallet names since", async () => {
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    reopen(VOTER);
    fireEvent.click(await findRegElement("method-register"));
    chain.l1.set(VOTER.toLowerCase(), BOB);
    reopen(VOTER);
    expect(await status()).toBe("signing");
    const register = await findRegElement("method-register");
    expect((register as HTMLInputElement).checked).toBe(false);
    expectPair(BOB, VOTER);
  });

  it("goes back to registering when the source names another wallet and signing was only the default", async () => {
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    reopen(VOTER);
    expect(await status()).toBe("signing");
    expect(savedPair()).toMatchObject({ method: "signature" });

    chain.l2.set(ALICE.toLowerCase(), OTHER);
    reopen(VOTER);
    const register = await findRegElement("method-register");
    expect((register as HTMLInputElement).checked).toBe(true);
  });

  it("keeps a typed pair and its Authorization choice through a reload", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    fireEvent.click(await findRegElement("method-signature"));
    reopen(ALICE);
    const signature = await findRegElement("method-signature");
    expect((signature as HTMLInputElement).checked).toBe(true);
    expectPair(ALICE, VOTER);
  });

  it("doesn't hand over a pair whose claim is gone when its wallet comes back", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("half");
    chain.l2.clear();
    reopen(ALICE);
    expect(await status()).toBe("same");
    reopen(VOTER);
    expect(await status()).toBe("same");
  });

  it.each([
    ["has a finished pairing", BOB, async () => {}],
    ["has a step left", zeroAddress, async () => {}],
    [
      "picks its own voting power",
      zeroAddress,
      async () =>
        fireEvent.click(
          document.querySelector(
            `[data-testid="l1-reg-voter"][data-ethereum="${BOB}"]`
          )!
        ),
    ],
  ])(
    "keeps a link's pair for its second wallet when one that %s connects in between",
    async (_, named, act) => {
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      expect(await status()).toBe("half");

      chain.l2.set(BOB.toLowerCase(), OTHER);
      chain.l1.set(OTHER.toLowerCase(), named);
      reopen(BOB);
      expect(await status()).toBe(named === BOB ? "paired" : "half");
      await waitFor(() => expectPair(BOB, OTHER));
      await act();

      reopen(VOTER);
      expect(await findRegElement("from-link")).toBeTruthy();
      expect(regText("l1-submit")).toContain(ALICE);
    }
  );

  it.each([
    ["its Switch wallet replaces a pair the user chose", { fromLink: true }],
    ["it replaces one worked out for another wallet", { derivedFor: ALICE }],
  ])("hands a wallet's own pair to the other side: %s", async (_, kept) => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: ALICE, ethereum: VOTER, ...kept })
    );
    connect(BOB);
    chain.l2.set(BOB.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("half");
    if ("fromLink" in kept)
      await clickAction(screen.getByRole("button", { name: "Switch wallet" }));
    reopen(OTHER);
    expect(await findRegText("l1-submit")).toContain(BOB);
    expect(queryRegElement("from-link")).toBeNull();
  });

  // `l1` and `l2` hold who names whom on each chain. `first` still names `second`, which has moved on.
  it.each([
    {
      other: "a delegate with a new wallet",
      first: VOTER,
      second: ALICE,
      l1: [
        [VOTER, ALICE],
        [OTHER, ALICE],
      ],
      l2: [[ALICE, OTHER]],
      own: [ALICE, OTHER],
      old: [ALICE, VOTER],
    },
    {
      other: "a Safe with a new wallet",
      first: VOTER,
      second: SAFE,
      l1: [
        [VOTER, SAFE],
        [OTHER, SAFE],
      ],
      l2: [[SAFE, OTHER]],
      own: [SAFE, OTHER],
      old: [SAFE, VOTER],
    },
    {
      other: "a wallet with a new source",
      first: ALICE,
      second: VOTER,
      l1: [[VOTER, BOB]],
      l2: [
        [ALICE, VOTER],
        [BOB, VOTER],
      ],
      own: [BOB, VOTER],
      old: [ALICE, VOTER],
    },
    {
      other: "a Safe paired with itself",
      first: ALICE,
      second: SAFE,
      l1: [[SAFE, SAFE]],
      l2: [
        [ALICE, SAFE],
        [SAFE, SAFE],
      ],
      own: [SAFE, SAFE],
      old: [ALICE, SAFE],
    },
  ] as {
    other: string;
    first: Address;
    second: Address;
    l1: [Address, Address][];
    l2: [Address, Address][];
    own: [Address, Address];
    old: [Address, Address];
  }[])(
    "opens $other on its own finished pairing, unless the first wallet's button hands over the older pair",
    async ({ first, second, l1, l2, own, old }) => {
      for (const [who, names] of l1) chain.l1.set(who.toLowerCase(), names);
      for (const [who, names] of l2) chain.l2.set(who.toLowerCase(), names);
      reopen(first);
      expect(["half", "broken"]).toContain(await status());
      reopen(second);
      expect(await status()).toBe("paired");
      await openAdvanced();
      expectPair(...own);

      reopen(first);
      await clickAction(
        await screen.findByRole("button", {
          name: /^(Switch wallet|Connect the Safe)$/,
        })
      );
      reopen(second);
      expect(await status()).toBe("half");
      await openAdvanced();
      expectPair(...old);
    }
  );

  it("drops the pair it saved once the other wallet names another address", async () => {
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    reopen(VOTER);
    expect(await status()).toBe("signing");
    expect(savedPair()).toMatchObject({ arbitrum: ALICE, ethereum: VOTER });

    chain.l2.set(ALICE.toLowerCase(), OTHER);
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    reopen(VOTER);
    expect(await status()).toBe("broken");
    reopen(ALICE);
    expect(await status()).toBe("paired");
    expectPair(ALICE, OTHER);
  });

  it("hands the pair to a voting wallet that still names itself on Ethereum from an earlier vote", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("half");
    reopen(VOTER);
    expect(await findRegText("l1-submit")).toContain(ALICE);
  });

  it("drops only its own query params from the link", async () => {
    renderPage({
      arbitrum: SAFE,
      ethereum: VOTER,
      ref: "vote-panel",
    });
    await status();
    expect(mocks.replace).toHaveBeenCalledWith(
      "/delegates/l1-registration?ref=vote-panel",
      { scroll: false }
    );
  });

  it("doesn't restore a saved pair the connected wallet isn't in", async () => {
    savePair(OTHER, OTHER);
    connect(VOTER);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    // Kept for when a wallet in it comes back.
    expect(savedPair()).toEqual({ arbitrum: OTHER, ethereum: OTHER });
  });

  // Step 2 takes effect at once and step 1 only from a first vote on, so each kind of new source
  // gets its own sentence. `today` is the source the wallet names on Ethereum before the step.
  it.each([
    {
      source: "a contract that names this wallet",
      today: OTHER,
      link: { arbitrum: SAFE, ethereum: VOTER },
      l2: [[SAFE, VOTER]],
      votes: [[SAFE, 7]],
      notice: `After this step, this wallet votes with ${SAFE}'s voting power (7M ARB now) only on proposals whose first vote comes after Ethereum confirms ${SAFE}'s Arbitrum One claim. It then can't vote with ${OTHER}'s (5M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "this contract's own voting power",
      wallet: SAFE,
      today: OTHER,
      link: { arbitrum: SAFE, ethereum: SAFE },
      l2: [[SAFE, SAFE]],
      votes: [[OTHER, 3]],
      notice: `After this step, this wallet votes with its own voting power (5M ARB now) only on proposals whose first vote comes after Ethereum confirms its Arbitrum One claim. It then can't vote with ${OTHER}'s (3M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "a personal wallet that has registered this wallet",
      today: SAFE,
      link: { arbitrum: ALICE, ethereum: VOTER },
      l2: [[ALICE, VOTER]],
      votes: [[ALICE, 3]],
      notice: `After this step, this wallet votes with ${ALICE}'s voting power (3M ARB now), with a signature from ${ALICE} on proposals whose first vote comes before Ethereum confirms ${ALICE}'s Arbitrum One claim. It then can't vote with ${SAFE}'s (5M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "a personal wallet that signs when voting",
      today: SAFE,
      link: { arbitrum: ALICE, ethereum: VOTER, method: "signature" },
      votes: [[ALICE, 3]],
      notice: `After this step, this wallet votes with ${ALICE}'s voting power (3M ARB now), with a signature from ${ALICE}. It then can't vote with ${SAFE}'s (5M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "this personal wallet's own voting power",
      today: SAFE,
      link: { arbitrum: VOTER, ethereum: VOTER },
      votes: [[VOTER, 2]],
      notice: `After this step, this wallet votes with its own voting power (2M ARB now). It then can't vote with ${SAFE}'s (5M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "another address, for a wallet that names itself today",
      today: VOTER,
      link: { arbitrum: SAFE, ethereum: VOTER },
      l2: [[SAFE, VOTER]],
      votes: [[VOTER, 2]],
      notice: `After this step, this wallet votes with ${SAFE}'s voting power (5M ARB now) only on proposals whose first vote comes after Ethereum confirms ${SAFE}'s Arbitrum One claim. It then can't vote with its own (2M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
    {
      source: "its own voting power, when the old source names another wallet",
      today: SAFE,
      link: { arbitrum: VOTER, ethereum: VOTER },
      l2: [[SAFE, OTHER]],
      votes: [[VOTER, 2]],
      notice: `After this step, this wallet votes with its own voting power (2M ARB now). It then can't vote with ${SAFE}'s (5M ARB now), on open proposals either. If an open proposal lets it use that voting power, vote there before this step.`,
    },
  ] as {
    source: string;
    wallet?: Address;
    today: Address;
    link: Record<string, string>;
    l2?: [Address, Address][];
    votes: [Address, number][];
    notice: string;
  }[])(
    "says what step 2 gives and takes away when the new source is $source",
    async ({ wallet = VOTER, today, link, l2 = [], votes, notice }) => {
      connect(wallet);
      chain.l1.set(wallet.toLowerCase(), today);
      for (const [who, names] of l2) chain.l2.set(who.toLowerCase(), names);
      for (const [who, millions] of votes)
        chain.votes.set(who.toLowerCase(), BigInt(millions) * MILLION_ARB);
      renderPage(link);
      await waitFor(() => expect(regText("replaces")).toBe(notice));
    }
  );

  it("tells someone looking at a personal wallet's own pair that the wallet signs for itself", async () => {
    connect(BOB);
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    renderPage({ arbitrum: ALICE, ethereum: ALICE });
    expect(await findRegText("step1-wait")).toMatch(
      new RegExp(
        ` Until then, ${ALICE} can sign for itself\\. One signature covers every proposal that uses the same Arbitrum One snapshot\\.$`
      )
    );
    expect(regText("todo")).not.toContain("signing link");
  });
});

describe("EIP-7702 accounts", () => {
  /** EIP-7702 code delegates an account to a contract; the account still signs with its own key. */
  const DELEGATED = `0xef0100${"ab".repeat(20)}` as Hex;
  function delegate(
    who: Address,
    on: "both chains" | "Arbitrum One" | "Ethereum"
  ) {
    chain.code.set(who.toLowerCase(), on === "Ethereum" ? "0x" : DELEGATED);
    chain.ethereumCode.set(
      who.toLowerCase(),
      on === "Arbitrum One" ? "0x" : DELEGATED
    );
  }

  it.each(["both chains", "Arbitrum One", "Ethereum"] as const)(
    "opens an account with EIP-7702 code on %s on the same-wallet view",
    async (on) => {
      delegate(ALICE, on);
      renderPage();
      expect(await status()).toBe("same");
      expect(regText("pairing-summary")).toContain("Vote with the same wallet");
      expect(queryRegElement("step-arbitrum")).toBeNull();
      expect(queryRegElement("step-ethereum")).toBeNull();
      await openAdvanced();
      expectPair(ALICE, ALICE);
    }
  );

  it.each(["both chains", "Arbitrum One"] as const)(
    "waits for step 1's receipt from an account with EIP-7702 code on %s",
    async (on) => {
      delegate(ALICE, on);
      await submitArbitrumClaim();
      expectClaim(L2_MAPPING, VOTER, 42161);
      await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Arbitrum One");
      expect(screen.queryByTestId("tx-queued")).toBeNull();
    }
  );

  it.each(["both chains", "Arbitrum One"] as const)(
    "offers a signature per proposal to a source with EIP-7702 code on %s",
    async (on) => {
      delegate(ALICE, on);
      renderPage();
      await status();
      await type("l1-reg-l1-voter", VOTER);
      fireEvent.click(await findRegElement("handover-confirm"));
      fireEvent.click(await findRegElement("method-signature"));
      expect(queryRegElement("l2-submit")).toBeNull();
      expect(regText("signing-instructions")).toContain(
        "pairing link above only shares the setup"
      );
    }
  );

  it.each(["both chains", "Ethereum"] as const)(
    "waits for step 2's receipt from an account with EIP-7702 code on %s",
    async (on) => {
      delegate(VOTER, on);
      connect(VOTER);
      // Step 1 is done: ALICE names VOTER on Arbitrum One.
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await clickAction(await findRegElement("l1-submit"));
      expectClaim(L1_MAPPING, ALICE, 1);
      await waitFor(() => expect(stepState("ethereum")).toBe("done"));
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Ethereum");
      expect(screen.queryByTestId("tx-queued")).toBeNull();
      expect(chain.l1.get(VOTER.toLowerCase())).toBe(ALICE);
    }
  );
});
