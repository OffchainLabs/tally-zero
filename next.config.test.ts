import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";

import nextConfig, { assertBuildEnv } from "./next.config.mjs";

async function responseFor(path: string) {
  // Next normally installs this global during server startup.
  Object.assign(globalThis, { AsyncLocalStorage });
  const { unstable_getResponseFromNextConfig } =
    await import("next/experimental/testing/server");
  return unstable_getResponseFromNextConfig({
    url: `https://governance.example${path}`,
    nextConfig,
  });
}

it("allows the candidate editor route through without redirecting", async () => {
  const response = await responseFor("/security-council/candidate");

  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
});

it("keeps legacy election bookmarks pointing to the Security Council section", async () => {
  const response = await responseFor("/elections");

  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(
    "https://governance.example/security-council"
  );
});

it("keeps the address when redirecting legacy contender bookmarks", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  const response = await responseFor(`/elections/contender/${address}`);

  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(
    `https://governance.example/security-council/contender/${address}`
  );
});

it("refuses a production build with the local chains on", () => {
  expect(() =>
    assertBuildEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_LOCAL_CHAINS: "1" })
  ).toThrow(/NEXT_PUBLIC_LOCAL_CHAINS=1/);
  expect(() =>
    assertBuildEnv({ VERCEL_ENV: "preview", NEXT_PUBLIC_LOCAL_CHAINS: "1" })
  ).not.toThrow();
  expect(() =>
    assertBuildEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_LOCAL_CHAINS: "0" })
  ).not.toThrow();
  expect(() => assertBuildEnv({ VERCEL_ENV: "production" })).not.toThrow();
});
