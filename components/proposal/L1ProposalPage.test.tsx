import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isL1VotingGovernor } from "@/config/governors";
import type { UseL1ProposalResult } from "@/hooks/use-l1-proposal";
import { ProposalNotFoundError } from "@/lib/l1-voting/proposal";

import { L1ProposalVoters } from "./L1ProposalVoters";
import { ProposalPage } from "./ProposalPage";

const L1_GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const VOTER = "0x1111111111111111111111111111111111111111";
const DELEGATE = "0x2222222222222222222222222222222222222222";
const LOCAL_GOV_ID = `eip155:1337:${L1_GOVERNOR}`;

const FOREIGN_GOVERNOR = "0x000000000000000000000000000000000000f0e1";

// The governor ids here are on the local testnode L1 (1337), which a build
// only accepts with NEXT_PUBLIC_LOCAL_CHAINS=1.
vi.hoisted(() => {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_CHAINS", "1");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const mocks = vi.hoisted(() => ({
  verification: null as unknown,
  deployment: null as unknown,
  searchParams: new URLSearchParams(),
  knownDeployment: vi.fn(),
  useL1Proposal: vi.fn(),
  useProposalById: vi.fn(),
  useQuery: vi.fn(),
}));

// renderToStaticMarkup cannot wait for a suspended import. Exercise the real
// route and L1 page with the chunk already available, as it is after loading.
vi.mock("next/dynamic", async () => {
  const { L1ProposalPage } = await import("./L1ProposalPage");
  return { default: () => L1ProposalPage };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => mocks.searchParams,
}));
vi.mock("@/hooks/use-l1-proposal", () => ({
  useL1Proposal: mocks.useL1Proposal,
}));
vi.mock("@/hooks/use-proposal-by-id", () => ({
  useProposalById: mocks.useProposalById,
}));
// The Arbitrum One page's tab model; never rendered on this branch
vi.mock("@/components/container/VoteModel", () => ({ default: () => null }));
vi.mock("@/components/proposal/ProposalVoteCard", () => ({
  ProposalVoteCard: () => null,
}));
vi.mock("@/components/l1-voting/L1VotePanel", () => ({
  L1VotePanel: () => <div data-testid="l1-vote-panel" />,
}));
// The trust hooks read Ethereum through wagmi; here the chain agrees with the indexer.
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: () => mocks.deployment,
  useVerifiedProposal: () => mocks.verification,
}));
vi.mock("@/lib/l1-voting/pins", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/pins")>()),
  knownDeployment: mocks.knownDeployment,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: mocks.useQuery,
}));
vi.mock("@/lib/tally-data/client", () => ({
  getTallyDataClient: vi.fn(),
  useAddressDisplayRecords: () =>
    new Map([[DELEGATE, { label: "Delegate Dee" }]]),
}));

function l1Proposal(
  overrides: Partial<UseL1ProposalResult> = {}
): UseL1ProposalResult {
  return {
    entry: {
      proposalId: "42",
      governorAddress: L1_GOVERNOR.toLowerCase(),
      governorType: "L1_VOTING",
      chainId: 1337,
      snapshotLocked: true,
      executionPhase: null,
      executionCancelled: false,
      quorum: "1000000000000000000000",
      snapshotBlock: 120,
      state: "Active",
      proposer: VOTER,
      description: "# Recover the bridge\n\nMove funds back.",
    },
    voteSummary: {
      for: { voterCount: 2, weight: "3000000000000000000000" },
      against: { voterCount: 1, weight: "1000000000000000000000" },
      abstain: { voterCount: 0, weight: "0" },
      totalCount: 3,
    },
    onChain: {
      state: 1,
      snapshotBlock: 150,
      deadlineBlock: 400,
      snapshotLocked: true,
    },
    currentBlock: 300,
    isLoading: false,
    error: null,
    ...overrides,
  };
}

