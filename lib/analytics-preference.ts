export const ANALYTICS_CONSENT_VERSION = 1;
export const ANALYTICS_PREFERENCE_KEY = `tally-zero-analytics-v${ANALYTICS_CONSENT_VERSION}`;

type AnalyticsPreference = "allowed" | "denied";

let deniedInThisTab = false;

export function readAnalyticsPreference(): AnalyticsPreference | null {
  if (deniedInThisTab) return "denied";
  try {
    const stored = window.localStorage.getItem(ANALYTICS_PREFERENCE_KEY);
    return stored === "allowed" || stored === "denied" ? stored : null;
  } catch {
    return null;
  }
}

export function subscribeAnalyticsPreference(onChange: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === ANALYTICS_PREFERENCE_KEY || event.key === null) {
      onChange();
    }
  }
  window.addEventListener("storage", onStorage);
  window.addEventListener(ANALYTICS_PREFERENCE_KEY, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(ANALYTICS_PREFERENCE_KEY, onChange);
  };
}

export function setAnalyticsPreference(preference: AnalyticsPreference) {
  try {
    window.localStorage.setItem(ANALYTICS_PREFERENCE_KEY, preference);
    deniedInThisTab = false;
  } catch {
    // A failed write must never enable analytics.
    deniedInThisTab = true;
    try {
      window.localStorage.removeItem(ANALYTICS_PREFERENCE_KEY);
    } catch {
      // The current tab is already opted out.
    }
  }
  window.dispatchEvent(new Event(ANALYTICS_PREFERENCE_KEY));
}
