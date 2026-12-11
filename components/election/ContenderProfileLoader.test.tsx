// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS } from "@/config/security-council";
import { SiweApiError } from "@/lib/siwe/client";
import type { CandidateProfileVersion } from "@/lib/siwe/types";
import type { TallyElectionCandidate } from "@/lib/tally-data/types";

import { ContenderProfileLoader } from "./ContenderProfileLoader";

const api = vi.hoisted(() => ({
  listElections: vi.fn(),
  getPublicCandidateProfile: vi.fn(),
  getLegacyCandidate: vi.fn(),
}));

vi.mock("@/lib/siwe/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/siwe/client")>()),
  siweApi: api,
}));

// The renderer is out of scope here; the stub shows what the loader handed it.
vi.mock("@/components/election/ContenderProfile", () => ({
  ContenderProfile: ({
    candidate,
    showVoting = true,
  }: {
    candidate: TallyElectionCandidate | null;
    showVoting?: boolean;
  }) => (
    <div
      data-testid="profile"
      data-candidate={JSON.stringify(candidate)}
      data-voting={showVoting}
    >
      {candidate ? `${candidate.name}|${candidate.title}` : "fallback"}
    </div>
  ),
}));

const ADDRESS = "0x358E76A0C6224dCABCe39ff395b284e7da9bf413";
const ELECTION_4 = "0xgov:4";
const ELECTION_5 = "0xgov:5";

const picked: TallyElectionCandidate = {
  address: ADDRESS,
  name: "Older run, edited",
  title: "Picked title",
  twitter: "https://x.com/picked",
  type: null,
  representative: null,
  motivation: "Older statement",
  experience: null,
  skills: null,
  projects: null,
  country: null,
  registeredAt: "2026-03-22T00:00:00Z",
  electionId: ELECTION_4,
  electionIndex: 4,
  version: 2,
  message: null,
  signatureHash: null,
};

const liveProfile = (
  electionId: string,
  overrides: Partial<CandidateProfileVersion> = {}
): CandidateProfileVersion => ({
  address: ADDRESS.toLowerCase(),
  electionId,
  version: 1,
  createdAt: "2026-10-01T00:00:00Z",
  name: "Live name",
  title: null,
  twitter: null,
  type: null,
  representative: null,
  motivation: null,
  experience: null,
  skills: null,
  projects: null,
  country: null,
  ...overrides,
});

/** The live record the indexer serves for a server-picked candidate. */
const liveOf = (
  candidate: TallyElectionCandidate,
  overrides: Partial<CandidateProfileVersion> = {}
): CandidateProfileVersion =>
  liveProfile(candidate.electionId!, {
    address: candidate.address.toLowerCase(),
    version: candidate.version,
    name: candidate.name,
    title: candidate.title,
    twitter: candidate.twitter,
    motivation: candidate.motivation,
    ...overrides,
  });

/** Serve a profile only for the elections listed in `profiles`. */
function indexer(profiles: Record<string, CandidateProfileVersion>) {
  api.getPublicCandidateProfile.mockImplementation((electionId: string) =>
    Promise.resolve(profiles[electionId] ?? null)
  );
}

function renderLoader(
  initialCandidate: TallyElectionCandidate | null,
  address = ADDRESS,
  registrationSnapshot?: TallyElectionCandidate
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ContenderProfileLoader
        address={address}
        initialCandidate={initialCandidate}
        registrationSnapshot={registrationSnapshot}
      />
    </QueryClientProvider>
  );
}

const shown = () =>
  JSON.parse(screen.getByTestId("profile").getAttribute("data-candidate")!);

beforeEach(() => {
  api.listElections.mockReset();
  api.getPublicCandidateProfile.mockReset();
});

afterEach(cleanup);

