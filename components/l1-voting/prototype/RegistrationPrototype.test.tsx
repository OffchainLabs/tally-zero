// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NAMED_THIS_WALLET } from "@/components/l1-voting/registration/use-pairing-draft";
import { claimKey } from "@/components/l1-voting/vote/pending-step";
import { STORAGE_KEYS } from "@/config/storage-keys";

import { RegistrationPrototype } from "./RegistrationPrototype";
import { PROTOTYPE_DEPLOYMENT } from "./fake-chain";
import {
  ADVANCED_STATES,
  ETHEREUM_SAFE,
  OTHER,
  SAFE,
  SAFE_BOTH,
  SAFE_STAGES,
  STATES,
  VOTER,
  WALLET,
} from "./states";

/**
 * The prototype runs the real page on real wagmi and React Query, over its fake chains. Only the
 * app's surroundings are faked: the URL (with a router whose replace changes it), the AppKit modal
 * and toasts.
 */
const url = vi.hoisted(() => {
  let params = new URLSearchParams();
  const listeners = new Set<() => void>();
  return {
    params: () => params,
    replace: vi.fn((href: string) => {
      const next = new URLSearchParams(href.split("?")[1] ?? "");
      if (next.toString() === params.toString()) return;
      params = next;
      listeners.forEach((l) => l());
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
const toastError = vi.hoisted(() => vi.fn());
const openWallet = vi.hoisted(() => vi.fn());

vi.mock("@/env", () => ({ env: {} }));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: openWallet }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: toastError, dismiss: vi.fn() },
}));
vi.mock("next/navigation", () => {
  const router = { replace: url.replace };
  return {
    useRouter: () => router,
    usePathname: () => "/dev/l1-registration-prototype",
    useSearchParams: () =>
      useSyncExternalStore(url.subscribe, url.params, url.params),
  };
});

const reg = (id: string) => screen.queryByTestId(`l1-reg-${id}`);
const status = () => reg("status")?.getAttribute("data-status");
const step = (chain: string) =>
  reg(`step-${chain}`)?.getAttribute("data-state");
const voter = (ethereum: string) =>
  document
    .querySelector(`[data-testid="l1-reg-voter"][data-ethereum="${ethereum}"]`)
    ?.getAttribute("aria-checked");

/** What makes each state that state. */
const pins: Record<string, () => void> = {
  nobody: () => expect(status()).toBe("same"),
  "named-by-safe": () => {
    expect(status()).toBe("same");
    expect(reg("advanced")?.getAttribute("aria-expanded")).toBe("false");
    expect(reg("named-by-note")).toBeNull();
  },
  paired: () => {
    expect(status()).toBe("paired");
    expect(reg("nothing")).toBeTruthy();
  },
  // The wallet named the address on Ethereum, which doesn't make that address the wallet's: the
  // page says what it names on Arbitrum One and offers no replacement.
  "not-named-back": () => {
    expect([status(), reg("status")?.textContent]).toEqual([
      "broken",
      "Not named back",
    ]);
    expect(reg("arbitrum-names-other")).toBeTruthy();
    expect(reg("arbitrum-replaces")).toBeNull();
  },
  signing: () => {
    expect([status(), reg("status")?.textContent]).toEqual([
      "signing",
      "Signature for each new snapshot",
    ]);
    expect(reg("signing-instructions")?.textContent).toContain(
      "every proposal"
    );
    expect(reg("step-arbitrum")).toBeNull();
    expect(step("ethereum")).toBe("done");
  },
  "names-voter": () => {
    expect([status(), voter(VOTER), voter(WALLET)]).toEqual([
      "half",
      "true",
      "false",
    ]);
  },
  "safe-nobody": () => {
    expect(reg("safe-setup")).toBeTruthy();
    expect(reg("safe-timing")).toBeTruthy();
    expect(reg("steps")).toBeNull();
  },
  "safe-waiting": () => {
    expect([step("arbitrum"), step("ethereum")]).toEqual(["done", "now"]);
    expect(reg("provable")?.textContent).toMatch(/^Not yet/);
    expect(reg("claim-can-wait")).toBeTruthy();
  },
  "safe-pair-start": () => checkSafeStart(ETHEREUM_SAFE),
  "contract-self-start": () => checkSafeStart(SAFE_BOTH),
  "safe-pair": () => checkSafeHandoff(SAFE),
  "contract-self": () => checkSafeHandoff(SAFE_BOTH),
  "safe-pair-paired": checkPairedSafes,
  "contract-self-paired": checkPairedSafes,
  link: () => {
    expect(reg("from-link")).toBeTruthy();
    expect(reg("l1-voter")?.getAttribute("data-value")).toBe(WALLET);
  },
  "link-other": () => {
    expect(reg("from-link")).toBeTruthy();
    expect(reg("l1-voter")?.getAttribute("data-value")).toBe(VOTER);
    expect(reg("delegate-change")).toBeTruthy();
  },
  // A claim on Ethereum naming the Safe offers its sender no part in the Safe's voting.
  "named-on-ethereum": () => {
    expect(reg("safe-setup")).toBeTruthy();
    expect(voter(VOTER)).toBeUndefined();
    expect(reg("steps")).toBeNull();
  },
  "link-named-on-ethereum": () => {
    expect([step("arbitrum"), step("ethereum")]).toEqual(["now", "done"]);
    expect(reg("l1-claim-unchecked")).toBeTruthy();
    expect(reg("handover-check")).toBeTruthy();
  },
  "rpc-down": () => expect(reg("claims-error")).toBeTruthy(),
};

