// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import type { CaptureResult } from "posthog-js";
import { afterAll, expect, it, vi } from "vitest";

import { registrationHref } from "@/lib/l1-voting/pairing";

import { PostHogProvider } from "./PostHogProvider";

const ARBITRUM = "0x1111111111111111111111111111111111111111";
const ETHEREUM = "0x2222222222222222222222222222222222222222";
const GOV_ID = "eip155:1:0x3333333333333333333333333333333333333333";

// The provider renders nothing of PostHog without a token.
const sent = vi.hoisted(() => {
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_TOKEN", "phc_test");
  return [] as (CaptureResult | null)[];
});
// The real posthog-js runs with the provider's own options. Its last step before sending is
// before_send: what that returns is recorded here, and nothing is sent.
vi.mock("@/lib/posthog-privacy", async (importActual) => {
  const real = await importActual<typeof import("@/lib/posthog-privacy")>();
  return {
    ...real,
    stripPrivateProperties: (event: CaptureResult | null) => {
      sent.push(real.stripPrivateProperties(event));
      return null;
    },
  };
});

afterAll(() => {
  cleanup();
  vi.unstubAllEnvs();
});

it("sends the pageview of a pairing link and of a signing link without their wallet addresses", async () => {
  const pairingLink = registrationHref({
    arbitrum: ARBITRUM,
    ethereum: ETHEREUM,
    method: "signature",
  });
  window.history.replaceState(null, "", pairingLink);
  render(
    <PostHogProvider>
      <p>page</p>
    </PostHogProvider>
  );
  // The first pageview follows a tick after posthog-js has loaded.
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  // A new path sends the next one.
  window.history.pushState(
    null,
    "",
    `/proposal/1?govId=${GOV_ID}&l1SignFor=${ETHEREUM}&l1Delegate=${ARBITRUM}`
  );

  const { origin } = window.location;
  expect(sent.map((event) => event?.properties.$current_url)).toEqual([
    `${origin}/delegates/l1-registration?arbitrum=<masked>&ethereum=<masked>&method=signature`,
    `${origin}/proposal/1?govId=${GOV_ID}&l1SignFor=<masked>&l1Delegate=<masked>`,
  ]);
  // Nor in any other property of the two events.
  expect(JSON.stringify(sent)).not.toMatch(/0x1{40}|0x2{40}/);
});
