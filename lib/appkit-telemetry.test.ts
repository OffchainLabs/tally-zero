// @vitest-environment jsdom
import { createRequire } from "node:module";

import { beforeAll, describe, expect, it, vi } from "vitest";

// AppKit 1.8.14 queues INITIALIZE and CONNECT_SUCCESS with the page URL and
// wallet address even when `features.analytics` is false. The pinned patch in
// patches/ drops them. The controllers package is not a direct dependency, so
// resolve the copy @reown/appkit itself loads.
type Controllers = {
  EventsController: {
    state: { pendingEvents: unknown[] };
    sendEvent(data: { type: "track"; event: string }): void;
    sendWalletImpressionEvent(item: object): void;
    _submitPendingEvents(): void;
  };
  OptionsController: { state: { features?: { analytics?: boolean } } };
  TelemetryController: {
    state: { events: unknown[] };
    sendError(error: Error, category: string): Promise<void>;
    clearEvents(): void;
  };
};
let controllers: Controllers;

beforeAll(async () => {
  const fromAppKit = createRequire(require.resolve("@reown/appkit"));
  controllers = (await import(
    fromAppKit.resolve("@reown/appkit-controllers")
  )) as Controllers;
});

describe("AppKit telemetry with analytics off", () => {
  it.each(["INITIALIZE", "CONNECT_SUCCESS", "SOCIAL_LOGIN_SUCCESS"] as const)(
    "does not queue or send %s",
    (event) => {
      const { EventsController, OptionsController } = controllers;
      OptionsController.state.features = { analytics: false };
      const beacon = vi.fn(() => true);
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beacon,
      });

      EventsController.sendEvent({ type: "track", event });
      EventsController.sendWalletImpressionEvent({});
      EventsController._submitPendingEvents();

      expect(EventsController.state.pendingEvents).toHaveLength(0);
      expect(beacon).not.toHaveBeenCalled();
    }
  );

  it("does not send wallet errors, which carry the page URL", async () => {
    // withErrorBoundary reports every wrapped controller failure, such as a
    // rejected connection on a shared draft page whose URL holds the token.
    const { OptionsController, TelemetryController } = controllers;
    OptionsController.state.features = { analytics: false };
    TelemetryController.clearEvents();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    await TelemetryController.sendError(
      new Error("User rejected the request"),
      "INTERNAL_SDK_ERROR"
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(TelemetryController.state.events).toHaveLength(0);
    fetchSpy.mockRestore();
  });
});