function checkSafeStart(ethereum: string) {
  expect(reg("safe-timing")?.textContent).toMatch(
    /within 3 days.*7 days.*14 days/
  );
  expect([step("arbitrum"), step("ethereum")]).toEqual(["now", "later"]);
  expect(reg("status")?.textContent).toBe("Not started");
  expect(reg("pairing-summary")).toBeTruthy();
  expect(reg("handover-address")?.textContent).toBe(ethereum);
  expect(reg("l2-submit")?.hasAttribute("disabled")).toBe(true);
  expect(reg("copy-link")).toBeTruthy();
  expect(reg("from-link")).toBeNull();
}

function checkSafeHandoff(arbitrum: string) {
  expect(reg("safe-timing")).toBeNull();
  expect([step("arbitrum"), step("ethereum")]).toEqual(["done", "now"]);
  expect(reg("l1-submit")?.textContent).toContain(arbitrum);
  expect(screen.getByTestId("l1-reg-ethereum-wallet").textContent).toContain(
    "Connected"
  );
  expect(screen.getByTestId("l1-reg-power").textContent).toContain("100M ARB");
}

function checkPairedSafes() {
  expect(status()).toBe("paired");
  expect([step("arbitrum"), step("ethereum")]).toEqual(["done", "done"]);
  expect(reg("nothing")).toBeTruthy();
}

function moreScenarios() {
  fireEvent.click(screen.getByTestId("proto-advanced"));
}

