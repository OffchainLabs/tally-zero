"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/Button";
import { env } from "@/env";
import {
  ANALYTICS_CONSENT_VERSION,
  readAnalyticsPreference,
  setAnalyticsPreference,
  subscribeAnalyticsPreference,
} from "@/lib/analytics-preference";
import { analyticsPagePath } from "@/lib/posthog-privacy";

const token = env.NEXT_PUBLIC_POSTHOG_TOKEN;
const host = env.NEXT_PUBLIC_POSTHOG_HOST ?? "https://us.i.posthog.com";

function useAnalyticsPreference() {
  return useSyncExternalStore(
    subscribeAnalyticsPreference,
    readAnalyticsPreference,
    () => undefined
  );
}

function PreferenceButtons() {
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="outline"
        onClick={() => setAnalyticsPreference("allowed")}
      >
        Allow analytics
      </Button>
      <Button
        variant="outline"
        onClick={() => setAnalyticsPreference("denied")}
      >
        Decline analytics
      </Button>
    </div>
  );
}

export function AnalyticsPreferences() {
  const preference = useAnalyticsPreference();
  if (!token) return null;

  return (
    <section id="analytics-settings" className="my-6 space-y-3 scroll-mt-24">
      <h2 className="text-xl font-medium">Analytics settings</h2>
      <p>Optional analytics are {preference === "allowed" ? "on" : "off"}.</p>
      <p>
        The Arbitrum Foundation uses PostHog to count visits to public site
        sections. If you allow analytics, your browser sends the section, a
        temporary visit ID, and the consent version to PostHog. PostHog also
        receives the network information needed to handle the request. Your
        choice is saved in this browser.
      </p>
      <PreferenceButtons />
    </section>
  );
}

export function AnalyticsFooterControl() {
  const preference = useAnalyticsPreference();
  if (!token) return null;

  return preference === "allowed" ? (
    <button
      type="button"
      className="text-sm text-muted-foreground hover:text-foreground transition-colors"
      onClick={() => setAnalyticsPreference("denied")}
    >
      Disable analytics
    </button>
  ) : (
    <Link
      className="text-sm text-muted-foreground hover:text-foreground transition-colors"
      href="/privacy#analytics-settings"
    >
      Analytics settings
    </Link>
  );
}

function Pageview({
  preference,
}: {
  preference: ReturnType<typeof useAnalyticsPreference>;
}) {
  const pathname = usePathname();
  const visitId = useRef<string | null>(null);

  useEffect(() => {
    if (preference !== "allowed") {
      visitId.current = null;
      return;
    }
    const section = pathname && analyticsPagePath(pathname);
    if (!token || !section || readAnalyticsPreference() !== "allowed") return;

    const controller = new AbortController();
    const unsubscribe = subscribeAnalyticsPreference(() => {
      if (readAnalyticsPreference() !== "allowed") {
        visitId.current = null;
        controller.abort();
      }
    });
    // A visit id lives in memory for this tab's navigation and changes on
    // reload or withdrawal. It is independent of the user's wallet/session.
    visitId.current ??= window.crypto.randomUUID?.() ?? null;
    if (!visitId.current) {
      unsubscribe();
      return;
    }
    const documentOrigin = window.location.origin;
    void fetch(new URL("/i/v0/e/", host), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      body: JSON.stringify({
        api_key: token,
        event: "$pageview",
        distinct_id: visitId.current,
        properties: {
          $pathname: section,
          $current_url: `${documentOrigin}${section}`,
          $geoip_disable: true,
          $process_person_profile: false,
          analytics_consent_version: ANALYTICS_CONSENT_VERSION,
        },
      }),
    }).catch(() => {});
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [pathname, preference]);

  return null;
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  const preference = useAnalyticsPreference();

  return (
    <>
      {children}
      {token && <Pageview preference={preference} />}
      {token && preference === null && (
        <section
          aria-label="Optional analytics"
          className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-lg space-y-3 rounded-xl border bg-background p-4 shadow-lg sm:left-auto sm:right-6"
        >
          <h2 className="font-semibold">Optional analytics</h2>
          <p className="text-sm text-muted-foreground">
            The Arbitrum Foundation uses PostHog to count visits to public site
            sections. You can change this choice at any time.{" "}
            <Link href="/privacy#analytics-settings" className="underline">
              What we collect
            </Link>
          </p>
          <PreferenceButtons />
        </section>
      )}
    </>
  );
}