describe("ContenderProfileLoader", () => {
  it("shows the server's pick without another election's fields", async () => {
    indexer({
      [ELECTION_4]: liveOf(picked),
      [ELECTION_5]: liveProfile(ELECTION_5, { name: "Newer run" }),
    });
    renderLoader(picked);

    await waitFor(() =>
      expect(api.getPublicCandidateProfile).toHaveBeenCalledWith(
        ELECTION_4,
        ADDRESS,
        2
      )
    );
    await waitFor(() => expect(shown()).toEqual(picked));
    expect(api.getPublicCandidateProfile).toHaveBeenCalledTimes(1);
    expect(api.listElections).not.toHaveBeenCalled();
  });

  it("drops a restored server profile once the election's live read finds none", async () => {
    // Back/Forward can restore a server payload from before the withdrawal.
    indexer({ [ELECTION_5]: liveProfile(ELECTION_5) });
    renderLoader({ ...picked, name: "Withdrawn" });
    expect(screen.queryByText("Withdrawn", { exact: false })).toBeNull();

    await waitFor(() =>
      expect(screen.getByTestId("profile").textContent).toBe("fallback")
    );
    expect(screen.queryByText("Withdrawn", { exact: false })).toBeNull();
  });

  it("drops the server profile when the election's live read fails", async () => {
    // The read cannot tell an outage from a withdrawal, so it shows nothing.
    api.getPublicCandidateProfile.mockRejectedValue(
      new SiweApiError(503, "unavailable", "unavailable")
    );
    renderLoader({ ...picked, name: "Withdrawn" });

    await waitFor(() =>
      expect(screen.getByTestId("profile").textContent).toBe("fallback")
    );
    expect(screen.queryByText("Withdrawn", { exact: false })).toBeNull();
  });

  it("shows the live content when it differs from the server copy", async () => {
    // A replacement published after a withdrawal can reuse the version number.
    indexer({
      [ELECTION_4]: liveOf(picked, {
        name: "Replacement",
        title: null,
        twitter: "replacement",
        motivation: null,
        skills: ["solidity"],
      }),
    });
    renderLoader({ ...picked, name: "Withdrawn" });

    await waitFor(() =>
      expect(shown()).toMatchObject({
        name: "Replacement",
        title: null,
        twitter: "https://x.com/replacement",
        motivation: null,
        skills: ["solidity"],
        electionId: ELECTION_4,
        version: 2,
      })
    );
    expect(screen.queryByText("Withdrawn", { exact: false })).toBeNull();
  });

  it("shows the live skill ratings the indexer serves", async () => {
    indexer({
      [ELECTION_4]: {
        ...liveOf(picked),
        skillRatings: { solidity: 8 },
      } as CandidateProfileVersion,
    });
    renderLoader(picked);

    await waitFor(() =>
      expect(shown()).toMatchObject({ skills: { solidity: 8 } })
    );
  });

  it("withholds a profile without an election to verify", async () => {
    const legacy = { ...picked, electionId: undefined };
    renderLoader(legacy);
    await act(async () => {});
    expect(shown()).toBeNull();
    expect(api.getPublicCandidateProfile).not.toHaveBeenCalled();
  });

  it("leaves the renderer's own fallback when the server found no profile", async () => {
    renderLoader(null);
    await act(async () => {});
    expect(screen.getByTestId("profile").textContent).toBe("fallback");
    expect(api.getPublicCandidateProfile).not.toHaveBeenCalled();
  });

  it("shows a legacy profile only after a fresh unversioned read", async () => {
    const legacy = { ...picked, electionId: undefined, version: undefined };
    api.getLegacyCandidate.mockResolvedValueOnce(legacy);
    renderLoader(legacy);
    expect(shown()).toBeNull();
    await waitFor(() => expect(shown()).toMatchObject({ name: legacy.name }));
    expect(api.getLegacyCandidate).toHaveBeenCalledWith(ADDRESS);
  });

  it("ignores a server profile for another address", async () => {
    renderLoader(picked, "0x0000000000000000000000000000000000000001");
    await act(async () => {});
    expect(screen.getByTestId("profile").textContent).toBe("fallback");
  });
});

describe("ContenderProfileLoader for Alejandro's individual membership", () => {
  const address = INDIVIDUAL_MEMBERSHIP_OVERRIDE_ADDRESS;
  const current: TallyElectionCandidate = {
    ...picked,
    address,
    name: "Current member",
    title: "Individual",
  };
  const original: TallyElectionCandidate = {
    ...picked,
    address,
    name: "Immunefi",
    title: "Immunefi",
    version: 1,
  };

  it("preserves the original submission alongside current membership", async () => {
    api.getPublicCandidateProfile.mockImplementation(
      async (_election, _address, version) =>
        liveOf(version === 1 ? original : current)
    );
    renderLoader(current, address, original);

    const currentSection = await screen.findByRole("region", {
      name: "Current Council membership",
    });
    const summary = await screen.findByText(
      "Original candidate profile — Immunefi"
    );
    const originalSection = summary.closest("details")!;
    expect(originalSection.open).toBe(false);
    fireEvent.click(
      within(originalSection).getByText("Original candidate profile — Immunefi")
    );
    expect(originalSection.open).toBe(true);
    await act(async () => {});
    const originalProfile = within(originalSection).getByTestId("profile");
    expect(within(currentSection).getByTestId("profile").textContent).toBe(
      "Current member|Individual"
    );
    expect(originalProfile.getAttribute("data-voting")).toBe("false");
    expect(JSON.parse(originalProfile.getAttribute("data-candidate")!)).toEqual(
      original
    );
  });

  it("hides the archived profile when only the replacement is still published", async () => {
    api.getPublicCandidateProfile.mockImplementation(
      async (_election, _address, version) =>
        version === 1 ? null : liveOf(current)
    );
    renderLoader(current, address, original);

    await screen.findByText("Current member|Individual");
    expect(screen.queryByText(/Original candidate profile/)).toBeNull();
  });

  it("does not show another address's registration snapshot", async () => {
    indexer({ [ELECTION_4]: liveProfile(ELECTION_4) });
    renderLoader(picked, ADDRESS, original);
    await act(async () => {});
    expect(screen.queryByText(/Original candidate profile/)).toBeNull();
  });

  it("ignores a registration snapshot for any member other than Alejandro", async () => {
    indexer({ [ELECTION_4]: liveProfile(ELECTION_4) });
    renderLoader(picked, ADDRESS, { ...picked, name: "Another original" });
    await act(async () => {});
    expect(screen.queryByText(/Original candidate profile/)).toBeNull();
    expect(screen.queryByText(/Alejandro/)).toBeNull();
  });
});
