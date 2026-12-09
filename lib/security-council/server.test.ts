import { beforeEach, describe, expect, it, vi } from "vitest";

const { readContract, getElectionAddressDisplayRecords } = vi.hoisted(() => ({
  readContract: vi.fn(),
  getElectionAddressDisplayRecords: vi.fn(),
}));

vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
}));
vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  createPublicClient: () => ({ readContract }),
}));
vi.mock("@/lib/tally-data/server", () => ({
  getElectionAddressDisplayRecords,
}));

const { getSecurityCouncilSnapshot } = await import("./server");

const FIRST = "0x0000000000000000000000000000000000000001";
const SECOND = "0x0000000000000000000000000000000000000002";

beforeEach(() => {
  readContract.mockReset();
  getElectionAddressDisplayRecords.mockReset();
  readContract.mockImplementation(({ functionName }) => {
    switch (functionName) {
      case "getFirstCohort":
        return Promise.resolve([FIRST]);
      case "getSecondCohort":
        return Promise.resolve([SECOND]);
      case "electionCount":
        return Promise.resolve(BigInt(4));
      default:
        return Promise.resolve(BigInt(1_700_000_000));
    }
  });
});

describe("getSecurityCouncilSnapshot", () => {
  it("keeps the on-chain roster when the display labels cannot be read", async () => {
    getElectionAddressDisplayRecords.mockRejectedValue(
      new Error("Indexer /api/tally/address-display-records returned 503")
    );

    const snapshot = await getSecurityCouncilSnapshot();

    expect(snapshot.firstCohort).toEqual([
      { address: FIRST, label: null, title: null, profileUrl: null },
    ]);
    expect(snapshot.secondCohort).toEqual([
      { address: SECOND, label: null, title: null, profileUrl: null },
    ]);
    expect(snapshot.firstCohortTermEnd).not.toBeNull();
  });

  it("labels members from the indexer when it answers", async () => {
    getElectionAddressDisplayRecords.mockResolvedValue([
      {
        address: FIRST,
        label: "Member",
        title: "Title",
        picture: null,
        profileUrl: "/security-council/contender/0x01",
        source: "candidate",
      },
    ]);

    const snapshot = await getSecurityCouncilSnapshot();

    expect(snapshot.firstCohort[0]).toMatchObject({
      label: "Member",
      title: "Title",
    });
  });
});
