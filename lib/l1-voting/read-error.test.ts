import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createPublicClient,
  http,
  HttpRequestError,
  InvalidInputRpcError,
  parseAbi,
  RpcRequestError,
  TimeoutError,
  UserRejectedRequestError,
} from "viem";
import { mainnet } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readErrorText } from "./read-error";

const URL = "https://rpc.example/v2/KEY1234567890";
const BODY = { jsonrpc: "2.0", id: 0, method: "eth_getLogs", params: [] };
const RATE_LIMIT = {
  code: 429,
  message: "Your app has exceeded its compute units per second capacity.",
};

/** viem's client with the app's batched transport options, over a stubbed fetch. */
function answering(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        })
    )
  );
  return createPublicClient({
    chain: mainnet,
    transport: http(URL, { batch: { wait: 0 }, retryCount: 0 }),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("readErrorText", () => {
  it("gives a plain error's message as it is", () => {
    expect(readErrorText(new Error("RPC down"))).toBe("RPC down");
    expect(readErrorText(null)).toBe("");
  });

  it("names the HTTP status, and a rate limit as one", async () => {
    const limited = await answering(429, [
      { jsonrpc: "2.0", id: 0, error: RATE_LIMIT },
    ])
      .getBlockNumber()
      .then(
        () => null,
        (e: Error) => e
      );
    expect(readErrorText(limited)).toBe(
      "HTTP request failed. Status 429 (rate limited)."
    );
    expect(readErrorText(new HttpRequestError({ url: URL, status: 503 }))).toBe(
      "HTTP request failed. Status 503."
    );
  });

  it("adds the RPC's own reason from an HTTP error's body", () => {
    expect(
      readErrorText(
        new HttpRequestError({
          url: URL,
          status: 429,
          body: BODY,
          details: JSON.stringify(RATE_LIMIT),
        })
      )
    ).toBe(
      "HTTP request failed. Status 429 (rate limited). The RPC said: Your app has exceeded its compute units per second capacity."
    );
  });

  it("adds a node's own reason, without viem's advice to check parameters the reader never gave", async () => {
    const missingState = await answering(200, [
      {
        jsonrpc: "2.0",
        id: 0,
        error: {
          code: -32000,
          message:
            "missing trie node 0f5c (path ) state 0x0f5c is not available",
        },
      },
    ])
      .getCode({
        address: "0xcA11bde05977b3631167028862bE2a173976CA11",
        blockNumber: BigInt(1),
      })
      .then(
        () => null,
        (e: Error) => e
      );
    expect(missingState).toBeInstanceOf(InvalidInputRpcError);
    expect(readErrorText(missingState)).toBe(
      "Missing or invalid parameters. The RPC said: missing trie node 0f5c (path ) state 0x0f5c is not available."
    );
  });

  it("never gives the RPC URL or the request body, even where the RPC's reason quotes them", () => {
    const quoting = [
      new InvalidInputRpcError(
        new RpcRequestError({
          url: URL,
          body: BODY,
          error: { code: -32000, message: `upstream ${URL} failed` },
        })
      ),
      new InvalidInputRpcError(
        new RpcRequestError({
          url: URL,
          body: BODY,
          error: {
            code: -32000,
            message: `key KEY1234567890 is not allowed`,
          },
        })
      ),
      new InvalidInputRpcError(
        new RpcRequestError({
          url: URL,
          body: BODY,
          error: {
            code: -32000,
            message: `bad request ${JSON.stringify(BODY)}`,
          },
        })
      ),
      new HttpRequestError({
        url: URL,
        status: 400,
        body: BODY,
        details: JSON.stringify({ message: `see ${URL}` }),
      }),
      new TimeoutError({ url: URL, body: BODY }),
    ];
    for (const error of quoting) {
      const text = readErrorText(error);
      expect(text).not.toMatch(
        /KEY1234567890|rpc\.example|eth_getLogs|jsonrpc/
      );
      expect(text).not.toContain("Request body");
    }
  });

  it("keeps a wallet's own refusal to its short message", () => {
    const rejected = new UserRejectedRequestError(
      new Error("User denied transaction signature.")
    );
    expect(readErrorText(rejected)).toBe(rejected.shortMessage);
  });

  it("keeps a revert's own message, which already gives the reason", () => {
    const abi = parseAbi(["function token() view returns (address)"]);
    const reverted = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({ abi, functionName: "token" }),
      {
        abi,
        functionName: "token",
        contractAddress: "0xcA11bde05977b3631167028862bE2a173976CA11",
      }
    );
    expect(readErrorText(reverted)).toBe(reverted.shortMessage);
  });
});
