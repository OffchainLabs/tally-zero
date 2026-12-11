import { afterEach, describe, expect, it, vi } from "vitest";

import { siweApi, SiweApiError } from "./client";

function mockFetchOnce(
  body: unknown,
  init: { status: number; statusText?: string }
) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    // null, not "" — the Response constructor rejects a body on 204/304.
    new Response(body === undefined ? null : JSON.stringify(body), {
      status: init.status,
      statusText: init.statusText ?? "",
      headers: { "content-type": "application/json" },
    })
  );
}

describe("siweApi error parsing", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns the account export as a file and binds it to the selected wallet", async () => {
    const network = mockFetchOnce(
      { version: 1, address: "0xabc" },
      { status: 200 }
    );
    const { signal } = new AbortController();

    const file = await siweApi.exportAccountData("0xabc", signal);

    expect(network).toHaveBeenCalledWith(
      "/api/governance-indexer/api/me/export",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: "0xabc" }),
        signal,
        cache: "no-store",
      }
    );
    expect(JSON.parse(await file.text())).toEqual({
      version: 1,
      address: "0xabc",
    });
  });

  it("rejects an HTML fallback instead of downloading it as account data", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<html></html>", {
        headers: { "content-type": "text/html" },
      })
    );
    await expect(
      siweApi.exportAccountData("0xabc", new AbortController().signal)
    ).rejects.toMatchObject({ code: "invalid_export" });
  });

  it("surfaces the indexer's nested { error: { code, message } }", async () => {
    mockFetchOnce(
      {
        error: {
          code: "not_delegate",
          message:
            "Only delegates above the voting-power threshold can upload an avatar.",
        },
      },
      { status: 403, statusText: "Forbidden" }
    );

    const err = await siweApi
      .patchProfile({ name: "x" })
      .then(() => null)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SiweApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("not_delegate");
    // The precise indexer message, NOT the HTTP status text.
    expect(err.message).toContain("voting-power threshold");
  });

  it("surfaces the proxy's flat { error: string } (e.g. 503 unconfigured)", async () => {
    mockFetchOnce(
      { error: "Governance indexer is not configured." },
      { status: 503, statusText: "Service Unavailable" }
    );

    const err = await siweApi
      .verify("m", "0x1")
      .then(() => null)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SiweApiError);
    expect(err.status).toBe(503);
    expect(err.message).toBe("Governance indexer is not configured.");
  });

  it("falls back to status text when there is no body", async () => {
    mockFetchOnce(undefined, {
      status: 500,
      statusText: "Internal Server Error",
    });

    const err = await siweApi
      .nonce()
      .then(() => null)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SiweApiError);
    expect(err.message).toBe("Internal Server Error");
  });

  it("me() maps 401 to null rather than throwing", async () => {
    mockFetchOnce(
      { error: { code: "no_session", message: "no" } },
      { status: 401 }
    );
    await expect(siweApi.me()).resolves.toBeNull();
  });
});

// calls[0], so this reads the *first* request a spy saw. Every caller below
// asserts against a freshly created spy, where first and last are the same
// request; named for what it actually returns so a future two-call test cannot
// quietly assert against the wrong one.
function firstCall(spy: ReturnType<typeof mockFetchOnce>) {
  const [url, init] = spy.mock.calls[0] as [string, RequestInit | undefined];
  return { url, init };
}

