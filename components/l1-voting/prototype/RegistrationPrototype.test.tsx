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
import { STORAGE_KEYS } from "@/config/storage-keys";

import { RegistrationPrototype } from "./RegistrationPrototype";
import { OTHER, SAFE, SAFE_BOTH, STATES, VOTER, WALLET } from "./states";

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

vi.mock("@/env", () => ({ env: {} }));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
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
    expect(reg("named-by-note")?.textContent).toBe(
      `"${NAMED_THIS_WALLET}" proves nothing: any Arbitrum One address can name any Ethereum address. Pick one only if you know who runs it.`
    );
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
  signing: () =>
    expect([status(), reg("status")?.textContent]).toEqual([
      "signing",
      "Needs a signature per proposal",
    ]),
  "names-voter": () => {
    expect([status(), voter(VOTER), voter(WALLET)]).toEqual([
      "half",
      "true",
      "false",
    ]);
  },
  "safe-nobody": () => {
    expect(voter("")).toBe("true");
    expect(reg("steps")).toBeNull();
  },
  "safe-waiting": () => {
    expect([step("arbitrum"), step("ethereum")]).toEqual(["done", "now"]);
    expect(reg("provable")?.textContent).toMatch(/^Not yet/);
    expect(reg("step2-optional")).toBeTruthy();
  },
  "contract-self": () => {
    expect(voter(SAFE_BOTH)).toBe("true");
    expect(reg("l1-submit")?.textContent).toContain(SAFE_BOTH);
  },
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
    expect(voter("")).toBe("true");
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

/** Lets the fake chains answer and the page render, inside act. Assertions still wait, for a slow run. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 300)));

async function show(id: string, holding?: string) {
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
  expect(consoleError).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("registration prototype", () => {
  it("keeps the compact picker and keyboard selection in sync without resetting voting power", async () => {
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
    const sub = () =>
      document.querySelector(
        `[data-testid="l1-reg-source"][data-arbitrum="${WALLET}"]`
      )?.textContent;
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
    await show("link");
    expect(url.replace).toHaveBeenLastCalledWith(
      "/dev/l1-registration-prototype",
      { scroll: false }
    );
    expect(url.replace).toHaveBeenCalledWith(
      `/dev/l1-registration-prototype?arbitrum=${SAFE}&ethereum=${WALLET}`,
      { scroll: false }
    );
    // The page took the pair off the URL and keeps it in the session, until the prototype closes.
    expect(draft()).not.toBeNull();
    cleanup();
    expect(draft()).toBeNull();
  });

  it("keeps copied links for simulated pairs on the prototype", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await show("paired");
    await act(async () => fireEvent.click(reg("copy-link")!));
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/dev/l1-registration-prototype?arbitrum=${SAFE}&ethereum=${WALLET}`
    );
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