function renderPage(govId = LOCAL_GOV_ID, params: Record<string, string> = {}) {
  mocks.searchParams = new URLSearchParams({ govId, ...params });
  return renderToStaticMarkup(<ProposalPage proposalId="42" />);
}
describe("ProposalPage for an L1 voting proposal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.knownDeployment.mockReturnValue(undefined);
    mocks.useL1Proposal.mockReturnValue(l1Proposal());
    mocks.deployment = {
      data: { governor: L1_GOVERNOR, l1ChainId: 1337 },
      isLoading: false,
    };
    mocks.verification = {
      data: {
        proposal: { description: "# Recover the bridge\n\nMove funds back." },
        actions: [],
      },
      isError: false,
      isPending: false,
      error: null,
    };
  });

  it("loads from the indexer and the L1 chain, never the L2 path", () => {
    const html = renderPage();

    expect(html).toContain('data-testid="l1-proposal-page"');
    expect(mocks.useProposalById).not.toHaveBeenCalled();
    expect(mocks.useL1Proposal).toHaveBeenCalledWith({
      proposalId: "42",
      governorAddress: L1_GOVERNOR,
      chainId: 1337,
    });
  });

  it("shows the governor, state, title and description", () => {
    const html = renderPage();

    expect(html).toContain(">L1<");
    expect(html).toMatch(
      /data-testid="l1-proposal-state"[^>]*data-state="ACTIVE"|data-state="ACTIVE"[^>]*data-testid="l1-proposal-state"/
    );
    expect(html).toContain("Recover the bridge");
    expect(html).toContain("Move funds back.");
    expect(html).not.toContain('data-testid="l1-proposal-checking"');
  });

  it("states the locked snapshot block and what it means", () => {
    const html = renderPage();

    // The governor's read wins over the indexed block
    expect(html).toContain("Snapshot locked at L1 block");
    expect(html).toContain("150");
    expect(html).toContain("confirmed assertion at the lock");
    // The local L1 links to the mainnet explorer
    expect(html).toContain("etherscan.io/block/150");
  });

  it("says when the snapshot is not locked yet", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        onChain: { state: 0, snapshotLocked: false, deadlineBlock: 400 },
      })
    );
    const html = renderPage();
    expect(html).toContain("Snapshot not locked yet");
  });

  it("says the snapshot never locked once voting has ended without a first vote", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        onChain: { state: 3, snapshotLocked: false, deadlineBlock: 250 },
      })
    );
    const html = renderPage();
    expect(html).toContain("Snapshot never locked");
    expect(html).toContain(
      "Voting ended without a first vote, so no votes count."
    );
    expect(html).not.toContain("Votes open once");
  });

  it("shows no snapshot or deadline for a canceled proposal", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        onChain: { state: 2, snapshotLocked: false, deadlineBlock: 400 },
      })
    );
    const html = renderPage();
    expect(html).toContain('data-state="CANCELED"');
    expect(html).not.toContain('data-testid="l1-snapshot"');
    expect(html).not.toContain('data-testid="l1-deadline"');
  });

  it("keeps the snapshot and the deadline of a proposal canceled after its vote", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        onChain: {
          state: 2,
          snapshotBlock: 150,
          snapshotLocked: true,
          deadlineBlock: 250,
        },
      })
    );
    const html = renderPage();
    expect(html).toContain('data-state="CANCELED"');
    expect(html).toContain("Snapshot locked at L1 block");
    expect(html).toContain("Voting ended at L1 block");
  });

  it("says it is reading the snapshot until the governor or the indexer says whether it is locked", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({ entry: null, onChain: {} })
    );
    const html = renderPage();
    expect(html).toContain("Reading the snapshot...");
    expect(html).not.toContain("not locked yet");
    expect(html).not.toContain("Votes open once");
  });

  it("gives the deadline in L1 blocks with 1s blocks locally", () => {
    const html = renderPage();
    expect(html).toContain("Voting ends at L1 block");
    expect(html).toContain("400");
    expect(html).toContain("100 blocks to go");
  });

  it("links mainnet blocks to Etherscan", () => {
    mocks.deployment = { data: { governor: L1_GOVERNOR, l1ChainId: 1 } };
    const html = renderPage(`eip155:1:${L1_GOVERNOR}`);
    expect(html).toContain("https://etherscan.io/block/150");
    expect(html).toContain("https://etherscan.io/block/400");
  });

  it("shows tallies and mounts the vote panel", () => {
    const html = renderPage();
    expect(html).toContain('data-testid="l1-tallies"');
    expect(html).toContain("2 voters");
    expect(html).toContain('data-testid="l1-vote-panel"');
  });

  it("rejects the pinned address on a different chain", () => {
    const html = renderPage(`eip155:1:${L1_GOVERNOR}`);
    expect(html).toContain("Unknown governor");
    expect(html).not.toContain('data-testid="l1-vote-panel"');
    expect(mocks.useL1Proposal).not.toHaveBeenCalled();
  });

  it.each(["fetching", "paused"])(
    "waits for the deployment while its first read is %s",
    (fetchStatus) => {
      mocks.deployment = {
        data: undefined,
        isLoading: fetchStatus === "fetching",
        fetchStatus,
      };
      renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);
      expect(mocks.useL1Proposal).not.toHaveBeenCalled();
      expect(isL1VotingGovernor(FOREIGN_GOVERNOR)).toBe(false);
    }
  );

  it("reports a missing proposal", () => {
    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null }));
    // Ethereum has no such proposal either.
    mocks.verification = {
      isError: true,
      error: new ProposalNotFoundError(BigInt(42), L1_GOVERNOR),
    };
    const html = renderPage();
    expect(html).toContain("Proposal not found");
    expect(html).not.toContain("Try again");
  });
});

describe("L1ProposalVoters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("names the L2 delegate each L1 voter cast for", () => {
    mocks.useQuery.mockReturnValue({
      data: [
        {
          proposalId: "42",
          governorAddress: L1_GOVERNOR,
          support: 1,
          weight: "3000000000000000000000",
          blockNumber: 310,
          voter: VOTER,
          delegate: DELEGATE,
          display: {
            address: VOTER,
            label: null,
            title: null,
            picture: null,
            profileUrl: null,
            source: "address",
          },
        },
      ],
      isPending: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <L1ProposalVoters proposalId="42" governorAddress={L1_GOVERNOR} />
    );

    expect(html).toContain(`title="${VOTER}"`);
    expect(html).toContain("for Delegate Dee");
    expect(html).toContain(`title="${DELEGATE}"`);
    expect(html).toContain("For");
  });
});
