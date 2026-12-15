import { type Address, getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  SafeTxServiceError,
  safeTxServiceClient,
  safeTxServiceUrl,
} from "./safe-tx-service";

const OWNER = getAddress("0x00000000000000000000000000000000000000a1");
const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
const OTHER = getAddress("0x00000000000000000000000000000000000000b2");

describe("safeTxServiceUrl", () => {
  it("is Safe's hosted service on Arbitrum One, and none elsewhere", () => {
    expect(safeTxServiceUrl(42161)).toBe(
      "https://api.safe.global/tx-service/arb1"
    );
    expect(safeTxServiceUrl(412346)).toBeNull();
  });
});

describe("Safe Transaction Service client", () => {
  const BASE = "https://safe.test";
  let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;

  function respond(status: number, body?: unknown) {
    fetcher.mockResolvedValueOnce(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      })
    );
  }

  beforeEach(() => {
    fetcher = vi.fn<typeof fetch>();
  });

  it("lists the Safes an owner has, checksummed, dropping anything that isn't an address", async () => {
    respond(200, { safes: [SAFE.toLowerCase(), "not-an-address", 7, OTHER] });
    expect(
      await safeTxServiceClient(BASE, fetcher).safesOf(
        OWNER.toLowerCase() as Address
      )
    ).toEqual([SAFE, OTHER]);
    expect(fetcher.mock.calls[0]![0]).toBe(
      `${BASE}/api/v1/owners/${OWNER}/safes/`
    );
  });

  it("lists no Safes for an owner the service doesn't know", async () => {
    respond(404);
    expect(await safeTxServiceClient(BASE, fetcher).safesOf(OWNER)).toEqual([]);
  });

  it("surfaces the service's error", async () => {
    respond(429, { detail: "Monthly quota exceeded" });
    await expect(
      safeTxServiceClient(BASE, fetcher).safesOf(OWNER)
    ).rejects.toBeInstanceOf(SafeTxServiceError);
  });
});