/** Lets the fake chains answer and the page render, inside act. Assertions still wait, for a slow run. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 300)));

async function show(id: string, holding?: string) {
  if (
    ADVANCED_STATES.some((s) => s.id === id) &&
    !screen.queryByTestId("proto-scenarios")
  )
    moreScenarios();
  if (STATES.find((s) => s.id === id)?.safes) {
    fireEvent.click(screen.getByTestId("proto-pair-safe"));
    if (SAFE_STAGES.same.some((s) => s.id === id))
      fireEvent.click(screen.getByRole("button", { name: "Same address" }));
  }
  fireEvent.click(screen.getByTestId(`proto-state-${id}`));
  if (holding) fireEvent.click(screen.getByTestId(`proto-holding-${holding}`));
  await settle();
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  url.replace("/dev/l1-registration-prototype");
  sessionStorage.clear();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  consoleError = vi.spyOn(console, "error");
  render(<RegistrationPrototype />);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(openWallet).not.toHaveBeenCalled();
  expect(consoleError).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("registration prototype", () => {
  it("starts with only the two common pairings and no address editor", async () => {
    await waitFor(pins.nobody!);
    expect(
      screen.getByTestId("proto-advanced").getAttribute("aria-expanded")
    ).toBe("false");
    expect(screen.queryByTestId("proto-scenarios")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Scenario" })).toBeNull();
    expect(reg("delegate-change")).toBeNull();
    expect(reg("l1-voter-change")).toBeNull();
    expect(reg("steps")).toBeNull();
    for (const side of ["arbitrum", "ethereum"]) {
      expect(
        screen.getByTestId(`l1-reg-${side}-wallet`).querySelector("a")?.title
      ).toBe(WALLET);
    }
    fireEvent.keyDown(screen.getByTestId("proto-state-nobody"), {
      key: "ArrowUp",
    });
    await waitFor(pins["safe-pair-start"]!);
    expect(reg("l1-voter-change")).toBeNull();
    fireEvent.click(reg("handover-confirm")!);
    expect(reg("l2-submit")?.hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Same address" }));
    await waitFor(pins["contract-self-start"]!);
  });

  it("keeps the stage and voting power when switching to Safes at the same address", async () => {
    await show("safe-pair", "mixed");
    await waitFor(pins["safe-pair"]!);
    fireEvent.change(screen.getByRole("combobox", { name: "Safe addresses" }), {
      target: { value: "1" },
    });
    await waitFor(pins["contract-self"]!);
    await waitFor(() =>
      expect(screen.getByTestId("l1-reg-power").textContent).toMatch(
        /80M ARB.*20M ARB/
      )
    );
    expect(
      screen
        .getByTestId("proto-state-contract-self")
        .getAttribute("aria-pressed")
    ).toBe("true");
  });

  it("opens the full editor under Advanced and restores the common flow on selection", async () => {
    await waitFor(pins.nobody!);
    fireEvent.click(reg("advanced")!);
    expect(screen.queryByTestId("proto-scenarios")).toBeNull();
    expect(reg("delegate-change")).toBeTruthy();
    expect(reg("l1-voter-change")).toBeTruthy();
    await show("not-named-back");
    await waitFor(pins["not-named-back"]!);
    await show("nobody");
    await waitFor(pins.nobody!);
    expect(screen.queryByTestId("proto-scenarios")).toBeNull();
    expect(reg("delegate-change")).toBeNull();
  });

  it("keeps the compact picker and keyboard selection in sync without resetting voting power", async () => {
    moreScenarios();
    const picker = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Scenario",
    });
    const paired = screen.getByTestId("proto-state-paired");
    const mixed = screen.getByTestId("proto-holding-mixed");
    fireEvent.click(mixed);
    fireEvent.change(picker, { target: { value: "paired" } });
    await waitFor(() => expect(status()).toBe("paired"));
    expect(paired.getAttribute("aria-checked")).toBe("true");
    expect(paired.textContent).toMatch(/Safe → Wallet A.*Wallet A → Safe/);

    fireEvent.keyDown(paired, { key: "ArrowDown" });
    await waitFor(() => expect(status()).toBe("broken"));
    expect(picker.value).toBe("not-named-back");
    expect(
      screen.getByTestId("proto-state-not-named-back").textContent
    ).toMatch(/Wallet B → Wallet C.*Wallet A → Wallet B/);
    expect(mixed.getAttribute("aria-pressed")).toBe("true");
  });

  it.each(STATES.map((s) => s.id))(
    "renders the real page for %s, with no delegation offer",
    async (id) => {
      await show(id);
      await waitFor(pins[id]!);
      expect(document.body.textContent).not.toMatch(/Also delegate|delegate\(/);
    }
  );

  it("offers no delegation for a typed address, and prints a step's claim in full", async () => {
    await show("named-by-safe");
    fireEvent.click(reg("advanced")!);
    await waitFor(() =>
      expect(reg("named-by-note")?.textContent).toContain(NAMED_THIS_WALLET)
    );
    fireEvent.click(reg("delegate-change")!);
    fireEvent.change(reg("delegate-input")!, { target: { value: OTHER } });
    fireEvent.click(reg("delegate-continue")!);
    await settle();
    await waitFor(() => expect(reg("tx-details")).toBeTruthy());
    expect(document.body.textContent).not.toMatch(/Also delegate|delegate\(/);
    fireEvent.click(
      document.querySelector(
        `[data-testid="l1-reg-source"][data-arbitrum="${SAFE}"]`
      )!
    );
    await settle();
    await waitFor(() =>
      expect(reg("tx-details")?.textContent).toContain(`claim(${SAFE})`)
    );
  });

  it("splits the wallet's own voting power as the holdings choice says", async () => {
    const sub = () => screen.queryByTestId("l1-reg-power")?.textContent;
    const subs = [];
    for (const holding of ["held", "delegated", "mixed"]) {
      await show("nobody", holding);
      await waitFor(() => expect(sub()).toMatch(/hold|others/));
      subs.push(sub());
    }
    expect(new Set(subs).size).toBe(3);
    expect(subs[2]).toMatch(/80M ARB.*20M ARB/);
  });

  it("keeps made-up pairs away from the page's session, and opens a link state from its URL", async () => {
    const draft = () => sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
    // A pair left in the session for this wallet (by a reload, say) would open the page on it.
    cleanup();
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: WALLET })
    );
    render(<RegistrationPrototype />);
    await settle();
    await waitFor(() => expect(status()).toBe("same"));
    url.replace.mockClear();
    await show("link");
    // One navigation opens the link and one removes the pair. The clean URL must stay put.
    expect(url.replace).toHaveBeenCalledTimes(2);
    expect(url.replace).toHaveBeenLastCalledWith(
      "/dev/l1-registration-prototype",
      { scroll: false }
    );
    expect(url.replace).toHaveBeenCalledWith(
      `/dev/l1-registration-prototype?arbitrum=${SAFE}&ethereum=${WALLET}`,
      { scroll: false }
    );
    const original = JSON.stringify({ arbitrum: SAFE, ethereum: WALLET });
    expect(draft()).toBe(original);
    cleanup();
    expect(draft()).toBe(original);
  });

  it.each([null, OTHER])(
    "isolates real receipts during handoff (previous claim %s)",
    async (replaced) => {
      cleanup();
      const source = "0x1111111111111111111111111111111111111111";
      const voter = "0x2222222222222222222222222222222222222222";
      const { l2ChainId, l2DelegateMapping } = PROTOTYPE_DEPLOYMENT;
      const key = claimKey(l2ChainId, l2DelegateMapping, source) + ":receipt";
      const held = JSON.stringify({
        block: "12345",
        hash: `0x${"55".repeat(32)}`,
        names: voter,
        replaced,
        at: Date.now(),
      });
      sessionStorage.setItem(key, held);
      url.replace(
        `/dev/l1-registration-prototype?arbitrum=${source}&ethereum=${voter}&method=register`
      );
      render(<RegistrationPrototype />);
      const handoff = await screen.findByTestId("l1-reg-switch-arbitrum");
      fireEvent.click(handoff.querySelector("button")!);
      const submit = await screen.findByTestId("l1-reg-l2-submit");
      await settle();
      expect(submit.textContent).not.toContain("Confirmed");
      expect(sessionStorage.getItem(key)).toBe(held);
    }
  );

  it("keeps copied links for simulated pairs on the prototype", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await show("paired");
    await act(async () => fireEvent.click(reg("copy-link")!));
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/dev/l1-registration-prototype?arbitrum=${SAFE}&ethereum=${WALLET}`
    );
  });

  it("opens a copied Safe pair with the link warning and no simulated approvals", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await show("safe-pair-start");
    await waitFor(pins["safe-pair-start"]!);
    await act(async () => fireEvent.click(reg("copy-link")!));
    const href = writeText.mock.calls[0]![0];
    expect(href).toBe(
      `${window.location.origin}/dev/l1-registration-prototype?arbitrum=${SAFE}&ethereum=${ETHEREUM_SAFE}`
    );
    cleanup();
    url.replace(href);
    render(<RegistrationPrototype />);
    await waitFor(() => expect(reg("from-link")).toBeTruthy());
    expect(
      screen.getByTestId("proto-pair-safe").getAttribute("aria-checked")
    ).toBe("true");
    expect(reg("status")?.textContent).toBe("Not started");
    expect(reg("l2-submit")?.hasAttribute("disabled")).toBe(true);
    expect(reg("handover-address")?.textContent).toBe(ETHEREUM_SAFE);
  });

  it("sends nothing when a step's button is clicked", async () => {
    await show("contract-self");
    const send = await screen.findByTestId("l1-reg-l1-submit");
    await act(async () => fireEvent.click(send));
    await settle();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        expect.stringContaining("The prototype sends nothing"),
        expect.anything()
      )
    );
  });
});

it("lets a same-address Ethereum Safe choose another source in Advanced", async () => {
  await show("contract-self-paired");
  await waitFor(checkPairedSafes);
  fireEvent.click(reg("advanced")!);
  fireEvent.click(await screen.findByTestId("l1-reg-change-source"));
  fireEvent.click(reg("delegate-change")!);
  fireEvent.change(reg("delegate-input")!, { target: { value: OTHER } });
  fireEvent.click(reg("delegate-continue")!);
  await waitFor(() =>
    expect(reg("tx-details")?.textContent).toContain("claim(" + OTHER + ")")
  );
});

it("opens the named sources from the same-wallet summary", async () => {
  await show("named-by-safe");
  const summary = await screen.findByTestId("l1-reg-named-by-summary");
  fireEvent.click(summary.querySelector("button")!);
  expect(reg("named-by-note")).toBeTruthy();
});

it("keeps the signature selection when changing the simulated balance", async () => {
  cleanup();
  url.replace(
    "/dev/l1-registration-prototype?arbitrum=" +
      WALLET +
      "&ethereum=" +
      OTHER +
      "&method=signature"
  );
  render(<RegistrationPrototype />);
  await screen.findByTestId("l1-reg-signing-instructions");
  fireEvent.click(screen.getByTestId("proto-holding-mixed"));
  await settle();
  expect(await screen.findByTestId("l1-reg-signing-instructions")).toBeTruthy();
  fireEvent.click(reg("method-register")!);
  fireEvent.click(screen.getByTestId("proto-holding-held"));
  await settle();
  expect((reg("method-register") as HTMLInputElement).checked).toBe(true);
  expect(reg("signing-instructions")).toBeNull();
});

it("connects a simulated Safe for handoff without opening the wallet modal", async () => {
  await show("link-other");
  const connect = await screen.findByTestId("l1-reg-safe-connect");
  fireEvent.click(connect);
  await waitFor(() => expect(reg("l2-submit")).toBeTruthy());
  expect(openWallet).not.toHaveBeenCalled();
});
