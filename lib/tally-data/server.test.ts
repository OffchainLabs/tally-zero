import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { indexerFetch } = vi.hoisted(() => ({ indexerFetch: vi.fn() }));
vi.mock("@/lib/indexer/server", () => ({ indexerFetch }));

const {
  getElectionAddressDisplayRecords,
  getElectionCandidate,
  getLatestElectionCandidate,
  resolveContenderPage,
} = await import("./server");

const ADDRESS = "0x358E76A0C6224dCABCe39ff395b284e7da9bf413";
const ID = "0xgovernor:5";
const elections = { elections: [{ id: ID, electionIndex: 5 }] };

beforeEach(() => {
  indexerFetch.mockReset();
});

describe("public candidate reads", () => {
  it("uses the selected election's live profile and strips registration proofs", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(
        Response.json({
          address: ADDRESS,
          electionId: ID,
          name: "Live synthetic candidate",
          version: 1,
          skillRatings: { solidity: 8 },
          createdAt: "2026-03-01T00:00:00Z",
          message: "synthetic signed statement",
          signatureHash: "0xsecret",
        })
      );
    expect(await getElectionCandidate(ADDRESS, 5)).toMatchObject({
      name: "Live synthetic candidate",
      skills: { solidity: 8 },
      electionIndex: 5,
      message: null,
      signatureHash: null,
    });
    expect(indexerFetch).toHaveBeenLastCalledWith(
      `/api/elections/0xgovernor%3A5/candidate-profiles/${ADDRESS}`,
      { cache: "no-store" }
    );
  });

  it("returns no profile for a withdrawal", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json(null));
    expect(await getElectionCandidate(ADDRESS, 5)).toBeNull();

    indexerFetch.mockResolvedValueOnce(Response.json(null));
    expect(await getLatestElectionCandidate(ADDRESS)).toBeNull();
  });

  it("links a candidate's X account only through a validated handle", async () => {
    indexerFetch
      .mockResolvedValueOnce(
        Response.json({ address: ADDRESS, twitter: "@self_handle" })
      )
      .mockResolvedValueOnce(
        Response.json({ address: ADDRESS, twitter: "https://evil.example/x" })
      );
    expect((await getLatestElectionCandidate(ADDRESS))?.twitter).toBe(
      "https://x.com/self_handle"
    );
    expect((await getLatestElectionCandidate(ADDRESS))?.twitter).toBeNull();
  });

  it("returns no profile when the indexer has none", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await getElectionCandidate(ADDRESS, 5)).toBeNull();

    indexerFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await getLatestElectionCandidate(ADDRESS)).toBeNull();
  });

  it("fails instead of reporting no candidate when the indexer is unavailable", async () => {
    indexerFetch.mockRejectedValue(new Error("offline"));
    await expect(getElectionCandidate(ADDRESS, 5)).rejects.toThrow();
    await expect(getLatestElectionCandidate(ADDRESS)).rejects.toThrow();
    await expect(getElectionAddressDisplayRecords([ADDRESS])).rejects.toThrow();
  });

  it("fails instead of reporting no candidate when the indexer errors", async () => {
    indexerFetch.mockResolvedValue(new Response("busy", { status: 503 }));
    await expect(getElectionCandidate(ADDRESS, 5)).rejects.toThrow(/503/);
    await expect(getLatestElectionCandidate(ADDRESS)).rejects.toThrow(
      /^Indexer returned HTTP 503$/
    );
    await expect(getElectionAddressDisplayRecords([ADDRESS])).rejects.toThrow(
      /503/
    );
  });

  it("fails when the profile is found but its election cannot be resolved", async () => {
    indexerFetch
      .mockResolvedValueOnce(
        Response.json({ address: ADDRESS, electionId: ID, version: 2 })
      )
      .mockResolvedValueOnce(new Response("busy", { status: 503 }));
    await expect(getLatestElectionCandidate(ADDRESS)).rejects.toThrow(/503/);
  });

  it("loads the latest profile and resolves its election using the indexer", async () => {
    indexerFetch
      .mockResolvedValueOnce(
        Response.json({
          address: ADDRESS,
          electionId: ID,
          version: 2,
          name: "Current",
        })
      )
      .mockResolvedValueOnce(Response.json(elections));
    expect(await getLatestElectionCandidate(ADDRESS)).toMatchObject({
      electionId: ID,
      electionIndex: 5,
      version: 2,
      name: "Current",
    });
  });

  it("uses the selected version's election number and edited skills from the new indexer", async () => {
    indexerFetch.mockResolvedValueOnce(Response.json({
      address: ADDRESS,
      electionId: ID,
      electionIndex: 4,
      version: 2,
      name: "Edited profile",
      skills: null,
      profileSkills: ["Solidity"],
    }));
    expect(await getLatestElectionCandidate(ADDRESS)).toMatchObject({
      electionIndex: 4,
      version: 2,
      skills: ["Solidity"],
    });
    expect(indexerFetch).toHaveBeenCalledOnce();
  });

  it("fetches display labels without falling back to bundled candidate names", async () => {
    indexerFetch.mockResolvedValueOnce(Response.json([]));
    expect(await getElectionAddressDisplayRecords([ADDRESS])).toEqual([]);
    expect(indexerFetch).toHaveBeenCalledWith(
      `/api/tally/address-display-records?addresses=${ADDRESS}`,
      { cache: "no-store", timeoutMs: 3_000 }
    );
  });
});

