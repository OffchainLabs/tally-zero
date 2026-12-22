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

import { RegistrationPrototype } from "./RegistrationPrototype";
import { ADVANCED_STATES, SAFE_STAGES, STATES } from "./states";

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
