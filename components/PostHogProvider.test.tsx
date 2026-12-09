// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ANALYTICS_PREFERENCE_KEY,
  readAnalyticsPreference,
} from "@/lib/analytics-preference";

import { AnalyticsFooterControl, PostHogProvider } from "./PostHogProvider";

const { pathname, capture } = vi.hoisted(() => ({
  pathname: vi.fn(),
  capture: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: pathname }));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_POSTHOG_TOKEN: "synthetic-project",
    NEXT_PUBLIC_POSTHOG_HOST: "https://telemetry.example.test",
  },
}));

function app() {
  return (
    <PostHogProvider>
      <main>Governance content</main>
      <AnalyticsFooterControl />
    </PostHogProvider>
  );
}

function setFromAnotherTab(value: string | null) {
  if (value === null) window.localStorage.removeItem(ANALYTICS_PREFERENCE_KEY);
  else window.localStorage.setItem(ANALYTICS_PREFERENCE_KEY, value);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: ANALYTICS_PREFERENCE_KEY,
      newValue: value,
    })
  );
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", capture);
  pathname.mockReturnValue("/delegates/0xSynthetic");
  capture.mockReset().mockResolvedValue(new Response(null));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("optional analytics", () => {
  it("starts only after opt-in and sends a reduced payload", () => {
    render(app());
    expect(screen.getByText("Governance content")).toBeDefined();
    expect(capture).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Allow analytics" }));
    expect(capture).toHaveBeenCalledOnce();
    const [url, request] = capture.mock.calls[0];
    expect(String(url)).toBe("https://telemetry.example.test/i/v0/e/");
    expect(request).toMatchObject({
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    expect(JSON.parse(request.body)).toEqual({
      api_key: "synthetic-project",
      event: "$pageview",
      distinct_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      properties: {
        $pathname: "/delegates",
        $current_url: `${window.location.origin}/delegates`,
        $geoip_disable: true,
        $process_person_profile: false,
        analytics_consent_version: 1,
      },
    });
    expect(readAnalyticsPreference()).toBe("allowed");
  });

  it("remembers a decline and skips private pages even after consent", () => {
    const view = render(app());
    fireEvent.click(screen.getByRole("button", { name: "Decline analytics" }));
    expect(readAnalyticsPreference()).toBe("denied");
    pathname.mockReturnValue("/proposal/123");
    view.rerender(app());
    expect(capture).not.toHaveBeenCalled();

    pathname.mockReturnValue("/drafts/shared/synthetic-slug");
    view.rerender(app());
    act(() => setFromAnotherTab("allowed"));
    expect(capture).not.toHaveBeenCalled();
  });

  it.each(["footer", "another tab", "cleared storage"])(
    "aborts a pending request and stops pageviews when revoked through %s",
    (source) => {
      window.localStorage.setItem(ANALYTICS_PREFERENCE_KEY, "allowed");
      const view = render(app());
      expect(capture).toHaveBeenCalledOnce();
      const signal = capture.mock.calls[0][1].signal as AbortSignal;
      expect(signal.aborted).toBe(false);

      if (source === "footer") {
        fireEvent.click(
          screen.getByRole("button", { name: "Disable analytics" })
        );
      } else {
        act(() =>
          setFromAnotherTab(source === "another tab" ? "denied" : null)
        );
      }
      expect(signal.aborted).toBe(true);
      pathname.mockReturnValue("/proposal/123");
      view.rerender(app());
      expect(capture).toHaveBeenCalledOnce();
    }
  );
});