describe("resolveContenderPage", () => {
  const OVERRIDE = "0x0cd9e52891a0a48d45b0c61a31086be8361ef157";
  const profile = (version: number, name: string, address = ADDRESS) => ({
    address,
    electionId: ID,
    name,
    version,
    createdAt: "2026-03-01T00:00:00Z",
  });

  it("shows the version the election's public read selects, even without a v1", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(Response.json(profile(2, "Republished")));
    expect(await resolveContenderPage(ADDRESS, 5)).toMatchObject({
      kind: "show",
      candidate: { name: "Republished", version: 2, electionIndex: 5 },
      registrationSnapshot: null,
    });
    expect(indexerFetch).toHaveBeenLastCalledWith(
      `/api/elections/0xgovernor%3A5/candidate-profiles/${ADDRESS}`,
      { cache: "no-store" }
    );
  });

  it("shows a republished profile on its election page when there is no closing version", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json(profile(2, "Republished after closing")));

    expect(await resolveContenderPage(ADDRESS, 5)).toMatchObject({
      kind: "show",
      candidate: { name: "Republished after closing", version: 2 },
    });
    expect(indexerFetch).toHaveBeenLastCalledWith(
      `/api/elections/0xgovernor%3A5/candidate-profiles/${ADDRESS}?latest=1`,
      { cache: "no-store" }
    );
  });

  it("redirects the address page when its election page shows the same version", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(profile(2, "Republished")))
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(Response.json(profile(2, "Republished")));
    expect(await resolveContenderPage(ADDRESS)).toEqual({
      kind: "redirect",
      electionIndex: 5,
    });
  });

  it("keeps a post-election edit on the address page", async () => {
    indexerFetch
      .mockResolvedValueOnce(Response.json(profile(2, "Edited later")))
      .mockResolvedValueOnce(Response.json(elections))
      .mockResolvedValueOnce(Response.json(profile(1, "Voted on")));
    expect(await resolveContenderPage(ADDRESS)).toMatchObject({
      kind: "show",
      candidate: { name: "Edited later", version: 2 },
      registrationSnapshot: null,
    });
  });

  it("shows the override member's current profile over the one voted on", async () => {
    indexerFetch.mockImplementation(async (path: string) =>
      path === "/api/elections"
        ? Response.json(elections)
        : path.startsWith("/api/tally/candidates/")
          ? Response.json(profile(2, "Individual", OVERRIDE))
          : Response.json(profile(1, "Immunefi", OVERRIDE))
    );
    expect(await resolveContenderPage(OVERRIDE, 5)).toMatchObject({
      kind: "show",
      candidate: { name: "Individual", version: 2 },
      registrationSnapshot: { name: "Immunefi", version: 1 },
    });
    expect(await resolveContenderPage(OVERRIDE)).toEqual({
      kind: "redirect",
      electionIndex: 5,
    });
  });

  it("shows no profile while the indexer is unavailable", async () => {
    indexerFetch.mockRejectedValue(new Error("offline"));
    const none = { kind: "show", candidate: null, registrationSnapshot: null };
    expect(await resolveContenderPage(ADDRESS)).toEqual(none);
    expect(await resolveContenderPage(ADDRESS, 5)).toEqual(none);
    expect(await resolveContenderPage(OVERRIDE, 5)).toEqual(none);
  });
});
