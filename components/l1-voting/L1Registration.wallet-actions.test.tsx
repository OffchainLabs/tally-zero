// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getAddress, type Hex, HttpRequestError, zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  claimKey,
  readPending,
  savePending,
} from "@/components/l1-voting/vote/pending-step";
import { STORAGE_KEYS } from "@/config/storage-keys";
import * as receipts from "@/lib/l1-voting/sent-tx";

import {
  afterTiles,
  ALICE,
  barParts,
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
  mocks,
  openAdvanced,
  OTHER,
  queryRegElement,
  regElement,
  regText,
  renderPage,
  reopen,
  REPRICED_HASH,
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
  it.each(["altKey", "ctrlKey", "metaKey", "shiftKey"] as const)(
    "leaves an arrow key pressed with %s to the browser",
    async (modifier) => {
      suggestSources(ALICE, SAFE);
      renderPage();
      const own = await source(ALICE);
      await source(SAFE);
      own.focus();
      // fireEvent returns false when the page stopped the key.
      expect(
        fireEvent.keyDown(own, { key: "ArrowDown", [modifier]: true })
      ).toBe(true);
      expect(own.getAttribute("aria-checked")).toBe("true");
      expect(document.activeElement).toBe(own);
    }
  );

  it.each([
    ["a Safe", SAFE, [ALICE, BOB], "this Safe names"],
    ["a contract that isn't a Safe", SAFE, [], "this contract names"],
    ["a personal wallet", ALICE, null, null],
  ] as const)(
    "tells %s on Arbitrum One how to remove the Ethereum address it names, if it is a contract",
    async (_, wallet, owners, names) => {
      connect(wallet);
      if (owners) chain.owners.set(wallet.toLowerCase(), [...owners]);
      chain.l2.set(wallet.toLowerCase(), VOTER);
      renderPage();
      await openAdvanced();
      fireEvent.click(await findRegElement("l1-voter-change"));
      const form = regElement("l1-voter-input").closest("form")!;
      if (names)
        expect(form.textContent).toContain(
          `To remove the Ethereum address ${names}, enter ${zeroAddress}.`
        );
      else expect(form.textContent).not.toContain("To remove");
    }
  );

  it("lets a contract only on Ethereum change its voting wallet only once it has picked a source", async () => {
    const ETHEREUM_SAFE = getAddress(
      "0xe5afe0000000000000000000000000000000beef"
    );
    chain.ethereumCode.set(ETHEREUM_SAFE.toLowerCase(), "0x6080");
    chain.owners.set(ETHEREUM_SAFE.toLowerCase(), [ALICE, BOB]);
    connect(ETHEREUM_SAFE);
    renderPage();
    await openAdvanced();
    await screen.findByText(/^This contract only exists on Ethereum\./);
    // It has no voting power of its own that another wallet could vote with.
    expect(shown("l1-reg-l1-voter")).toBe(ETHEREUM_SAFE);
    expect(queryRegElement("l1-voter-change")).toBeNull();
    await type("l1-reg-delegate", SAFE);
    expect(await findRegElement("l1-voter-change")).toBeTruthy();
    expectPair(SAFE, ETHEREUM_SAFE);
  });

  it("doesn't tell a contract only on Ethereum that it votes on Arbitrum One", async () => {
    const ETHEREUM_SAFE = getAddress(
      "0xe5afe0000000000000000000000000000000beef"
    );
    chain.ethereumCode.set(ETHEREUM_SAFE.toLowerCase(), "0x6080");
    chain.owners.set(ETHEREUM_SAFE.toLowerCase(), [ALICE, BOB]);
    chain.l2.set(SAFE.toLowerCase(), ETHEREUM_SAFE);
    connect(ETHEREUM_SAFE);
    savePair(SAFE, ETHEREUM_SAFE);
    renderPage();
    await openAdvanced();
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · This contractNot deployed",
        "Ethereum · You vote with5M ARB",
      ])
    );
  });

  it.each([
    ["sources, for a wallet with a pairing", undefined, SAFE, OTHER],
    [
      "sources, for a pair from a link",
      { arbitrum: SAFE, ethereum: ALICE },
      SAFE,
      OTHER,
    ],
    ["voting wallets", { arbitrum: ALICE, ethereum: OTHER }, OTHER, VOTER],
  ] as const)(
    "keeps the list of %s that it opened itself open, with the focus on the picked row, while the new pair is read",
    async (list, link, from, to) => {
      const voting = list === "voting wallets";
      chain.l2.set(SAFE.toLowerCase(), ALICE);
      suggestSources(ALICE, SAFE, OTHER);
      if (voting) chain.l2.set(ALICE.toLowerCase(), VOTER);
      else if (!link) chain.l1.set(ALICE.toLowerCase(), SAFE);
      // The picked address's claim isn't read yet: its pair stays unread until this resolves.
      const gate = Promise.withResolvers<typeof zeroAddress>();
      (voting ? chain.l1 : chain.l2).set(to.toLowerCase(), gate.promise);
      renderPage(link);
      // The page opens Advanced itself. The button isn't pressed.
      const advanced = await findRegElement("advanced");
      const row = (a: string) =>
        document.querySelector<HTMLElement>(
          `[role="radio"][data-arbitrum="${a}"], [role="radio"][data-ethereum="${a}"]`
        );
      await waitFor(() => {
        expect(advanced.getAttribute("aria-expanded")).toBe("true");
        expect(row(from)?.getAttribute("aria-checked")).toBe("true");
        expect(row(to)).toBeTruthy();
      });

      // The picked row is the next one among the sources, and the one before among the wallets.
      const [pick, back] = voting
        ? ["ArrowUp", "ArrowDown"]
        : ["ArrowDown", "ArrowUp"];
      row(from)!.focus();
      fireEvent.keyDown(row(from)!, { key: pick });
      expect(advanced.getAttribute("aria-expanded")).toBe("true");
      expect(row(to)?.getAttribute("aria-checked")).toBe("true");
      expect(document.activeElement).toBe(row(to));
      expect(queryRegElement("status")).toBeNull();

      // The next arrow key still moves through the list.
      fireEvent.keyDown(row(to)!, { key: back });
      expect(document.activeElement).not.toBe(row(to));
      expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
      await act(async () => gate.resolve(zeroAddress));
    }
  );

  it("moves through a list with the arrow keys, and tabs into it once", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    const own = await source(VOTER);
    const safe = await source(SAFE);
    const tabStops = () =>
      [
        ...regElement("delegate").querySelectorAll<HTMLElement>(
          '[role="radio"]'
        ),
      ].map((r) => r.tabIndex);
    // Only the chosen row is in the tab order.
    await waitFor(() => expect(tabStops()).toEqual([0, -1, -1]));

    own.focus();
    fireEvent.keyDown(own, { key: "ArrowDown" });
    await waitFor(() => expect(safe.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(safe);
    expect(tabStops()).toEqual([-1, 0, -1]);

    fireEvent.keyDown(safe, { key: "ArrowUp" });
    await waitFor(() => expect(own.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(own);
  });

  it("keeps the focus in the list when an arrow key picks the row with an input", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    const own = await source(VOTER);
    const safe = await source(SAFE);
    const another = regElement("delegate-change");

    safe.focus();
    fireEvent.keyDown(safe, { key: "ArrowDown" });
    await waitFor(() =>
      expect(another.getAttribute("aria-checked")).toBe("true")
    );
    // The input opens under the row, and the next arrow key still moves through the list.
    expect(regElement("delegate-input")).toBeTruthy();
    expect(document.activeElement).toBe(another);
    fireEvent.keyDown(another, { key: "ArrowDown" });
    await waitFor(() => expect(own.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(own);

    // A click still puts the focus in the input.
    fireEvent.click(another);
    expect(document.activeElement).toBe(regElement("delegate-input"));
  });

  it("walks an EOA through naming a separate Ethereum address, then says which wallet does step 2", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    const submit = await step1Control("l1-reg-l2-submit");
    expect(regElement("step2-waits")).toBeTruthy();
    expect(queryRegElement("switch-ethereum")).toBeNull();
    await clickAction(submit);
    expectClaim(L2_MAPPING, VOTER, 42161);
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(regElement("l2-claim").getAttribute("data-names")).toBe(VOTER);
    // Step 1 done: step 2 now says which wallet does it.
    expect(regText("switch-ethereum")).toMatch(
      new RegExp(
        `Only ${VOTER} can send this, on Ethereum\\. If it's your wallet, switch to it\\.`,
        "i"
      )
    );
    // The pair is kept for the switch to the Ethereum wallet.
    expect(savedPair()).toEqual({ arbitrum: ALICE, ethereum: VOTER });
  });

  it("keeps a link's notice after the wallet switch when step 2's prompt is rejected", async () => {
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    const linked = { arbitrum: ALICE, ethereum: OTHER, fromLink: true };
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify(linked)
    );
    connect(OTHER);
    renderPage();
    await status();
    expect(await findRegElement("from-link")).toBeTruthy();
    let reject!: (error: unknown) => void;
    mocks.writeContractAsync.mockReturnValueOnce(
      new Promise((_, r) => (reject = r))
    );
    await clickAction(await findRegElement("l1-submit"));
    expect(queryRegElement("from-link")).toBeTruthy();
    await act(async () => {
      reject(Object.assign(new Error("User rejected"), { code: 4001 }));
    });
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(savedPair()).toEqual(linked);
  });

  it.each([
    [
      "Voting wallet",
      { arbitrum: ALICE, ethereum: OTHER },
      `[data-testid="l1-reg-voter"][data-ethereum="${OTHER}"]`,
    ],
    [
      "Voting power from",
      { arbitrum: SAFE, ethereum: ALICE },
      `[data-testid="l1-reg-source"][data-arbitrum="${SAFE}"]`,
    ],
  ])(
    "keeps a link's notice when the %s row already selected is clicked",
    async (_, link, selector) => {
      renderPage(link);
      await status();
      expect(await findRegElement("from-link")).toBeTruthy();
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(selector);
        expect(found?.getAttribute("aria-checked")).toBe("true");
        return found!;
      });
      fireEvent.click(row);
      await act(async () => {});
      expect(queryRegElement("from-link")).toBeTruthy();
      expect(savedPair()).toEqual({ ...link, fromLink: true });
    }
  );

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByText("Cancel"))],
    ["a reload", () => reopen()],
  ])(
    "puts back a link's pair and its notice on %s after Change on Voting wallet",
    async (_, back) => {
      connect(VOTER);
      const link = { arbitrum: SAFE, ethereum: VOTER };
      renderPage(link);
      expect(await status()).toBe("half");
      expect(await findRegElement("from-link")).toBeTruthy();
      fireEvent.click(regElement("l1-voter-change"));
      expect(queryRegElement("from-link")).toBeNull();
      back();
      expect(await status()).toBe("half");
      await waitFor(() => expectPair(SAFE, VOTER));
      expect(queryRegElement("from-link")).toBeTruthy();
      expect(savedPair()).toEqual({ ...link, fromLink: true });
    }
  );

  it("keeps a link's pair and its notice for the Safe through Connect the Safe", async () => {
    // A signer opens a link's pair after the wallet switch; the Safe hasn't named anyone.
    const linked = { arbitrum: SAFE, ethereum: ALICE, fromLink: true };
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify(linked)
    );
    renderPage();
    fireEvent.click(await findRegElement("safe-connect"));
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(savedPair()).toEqual(linked);

    // The Safe connects from Safe{Wallet}; the page remounts for it.
    cleanup();
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    await findRegElement("l1-voter");
    expectPair(SAFE, ALICE);
    expect(await findRegElement("from-link")).toBeTruthy();
  });

  it("doesn't show step 1's finished transaction under the button for a different Ethereum address", async () => {
    await submitArbitrumClaim();
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    await type("l1-reg-l1-voter", OTHER);
    await waitFor(() => expect(stepState("arbitrum")).not.toBe("done"));
    const step = regElement("step-arbitrum");
    expect(step.textContent).toMatch(/replaces it with/);
    expect(regText("l2-submit")).toMatch(/Name 0x\S+ as your Ethereum address/);
    expect(step.textContent).not.toMatch(/View transaction/);
  });

  it.each([
    ["holder", "Continue"],
    ["holder", "Enter"],
    ["voter", "Continue"],
    ["voter", "Enter"],
  ] as const)(
    "keeps the pair while a step's wallet prompt is open (%s, %s)",
    async (mode, how) => {
      let resolve!: (hash: Hex) => void;
      mocks.writeContractAsync.mockReturnValueOnce(
        new Promise((r) => (resolve = r))
      );
      const holder = mode === "holder";
      if (!holder) {
        chain.l2.set(ALICE.toLowerCase(), VOTER);
        connect(VOTER);
      }
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await status();
      // Open the input for the side this wallet picks, then press the step.
      const testId = holder ? "l1-reg-l1-voter" : "l1-reg-delegate";
      fireEvent.click(await screen.findByTestId(`${testId}-change`));
      await clickAction(
        holder
          ? await step1Control("l1-reg-l2-submit")
          : await findRegElement("l1-submit")
      );
      const input = screen.getByTestId(`${testId}-input`) as HTMLInputElement;
      fireEvent.change(input, { target: { value: holder ? OTHER : BOB } });
      const next = screen.getByTestId(`${testId}-continue`);
      expect((next as HTMLButtonElement).disabled).toBe(true);
      if (how === "Enter") fireEvent.submit(input.form!);
      else fireEvent.click(next);
      await act(async () => {});
      expect(shown(testId)).toBe(holder ? VOTER : ALICE);

      await act(async () => resolve(SENT_HASH));
      await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
      if (holder) expectClaim(L2_MAPPING, VOTER, 42161);
      else expectClaim(L1_MAPPING, ALICE, 1);
      expect(shown(testId)).toBe(holder ? VOTER : ALICE);
    }
  );

  // The first vote decides which claim a proposal uses, whatever the wallet's kind and its change.
  it.each(
    (
      [
        ["an EOA", ALICE],
        ["a Safe", SAFE],
      ] as const
    ).flatMap(([kind, wallet]) =>
      (
        [
          ["replaces", OTHER],
          ["removes", zeroAddress],
          ["names itself in place of", wallet],
        ] as const
      ).map(([does, ethereum]) => [kind, does, wallet, ethereum] as const)
    )
  )(
    "tells %s that %s its Ethereum address which votes that address keeps",
    async (_, does, wallet, ethereum) => {
      connect(wallet);
      chain.l2.set(wallet.toLowerCase(), VOTER);
      renderPage({ arbitrum: wallet, ethereum });
      expect(await findRegText("arbitrum-replaces")).toBe(
        `On Arbitrum One, Connected wallet names ${VOTER} today. ${
          does === "removes"
            ? "This step removes it."
            : `This step replaces it with ${ethereum}.`
        } ${VOTER} can still vote with your voting power on proposals whose first vote comes before Ethereum confirms the change. Switching back takes about 7 days.`
      );
      // The line above the notice gives no second rule for the same thing.
      const wait = regText("step1-wait");
      expect(wait).not.toMatch(/still vote|existing registration|won't count/);
      expect(wait).not.toContain(zeroAddress);
      if (does === "removes")
        expect(wait.trim()).toBe(
          "Confirmation on Ethereum usually takes 7 days, up to 14 days if delayed."
        );
    }
  );

  it("tells another wallet what the Arbitrum One side names, not what its step 1 would replace", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await findRegElement("safe-handoff");
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(queryRegElement("arbitrum-replace-confirm")).toBeNull();
    expect(regText("arbitrum-names-other")).toMatch(
      /^On Arbitrum One, 0x\S+ names 0x\S+ as its Ethereum address, not 0x\S+\. Only 0x\S+ can change that\.$/
    );
    expect(regText("arbitrum-names-other")).toContain(VOTER.slice(-4));
  });

  it("prints in full the Arbitrum One address step 2's button names", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    expect((await findRegElement("l1-submit")).textContent).toMatch(
      new RegExp(`^Name ${SAFE} as the voting power source`)
    );
  });

  it("prints in full the address a contract this page can't drive has to name", async () => {
    const contract = getAddress("0xc0de00000000000000000000000000000000c0de");
    chain.code.set(contract.toLowerCase(), "0x6080");
    connect(VOTER);
    renderPage({ arbitrum: contract, ethereum: OTHER });
    await waitFor(() =>
      expect(regText("todo")).toContain(
        `Have it call DelegateMapping.claim(${OTHER}) at ${L2_MAPPING} on Arbitrum One.`
      )
    );
    // Who sends it follows the address format, here full.
    expect(regText("tx-details")).toContain(`sent by ${contract}`);
    // A claim sent from outside this page needs the contract to call, on each chain.
    const details = regElement("tx-details");
    expect(details.textContent).toBe(
      `Transaction detailsclaim(${OTHER}) on the delegate mapping at ${L2_MAPPING} on Arbitrum One, sent by ${contract}claim(${contract}) on the delegate mapping at ${L1_MAPPING} on Ethereum`
    );
    expect(
      [L2_MAPPING, L1_MAPPING].map((mapping) =>
        within(details)
          .getByRole("link", { name: mapping })
          .getAttribute("href")
      )
    ).toEqual([
      `https://arbiscan.io/address/${L2_MAPPING}`,
      `https://etherscan.io/address/${L1_MAPPING}`,
    ]);
  });

  it("explains that a required Ethereum claim can wait until the first vote", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    await waitFor(() => expect(stepState("ethereum")).toBe("now"));
    expect(stepState("arbitrum")).toBe("done");
    const row = regElement("step-ethereum");
    expect(row.textContent).toContain("Can wait until this wallet votes");
    expect(row.textContent).toContain("required before voting or proposing");
    // The vote panel starts from the wallet's own voting power: the source has to be chosen there.
    expect(regText("claim-can-wait")).toMatch(
      new RegExp(
        `^This one-time claim is required before voting or proposing\\. To make it later, Connected wallet chooses ${SAFE} as the voting power source in the vote panel, which asks it to confirm this claim before voting\\.`
      )
    );
    expect(row.textContent).not.toContain("Optional");
    expect(row.querySelector("span")!.textContent).toBe("2");
    expect(
      within(row)
        .getByTestId("l1-reg-claim-can-wait-why")
        .getAttribute("aria-label")
    ).toBe("Why the Ethereum claim can wait");
  });

  it.each([
    ["the holder", ALICE],
    ["a third wallet", BOB],
  ])(
    "says the Ethereum wallet, not %s, is prompted when it first votes",
    async (_, wallet) => {
      connect(wallet);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await waitFor(() =>
        expect(queryRegElement("claim-can-wait")).toBeTruthy()
      );
      const row = regElement("step-ethereum");
      expect(row.textContent).toContain(
        "Can wait until the Ethereum wallet votes"
      );
      expect(row.textContent).not.toContain("this wallet votes");
      fireEvent.click(regElement("claim-can-wait-why"));
      const why = (await findRegElement("claim-can-wait-why-content"))
        .textContent;
      expect(why).toContain(
        "If it waits, it chooses that source in the vote panel, which asks it to confirm this transaction before voting."
      );
      expect(why).not.toMatch(/\byou(r)?\b/i);
    }
  );

  it("says the address, not this wallet, votes with its own voting power when the same-address pair isn't this wallet", async () => {
    renderPage({ arbitrum: OTHER, ethereum: OTHER });
    expect(await status()).toBe("same");
    expect(regText("nothing")).toBe(
      "This address can sign for the snapshot and confirm its one-time Ethereum claim at its first vote."
    );
  });

  it("prints the addresses in After this as the address format says", async () => {
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        `Arbitrum One · ${SAFE} votes with5M ARB`,
        `Ethereum · ${OTHER} votes with5M ARB`,
      ])
    );

    cleanup();
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    await waitFor(() =>
      expect(barParts()).toContainEqual([
        "theirs",
        `${SAFE}'s voting power: 5M ARB`,
      ])
    );
  });

  it("doesn't call the wallet's voting power unused while the address it names on Arbitrum One can vote with it", async () => {
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("paired");
    expect(await findRegText("after-also-votes")).toBe(
      `On Arbitrum One this wallet still names ${OTHER}, which can vote on Ethereum with your voting power (5M ARB).`
    );
    expect(barParts()).toEqual([["theirs", `${SAFE}'s voting power: 5M ARB`]]);
    expect(regText("after")).not.toMatch(/not used/i);
  });

  it("doesn't guess what a connected Safe votes with while its code can't be read", async () => {
    connect(SAFE);
    // Only the Safe's code read fails.
    const read = chain.code.get.bind(chain.code);
    const failCode = vi
      .spyOn(chain.code, "get")
      .mockImplementation((key: string) => {
        if (key === SAFE.toLowerCase()) throw new Error("RPC rate limited");
        return read(key);
      });
    try {
      renderPage({ arbitrum: SAFE, ethereum: OTHER });
      expect(await findRegText("pairing-error")).toMatch(/rate limited/);
      expect(queryRegElement("today")).toBeNull();
      // Neither "This wallet itself" nor "None yet": both depend on the code.
      expect(voters().map((v) => v.ethereum)).toEqual([OTHER]);
    } finally {
      failCode.mockRestore();
    }
  });

  it("pairs a Safe on both chains with its own address from a link, each step from a session on that step's chain", async () => {
    // SAFE has code on both chains: the fake's code is the same on each unless set apart.
    connect(SAFE);
    // From the vote panel, the Safe is connected on Ethereum.
    mocks.walletChainId = 1;
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    await openAdvanced();
    expect(await status()).toBe("half");
    expect(regText("from-link")).toMatch(/^This pair came from a link\./);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(voters()).toEqual([
      {
        ethereum: "",
        checked: false,
        text: "None yetCurrentIts voting power isn't used on Ethereum.",
      },
      { ethereum: SAFE, checked: true, text: "This address on Ethereum" },
    ]);
    expect(queryRegElement("nothing")).toBeNull();
    expectSteps("now", "later");
    expect(regText("step-arbitrum")).toMatch(
      /^1On Arbitrum One, this address names itself as its Ethereum address/
    );
    expect(regText("step-arbitrum")).toMatch(
      /Even at the same address, the Arbitrum One registration must be confirmed before the voting power can be used on Ethereum\./
    );
    expect(regText("step-ethereum")).toMatch(
      /^2On Ethereum, this address names itself as its Arbitrum One address/
    );
    expect(regText("step2-waits")).toBe("Available after the step above.");
    expect(regText("switch-arbitrum")).toBe(
      "Next: connect this address on Arbitrum One.Switch wallet"
    );
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(queryRegElement("handover-check")).toBeNull();

    // Step 1 from a Safe{Wallet} session on Arbitrum One.
    cleanup();
    mocks.params = new URLSearchParams();
    mocks.walletChainId = 42161;
    renderPage();
    expect(await status()).toBe("half");
    expect(regText("from-link")).toMatch(/^This pair came from a link\./);
    expect(regText("handover-address")).toBe(SAFE);
    const step1 = await step1Control("l1-reg-l2-submit");
    expect(step1.textContent).toContain(
      `Name ${SAFE} as your Ethereum address`
    );
    await clickAction(step1);
    expectClaim(L2_MAPPING, SAFE, 42161);
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(stepState("ethereum")).toBe("now");
    expect(regText("switch-ethereum")).toBe(
      "Next: connect this address on Ethereum.Switch wallet"
    );
    expect(queryRegElement("l1-submit")).toBeNull();

    // Step 2 from a session on Ethereum.
    cleanup();
    mocks.walletChainId = 1;
    renderPage();
    const step2 = await findRegElement("l1-submit");
    expect(step2.textContent).toContain(
      `Name ${SAFE} as the voting power source`
    );
    await clickAction(step2);
    expectClaim(L1_MAPPING, SAFE, 1);
    await waitFor(() =>
      expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.")
    );
    expect(await status()).toBe("paired");
  });

  it.each(["types", "picks"])(
    "pairs a Safe on both chains with its own address when it %s that address as its voting wallet",
    async (how) => {
      connect(SAFE);
      renderPage();
      await openAdvanced();
      // It still opens with the Ethereum side to choose.
      await waitFor(() =>
        expect(voters().map((v) => v.ethereum)).toEqual(["", SAFE])
      );
      expect(voters()[0]).toMatchObject({ checked: true });
      expect(voters()[1]).toMatchObject({
        checked: false,
        text: "This address on Ethereum",
      });
      expect(queryRegElement("steps")).toBeNull();

      if (how === "types") await type("l1-reg-l1-voter", SAFE);
      else
        fireEvent.click(
          document.querySelector<HTMLElement>(
            `[data-testid="l1-reg-voter"][data-ethereum="${SAFE}"]`
          )!
        );
      expect(await status()).toBe("half");
      expect(voters()[1]).toMatchObject({ ethereum: SAFE, checked: true });
      expectSteps("now", "later");
      // Kept for the Safe{Wallet} session on the other chain.
      expect(savedPair()).toEqual({ arbitrum: SAFE, ethereum: SAFE });
    }
  );

  it.each([
    ["both chains", SAFE],
    ["Arbitrum One only", VOTER],
  ])(
    "opens a contract on %s that picked its own voting power on the pair it can finish",
    async (deployed, voter) => {
      connect(SAFE);
      if (voter === VOTER) chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      renderPage({ arbitrum: OTHER, ethereum: SAFE });
      fireEvent.click(await source(SAFE));
      await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
      // It connects on the other network for the next step.
      reopen();
      await openAdvanced();
      await waitFor(() => expectPair(SAFE, voter));
    }
  );

  it("reads a Safe on both chains that names itself on each as paired", async () => {
    connect(SAFE);
    chain.l2.set(SAFE.toLowerCase(), SAFE);
    chain.l1.set(SAFE.toLowerCase(), SAFE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("paired");
    expect(voters()).toEqual([
      {
        ethereum: SAFE,
        checked: true,
        text: "This address on EthereumCurrent",
      },
    ]);
    expectSteps("done", "done");
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");
  });

  it("asks a Safe on both chains to connect on a step's chain for a pair with another address", async () => {
    connect(SAFE);
    // On Ethereum, with step 1 its own Arbitrum One claim.
    mocks.walletChainId = 1;
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    expect(await status()).toBe("half");
    await openAdvanced();
    expect(await findRegText("switch-arbitrum")).toBe(
      "Next: connect this address on Arbitrum One.Switch wallet"
    );
    expect(queryRegElement("l2-submit")).toBeNull();

    // On Arbitrum One, with step 2 its own Ethereum claim.
    cleanup();
    sessionStorage.clear();
    mocks.walletChainId = 42161;
    chain.l2.set(OTHER.toLowerCase(), SAFE);
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await openAdvanced();
    await waitFor(() => expectSteps("done", "now"));
    expect(await findRegText("switch-ethereum")).toBe(
      "Next: connect this address on Ethereum.Switch wallet"
    );
    expect(queryRegElement("l1-submit")).toBeNull();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("doesn't ask a Safe that names itself on both chains to make its Ethereum claim", async () => {
    const both =
      "TodayThis contract names itself on Arbitrum One and on Ethereum. It votes on Ethereum with its own voting power (5M ARB) only on proposals whose first vote comes after Ethereum confirms its Arbitrum One claim.";
    connect(SAFE);
    mocks.walletChainId = 1;
    chain.l2.set(SAFE.toLowerCase(), SAFE);
    chain.l1.set(SAFE.toLowerCase(), SAFE);
    renderPage();
    expect(await status()).toBe("paired");
    await openAdvanced();
    fireEvent.click(await findRegElement("change-source"));
    await waitFor(() => expect(todayText()).toBe(both));
    expect(regElement("today").className).toContain("bg-muted/40");

    // The same from a link naming another source.
    cleanup();
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await waitFor(() => expect(todayText()).toBe(both));

    // Naming itself on Arbitrum One only, the Ethereum claim is still to make.
    cleanup();
    chain.l1.clear();
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis contract names itself on Arbitrum One. Confirm the Ethereum claim before voting."
      )
    );
  });

  it("says what a Safe on both chains that doesn't name itself on Arbitrum One votes with today", async () => {
    connect(SAFE);
    savePair(SAFE, SAFE);
    renderPage();
    await openAdvanced();
    fireEvent.click(await findRegElement("change-source"));
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayOn Arbitrum One this contract names no Ethereum address, so its own voting power isn't used on Ethereum yet."
      )
    );
    const own = await source(SAFE);
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(own.textContent).toBe(
      "Your own voting powerCurrentDoesn't count today: a contract can't sign for itself, and this one doesn't name itself on Arbitrum One.5M ARB"
    );

    // Naming another address on Arbitrum One, opening a link with another source.
    cleanup();
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await waitFor(() =>
      expect(todayText()).toBe(
        `TodayOn Arbitrum One this contract names ${VOTER} as its Ethereum address, so it can't vote on Ethereum with its own voting power.`
      )
    );
    expect((await source(SAFE)).textContent).toContain(
      "Doesn't count today: a contract can't sign for itself"
    );
  });

  it("doesn't ask a Safe only on Ethereum to choose the source it has chosen", async () => {
    const ETHEREUM_SAFE = getAddress(
      "0xe5afe0000000000000000000000000000000beef"
    );
    chain.ethereumCode.set(ETHEREUM_SAFE.toLowerCase(), "0x6080");
    chain.owners.set(ETHEREUM_SAFE.toLowerCase(), [ALICE, BOB]);
    chain.l2.set(SAFE.toLowerCase(), ETHEREUM_SAFE);
    suggestSources(ETHEREUM_SAFE, SAFE);
    connect(ETHEREUM_SAFE);
    savePair(SAFE, ETHEREUM_SAFE);
    renderPage();
    await openAdvanced();
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis contract is only deployed on Ethereum, so it can't vote with its own voting power."
      )
    );
    expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
    expectSteps("done", "now");
  });

  it("tells a contract only on Arbitrum One, as the voting wallet, that it can't vote on Ethereum", async () => {
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    connect(SAFE);
    mocks.walletChainId = 42161;
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await waitFor(() =>
      expect(todayText()).toBe(
        `TodayThis contract is only deployed on Arbitrum One, so it can't vote on Ethereum. On Arbitrum One it names ${VOTER}.`
      )
    );
    expect((await source(SAFE)).textContent).toContain(
      "Doesn't count today: this contract is only deployed on Arbitrum One, so it can't vote on Ethereum."
    );

    cleanup();
    chain.l2.delete(SAFE.toLowerCase());
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis contract is only deployed on Arbitrum One, so it can't vote on Ethereum."
      )
    );
  });

  it("links the mined replacement after speeding up step 1", async () => {
    mocks.replaced = "repriced";
    mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    await submitArbitrumClaim();
    const link = await within(regElement("step-arbitrum")).findByText(
      /View transaction/
    );
    const href = link.closest("a")!.getAttribute("href");
    expect(href).toContain(REPRICED_HASH);
    expect(href).not.toContain(SENT_HASH);
  });

  it("keeps waiting on step 1's transaction after a receipt wait times out", async () => {
    mocks.receiptTimeouts = 1;
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Arbitrum One")
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    const link = within(regElement("step-arbitrum")).getByText(
      /View transaction/
    );
    expect(link.closest("a")!.getAttribute("href")).toContain(SENT_HASH);
  });

  it("rechecks a broadcast hash after an inconclusive receipt error, including after a reload", async () => {
    const wait = vi
      .spyOn(receipts, "waitForSentTx")
      .mockRejectedValueOnce(
        new HttpRequestError({ url: "https://rpc.example", status: 429 })
      );
    try {
      mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
      await submitArbitrumClaim();
      const slot = claimKey(42161, L2_MAPPING, ALICE);
      expect(readPending(slot)?.hash).toBe(SENT_HASH);
      expect(regText("l2-submit")).toBe("Check transaction");
      cleanup();
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      const check = await step1Control("l1-reg-l2-submit");
      expect(check.textContent).toBe("Check transaction");
      await clickAction(check);
      expect(wait.mock.calls.map(([, hash]) => hash)).toEqual([
        SENT_HASH,
        SENT_HASH,
      ]);
      expect(readPending(slot)).toBeNull();
      expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    } finally {
      wait.mockRestore();
    }
  });

  it("holds a receipt that arrives after navigating to another pairing", async () => {
    const gate = Promise.withResolvers<void>();
    const original = receipts.waitForSentTx;
    const wait = vi
      .spyOn(receipts, "waitForSentTx")
      .mockImplementationOnce(async (...args) => {
        await gate.promise;
        return original(...args);
      });
    try {
      mocks.writeContractAsync.mockResolvedValueOnce(SENT_HASH);
      await submitArbitrumClaim();
      expect(wait).toHaveBeenCalledOnce();
      cleanup();
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      const submit = await step1Control("l1-reg-l2-submit");
      expect(submit.textContent).toBe("Check transaction");
      await act(async () => gate.resolve());
      await waitFor(() =>
        expect(submit.textContent).toContain("previous claim")
      );
      await clickAction(submit);
      expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    } finally {
      wait.mockRestore();
    }
  });

  it("retires a pending personal-wallet claim when the chain shows its target", async () => {
    const slot = claimKey(42161, L2_MAPPING, ALICE);
    savePending(slot, {
      kind: "claim",
      delegate: VOTER,
      hash: SENT_HASH,
      queued: false,
      support: 1,
    });
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage({ arbitrum: ALICE, ethereum: VOTER });
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(readPending(slot)).toBeNull();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it.each([VOTER, SAFE])(
    "recovers an Ethereum claim submitted from voting by %s",
    async (account) => {
      const slot = claimKey(1, L1_MAPPING, account);
      savePending(slot, {
        kind: "claim",
        queued: account === SAFE,
        delegate: OTHER,
        hash: SENT_HASH,
        support: 1,
        proposal: "7",
      });
      connect(account);
      chain.l2.set(OTHER.toLowerCase(), account);
      renderPage({ arbitrum: OTHER, ethereum: account });
      const action = await findRegElement("l1-submit");
      if (account === SAFE) {
        expect((action as HTMLButtonElement).disabled).toBe(true);
        await clickAction(action);
        expect(readPending(slot)?.hash).toBe(SENT_HASH);
        await clickAction(
          screen.getByRole("button", { name: /checked the queue/ })
        );
      } else {
        expect(action.textContent).toBe("Check transaction");
        await clickAction(action);
        expect(regText("l1-submit")).toContain("Confirmed");
      }
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
      expect(readPending(slot)).toBeNull();
    }
  );

  it.each([
    ["l2-submit", ALICE, VOTER, 42161, L2_MAPPING],
    ["l1-submit", VOTER, ALICE, 1, L1_MAPPING],
  ] as const)(
    "offers %s again once the user says its earlier claim was dropped",
    async (button, account, delegate, chainId, mapping) => {
      const slot = claimKey(chainId, mapping, account);
      savePending(slot, {
        kind: "claim",
        queued: false,
        delegate,
        hash: SENT_HASH,
        support: 1,
      });
      connect(account);
      if (account === VOTER) chain.l2.set(ALICE.toLowerCase(), VOTER);
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      const action = (await findRegElement(button)) as HTMLButtonElement;
      expect(action.textContent).toBe("Check transaction");
      // Step 1's box is not ticked. A check only reads, so it doesn't wait for the tick.
      expect(action.disabled).toBe(false);
      expect(screen.getByText(/could create a duplicate/)).toBeTruthy();
      await clickAction(
        screen.getByText("I verified it was cancelled or dropped")
      );
      expect(readPending(slot)).toBeNull();
      expect(action.textContent).toContain(`Name ${delegate}`);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    }
  );

  it("names a queued removal as one while another pair is on screen", async () => {
    connect(SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    savePending(claimKey(42161, L2_MAPPING, SAFE), {
      kind: "claim",
      queued: true,
      delegate: zeroAddress,
      hash: SAFE_TX_HASH,
      support: 1,
    });
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await screen.findByText(/Open the queue/);
    expect(regText("step-arbitrum")).toContain(
      "Earlier removal on Arbitrum One."
    );
    expect(regText("step-arbitrum")).not.toContain(zeroAddress);
    // It would not finish the step on screen.
    expect(screen.getByTestId("tx-queued").textContent).toBe(
      "In the Safe's queue. Its signers check and sign it in Safe{Wallet}, then one of them executes it. Open the queue in Safe{Wallet}"
    );
  });

  it("holds the pair and every other control while step 1's wallet prompt is open", async () => {
    // ALICE names VOTER today; a link pairs her with OTHER instead.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    let resolve!: (hash: Hex) => void;
    mocks.writeContractAsync.mockReturnValueOnce(
      new Promise((r) => (resolve = r))
    );
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    const submit = (await step1Control(
      "l1-reg-l2-submit"
    )) as HTMLButtonElement;
    const radios = () => screen.getAllByRole<HTMLButtonElement>("radio");
    expect(radios().some((r) => r.disabled)).toBe(false);

    await clickAction(submit);
    expectClaim(L2_MAPPING, OTHER, 42161);
    expect(submit.textContent).toBe("Confirm in your wallet…");
    expect(submit.disabled).toBe(true);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect((regElement("handover-confirm") as HTMLInputElement).disabled).toBe(
      true
    );
    expect((regElement("from-link-own") as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(
      document.querySelector(
        `[data-testid="l1-reg-voter"][data-ethereum="${VOTER}"]`
      )!
    );
    await act(async () => {});
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);

    await act(async () => resolve(SENT_HASH));
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Arbitrum One")
    );
    expect(radios().some((r) => r.disabled)).toBe(false);
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
  });

  it("doesn't toast when the wallet prompt is rejected, and offers step 1 again", async () => {
    mocks.writeContractAsync.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), { code: 4001 })
    );
    await submitArbitrumClaim();
    const submit = regElement("l2-submit") as HTMLButtonElement;
    await waitFor(() =>
      expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`)
    );
    expect(submit.disabled).toBe(false);
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("doesn't count step 1 as done when its transaction reverts", async () => {
    mocks.reverted = true;
    // A reverted claim changes nothing on chain.
    mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Transaction failed on chain",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(stepState("arbitrum")).toBe("now");
    expect(regText("step-arbitrum")).not.toMatch(/View transaction/);
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(false);
  });

  it("doesn't print the RPC address or the request in a failed step's toast", async () => {
    mocks.writeContractAsync.mockRejectedValueOnce(
      new HttpRequestError({
        url: "https://my-node.example/v1/SECRET_TOKEN",
        status: 429,
        body: { method: "eth_sendRawTransaction", params: ["0x1234"] },
      })
    );
    await submitArbitrumClaim();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledOnce());
    const [text, options] = mocks.toastError.mock.calls[0]!;
    expect(text).toMatch(/^HTTP request failed\./);
    expect(text).not.toMatch(/SECRET_TOKEN|my-node|Request body|viem@/);
    expect(options).toEqual({ id: "l1-registration" });
  });

  it("doesn't count step 1 as done when the wallet cancelled the transaction", async () => {
    // The cancel mines a transfer in its place, so the claim never lands.
    mocks.replaced = "cancelled";
    mocks.writeContractAsync.mockResolvedValue(`0x${"cd".repeat(32)}`);
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The transaction was cancelled in your wallet.",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(regText("step-arbitrum")).not.toMatch(/View transaction/);
  });

  // The wallet may change account during the network switch; the claim stays with this one.
  it.each([
    ["step 1 on Arbitrum One", ALICE, submitArbitrumClaim],
    [
      "step 2 on Ethereum",
      OTHER,
      async () => {
        chain.l2.set(ALICE.toLowerCase(), OTHER);
        savePair(ALICE, OTHER);
        connect(OTHER);
        renderPage();
        await clickAction(await findRegElement("l1-submit"));
      },
    ],
  ])("sends %s from the connected account", async (_, wallet, send) => {
    await send();
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({ account: wallet, functionName: "claim" })
    );
  });

  it("checks a pending step 1 claim without the confirmations a send needs", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    const slot = claimKey(42161, L2_MAPPING, ALICE);
    savePending(slot, {
      kind: "claim",
      queued: false,
      delegate: OTHER,
      hash: SENT_HASH,
      support: 1,
    });
    // The claim being checked reverted.
    mocks.reverted = true;
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    const check = (await findRegElement("l2-submit")) as HTMLButtonElement;
    expect(check.textContent).toBe("Check transaction");
    expect(queryRegElement("arbitrum-replace-confirm")).toBeTruthy();
    const tick = regElement("handover-confirm") as HTMLInputElement;
    expect(tick.checked).toBe(false);
    expect(check.disabled).toBe(false);
    await clickAction(check);
    await waitFor(() => expect(readPending(slot)).toBeNull());
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();

    // The same button would now send, so it waits for both again.
    const send = regElement("l2-submit") as HTMLButtonElement;
    expect(send.textContent).toContain(`Name ${OTHER}`);
    expect(send.disabled).toBe(true);
    fireEvent.click(regElement("arbitrum-replace-confirm"));
    expect(send.disabled).toBe(true);
    fireEvent.click(regElement("handover-confirm"));
    expect(send.disabled).toBe(false);
  });

  it.each([
    ["another Ethereum address", VOTER],
    ["its own address on Ethereum", SAFE],
  ])(
    "tells a Safe that names %s what step 1 has to be in time for",
    async (_, ethereum) => {
      connect(SAFE);
      renderPage({ arbitrum: SAFE, ethereum });
      const wait = await findRegText("step1-wait");
      expect(wait).toMatch(
        / This step counts for a proposal only if Ethereum confirms it before the first vote\. Within 3 days of the proposal's creation is safe\.$/
      );
      expect(wait).not.toContain("snapshot");
    }
  );

  it.each([
    [
      "a Safe",
      SAFE,
      "Ethereum transaction, sent to the Safe's queue in Safe{Wallet}",
    ],
    ["a personal wallet", VOTER, "Ethereum transaction"],
  ])(
    "tells %s on Ethereum where step 2's transaction goes",
    async (_, wallet, note) => {
      connect(wallet);
      mocks.walletChainId = 1;
      chain.l2.set(OTHER.toLowerCase(), wallet);
      renderPage({ arbitrum: OTHER, ethereum: wallet });
      const send = await findRegElement("l1-submit");
      await waitFor(() =>
        expect(send.parentElement!.textContent).toBe(
          `Name ${OTHER} as the voting power source${note}`
        )
      );
    }
  );

  // Each of these lines asked for an address that is already on screen.
  it.each([
    [
      "a Safe paired with its own address to choose itself in the vote panel",
      "claim-can-wait",
      /^This one-time claim is required before voting or proposing\. The vote panel asks for it before voting\. $/,
      () => {
        connect(SAFE);
        chain.l2.set(SAFE.toLowerCase(), SAFE);
        renderPage({ arbitrum: SAFE, ethereum: SAFE });
      },
    ],
    [
      "a Safe only on Ethereum for both addresses",
      "nothing",
      /^Nothing to do yet\. Choose the Arbitrum One address above\.$/,
      () => {
        chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
        chain.owners.set(OTHER.toLowerCase(), [BOB]);
        connect(OTHER);
        renderPage();
      },
    ],
    [
      "a wallet that changes its voting wallet for both addresses",
      "nothing",
      /^Nothing to do yet\. Choose the Ethereum address above\.$/,
      async () => {
        connect(VOTER);
        chain.l1.set(VOTER.toLowerCase(), SAFE);
        chain.l2.set(SAFE.toLowerCase(), VOTER);
        renderPage();
        await openAdvanced();
        fireEvent.click(await findRegElement("l1-voter-change"));
      },
    ],
    [
      "an Ethereum Safe to choose the Arbitrum One Safe that is shown",
      "pairing-summary",
      /^Pair these Safes(?!.*Choose).*days\.Share the pairing link with the Arbitrum One Safe’s signers\.Arbitrum One/,
      () => {
        chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
        chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
        chain.owners.set(OTHER.toLowerCase(), [BOB]);
        connect(OTHER);
        mocks.walletChainId = 1;
        renderPage({ arbitrum: SAFE, ethereum: OTHER });
      },
    ],
  ])("doesn't ask %s", async (_, testId, text, open) => {
    await open();
    await waitFor(() => expect(regText(testId)).toMatch(text));
  });

  it.each([
    ["step 1", "arbitrum", 42161, L2_MAPPING, "arb1", "Arbitrum One"],
    ["step 2", "ethereum", 1, L1_MAPPING, "eth", "Ethereum"],
  ] as const)(
    "tells a Safe connected on the other network that %s waits in its queue",
    async (_, side, chainId, mapping, prefix, name) => {
      connect(SAFE);
      if (side === "ethereum") chain.l2.set(SAFE.toLowerCase(), SAFE);
      savePending(claimKey(chainId, mapping, SAFE), {
        kind: "claim",
        queued: true,
        delegate: SAFE,
        hash: SAFE_TX_HASH,
        support: 1,
      });
      mocks.walletChainId = side === "arbitrum" ? 1 : 42161;
      renderPage({ arbitrum: SAFE, ethereum: SAFE });
      const line = await findRegElement(`switch-${side}`);
      await waitFor(() =>
        expect(line.textContent).toBe(
          `In the Safe's queue on ${name}. Its signers still have to sign and execute it. Open the queue in Safe{Wallet}Switch wallet`
        )
      );
      expect(within(line).getByRole("link").getAttribute("href")).toBe(
        `https://app.safe.global/transactions/queue?safe=${prefix}:${SAFE}`
      );
    }
  );
});
