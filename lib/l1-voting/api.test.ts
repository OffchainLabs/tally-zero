import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { l1VotingApi } from "./api";

const DELEGATE = "0x1111111111111111111111111111111111111111";
const VOTER = "0x2222222222222222222222222222222222222222";

const fetchMock = vi.fn();

function respond(status: number, body: string) {
  fetchMock.mockResolvedValueOnce(
    new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    })
  );
}

function requestedUrl(): string {
  return String(fetchMock.mock.calls[0][0]);
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("l1VotingApi", () => {
  it("returns the parsed body of a good response", async () => {
    const rows = [{ l1Address: VOTER, l2Delegate: DELEGATE }];
    respond(200, JSON.stringify(rows));

    await expect(l1VotingApi.registrations()).resolves.toEqual(rows);
    expect(requestedUrl()).toBe(
      "/api/governance-indexer/api/l1-voting/registrations"
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: "no-store" });
  });

  it("asks for a vote plan with the delegate, voter and signature in the query", async () => {
    respond(200, JSON.stringify({ blockers: [], steps: [] }));

    await l1VotingApi.votePlan("42", DELEGATE, VOTER, "0xabcd");

    expect(requestedUrl()).toBe(
      `/api/governance-indexer/api/l1-voting/vote-plan/42?delegate=${DELEGATE}&l1Voter=${VOTER}&signature=0xabcd`
    );
  });

  it("keeps a proposal id from the page inside its own path segment", async () => {
    respond(200, JSON.stringify({ blockers: [], steps: [] }));

    await l1VotingApi.votePlan("1/../../tally/stats", DELEGATE, VOTER);

    expect(requestedUrl()).toBe(
      `/api/governance-indexer/api/l1-voting/vote-plan/1%2F..%2F..%2Ftally%2Fstats?delegate=${DELEGATE}&l1Voter=${VOTER}`
    );
  });

  it("keeps a delegate inside its own path segment", async () => {
    respond(200, JSON.stringify({}));

    await l1VotingApi.registration("a/b?c" as `0x${string}`);

    expect(requestedUrl()).toBe(
      "/api/governance-indexer/api/l1-voting/registrations/a%2Fb%3Fc"
    );
  });

  it("rejects a good status whose body is not JSON", async () => {
    respond(200, "<html>not json</html>");

    await expect(l1VotingApi.registrations()).rejects.toThrow(
      /could not be read/
    );
  });

  it("rejects with the indexer's message and the HTTP status", async () => {
    respond(404, JSON.stringify({ error: "L1 voting is not configured" }));

    const error = await l1VotingApi
      .votePlan("42", DELEGATE, VOTER)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("L1 voting is not configured");
    expect((error as Error & { status?: number }).status).toBe(404);
  });

  it("rejects with a generic message and the status when an error body is not JSON", async () => {
    respond(502, "Bad Gateway");

    const error = await l1VotingApi.registrations().catch((e: unknown) => e);

    expect((error as Error).message).toBe("Indexer request failed: 502");
    expect((error as Error & { status?: number }).status).toBe(502);
  });
});
