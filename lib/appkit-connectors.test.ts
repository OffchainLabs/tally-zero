// @vitest-environment jsdom
import { arbitrum } from "viem/chains";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CreateConnectorFn } from "wagmi";
import { baseAccount } from "wagmi/connectors";

import { governanceConnectors } from "./appkit";

vi.mock("@reown/appkit/react", () => ({ createAppKit: vi.fn() }));

type ConnectorFn = CreateConnectorFn;

/** Build a connector and its SDK, counting the scripts the SDK injects. */
async function scriptsInjectedBy(create: ConnectorFn): Promise<number> {
  // The SDK probes the page's own COOP header; keep that off the network.
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
  const append = vi.spyOn(document.head, "appendChild");
  const connector = create({
    chains: [arbitrum],
    emitter: { emit() {}, on() {}, off() {}, once() {} },
    storage: null,
    transports: {},
  } as unknown as Parameters<ConnectorFn>[0]);
  await connector.getProvider();
  return append.mock.calls.filter(
    ([node]) => (node as Element).tagName === "SCRIPT"
  ).length;
}

beforeAll(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  });
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

describe("governanceConnectors", () => {
  it("connects Base Account without its Coinbase telemetry script", async () => {
    const connectors = governanceConnectors();
    const base = connectors.find(
      (create) => create({ chains: [arbitrum] } as never).id === "baseAccount"
    );
    expect(base).toBeDefined();
    expect(await scriptsInjectedBy(base!)).toBe(0);
  });

  it("replaces a default that would load the script", async () => {
    // AppKit adds this default unless a baseAccount connector is configured.
    expect(await scriptsInjectedBy(baseAccount())).toBe(1);
  });
});