describe("siweApi request shaping", () => {
  afterEach(() => vi.restoreAllMocks());

  it("unwraps the collection envelopes", async () => {
    mockFetchOnce({ safes: [{ address: "0xabc" }] }, { status: 200 });
    await expect(siweApi.safes()).resolves.toEqual([{ address: "0xabc" }]);

    mockFetchOnce({ drafts: [{ id: "d1" }] }, { status: 200 });
    await expect(siweApi.listDrafts()).resolves.toEqual([{ id: "d1" }]);

    mockFetchOnce({ elections: [{ id: "e1" }] }, { status: 200 });
    await expect(siweApi.listElections()).resolves.toEqual([{ id: "e1" }]);
  });

  // Election ids are `${governorAddress}:${proposalId}`. An unencoded colon is
  // legal in a path segment but survives inconsistently through the proxy's
  // decode/re-encode, so we encode it here.
  it("encodes the colon in an election id", async () => {
    const spy = mockFetchOnce({ current: null, versions: [] }, { status: 200 });
    const electionId = "0xb7585Cb8:601626880";

    await siweApi.getMyCandidateProfile(electionId);

    const { url } = firstCall(spy);
    expect(url).toBe(
      "/api/governance-indexer/api/me/candidate-profile/0xb7585Cb8%3A601626880"
    );
    expect(url).not.toContain("Cb8:601");
  });

  it("PUTs candidate profiles as JSON to the encoded election path", async () => {
    const spy = mockFetchOnce({ version: 4 }, { status: 200 });

    await siweApi.putCandidateProfile(
      "0xgov:7",
      {
        name: "Doug L.",
        title: null,
        twitter: null,
        type: null,
        representative: null,
        motivation: null,
        experience: null,
        skills: ["Solidity"],
        projects: null,
        country: null,
      },
      "0xCandidate"
    );

    const { url, init } = firstCall(spy);
    expect(url).toContain("0xgov%3A7");
    expect(init?.method).toBe("PUT");
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      skills: ["Solidity"],
      address: "0xCandidate",
    });
  });

  it("deletes an election profile with the expected wallet address", async () => {
    const fetch = mockFetchOnce(undefined, { status: 204 });
    await siweApi.removeCandidateProfile("0xgov:7", "0xCandidate");
    const { url, init } = firstCall(fetch);
    expect(url).toBe(
      "/api/governance-indexer/api/me/candidate-profile/0xgov%3A7"
    );
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toEqual({ address: "0xCandidate" });
  });

  it("sends act-as as { safeAddress } and stop as a bodiless DELETE", async () => {
    const post = mockFetchOnce(
      { address: "0x1", actingAs: "0x2" },
      {
        status: 200,
      }
    );
    await siweApi.actAs("0x2");
    expect(JSON.parse(String(firstCall(post).init?.body))).toEqual({
      safeAddress: "0x2",
    });

    vi.restoreAllMocks();
    const del = mockFetchOnce(
      { address: "0x1", actingAs: null },
      {
        status: 200,
      }
    );
    await siweApi.stopActingAs();
    const { init } = firstCall(del);
    expect(init?.method).toBe("DELETE");
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toBeUndefined();
  });

  // DELETE /api/me/drafts/:id answers 204 with no body; parse() must not choke
  // trying to JSON.parse "".
  it("tolerates the empty 204 body on draft delete", async () => {
    mockFetchOnce(undefined, { status: 204 });
    await expect(siweApi.deleteDraft("d1")).resolves.toBeUndefined();
  });

  // logout() used to fire-and-forget, so a failed sign-out looked successful
  // and the UI cleared the session locally while the server kept it alive. A
  // real failure is the proxy's 503 unconfigured / 502 upstream, not a 401.
  it("surfaces a failed logout instead of swallowing it", async () => {
    mockFetchOnce({ error: "Indexer upstream error." }, { status: 502 });
    await expect(siweApi.logout()).rejects.toBeInstanceOf(SiweApiError);
  });

  // 401 is not a failure here: a server with no session is exactly the state
  // sign-out was asking for, so the caller should not have to catch it.
  it("treats a 401 logout as already signed out", async () => {
    mockFetchOnce(
      { error: { code: "unauthorized", message: "no session" } },
      { status: 401 }
    );
    await expect(siweApi.logout()).resolves.toBeUndefined();
  });

  it("resolves logout on the empty 204 body", async () => {
    mockFetchOnce(undefined, { status: 204 });
    await expect(siweApi.logout()).resolves.toBeUndefined();
  });

  // The indexer 404s a candidate who never filed a profile, which on a public
  // candidate page is the ordinary case. The `| null` in the return type has to
  // be reachable, or every caller writing `if (!profile)` gets a rejection on
  // the common path instead.
  it("maps a 404 candidate profile to null rather than throwing", async () => {
    mockFetchOnce(
      { error: { code: "not_found", message: "no profile" } },
      { status: 404 }
    );
    await expect(
      siweApi.getPublicCandidateProfile("0xgov:7", "0xcandidate")
    ).resolves.toBeNull();
  });

  it("still throws on a non-404 candidate profile failure", async () => {
    mockFetchOnce({ error: "upstream unreachable" }, { status: 502 });
    await expect(
      siweApi.getPublicCandidateProfile("0xgov:7", "0xcandidate")
    ).rejects.toBeInstanceOf(SiweApiError);
  });

  it("encodes both segments of the public candidate profile path", async () => {
    const spy = mockFetchOnce({ version: 1 }, { status: 200 });

    await siweApi.getPublicCandidateProfile("0xgov:7", "0xCandidate");

    expect(firstCall(spy).url).toBe(
      "/api/governance-indexer/api/elections/0xgov%3A7/candidate-profiles/0xCandidate?version=1"
    );
  });
});
