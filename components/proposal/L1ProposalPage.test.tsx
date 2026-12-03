import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isL1VotingGovernor } from "@/config/governors";
import type { UseL1ProposalResult } from "@/hooks/use-l1-proposal";

import { L1ProposalVoters } from "./L1ProposalVoters";
import { ProposalPage } from "./ProposalPage";

const L1_GOVERNOR = "0x00000000000000000000000000000000000E11e1";
const VOTER = "0x1111111111111111111111111111111111111111";
const DELEGATE = "0x2222222222222222222222222222222222222222";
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
  governorTimelock: undefined as unknown,
  useL1VotingTimelock: vi.fn(),
  IndexerProposalStages: vi.fn(),
  searchParams: new URLSearchParams(),
  useL1Proposal: vi.fn(),
  useProposalById: vi.fn(),
  useQuery: vi.fn(),
}));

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
  L1VotePanel: ({
    proposalId,
    blockedReason,
  }: {
    proposalId: string;
    blockedReason?: string | null;
  }) => (
    <div
      data-testid="l1-vote-panel"
      data-proposal-id={proposalId}
      data-blocked-reason={blockedReason ?? ""}
    />
  ),
}));
// The trust hooks read Ethereum through wagmi; here the chain agrees with the indexer.
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: () => mocks.deployment,
  useL1VotingTimelock: (deployment: unknown) => {
    mocks.useL1VotingTimelock(deployment);
    return mocks.governorTimelock;
  },
  useVerifiedProposal: () => mocks.verification,
}));
// The Lifecycle tab renders beside the open Description tab, so its props can be read.
vi.mock("@/components/ui/Tabs", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const TabsContent = ({
    value,
    children,
  }: {
    value: string;
    children?: React.ReactNode;
  }) =>
    value === "description" || value === "stages" ? (
      <div>{children}</div>
    ) : null;
  return { Tabs: Pass, TabsList: Pass, TabsTrigger: Pass, TabsContent };
});
vi.mock("@/components/proposal/IndexerProposalStages", () => ({
  default: (props: unknown) => {
    mocks.IndexerProposalStages(props);
    return null;
  },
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

function renderPage(govId: string) {
  mocks.searchParams = new URLSearchParams({ govId });
  return renderToStaticMarkup(<ProposalPage proposalId="42" />);
}

describe("ProposalPage for an L1 voting proposal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useL1Proposal.mockReturnValue(l1Proposal());
    mocks.deployment = {
      data: { governor: L1_GOVERNOR },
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
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);

    expect(html).toContain('data-testid="l1-proposal-page"');
    expect(mocks.useProposalById).not.toHaveBeenCalled();
    expect(mocks.useL1Proposal).toHaveBeenCalledWith({
      proposalId: "42",
      governorAddress: L1_GOVERNOR,
      chainId: 1337,
    });
  });

  it("shows the governor, state, title and description", () => {
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);

    expect(html).toContain(">L1<");
    expect(html).toMatch(
      /data-testid="l1-proposal-state"[^>]*data-state="ACTIVE"|data-state="ACTIVE"[^>]*data-testid="l1-proposal-state"/
    );
    expect(html).toContain("Recover the bridge");
    expect(html).toContain("Move funds back.");
  });

  it("states the locked snapshot block and what it means", () => {
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);

    // The governor's read wins over the indexed block
    expect(html).toContain("Snapshot locked at L1 block");
    expect(html).toContain("150");
    expect(html).toContain("confirmed assertion at the lock");
    // No explorer for the local chain
    expect(html).not.toContain("etherscan.io/block");
  });

  it("says when the snapshot is not locked yet", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        onChain: { state: 0, snapshotLocked: false, deadlineBlock: 400 },
      })
    );
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);
    expect(html).toContain("Snapshot not locked yet");
  });

  it("gives the deadline in L1 blocks with 1s blocks locally", () => {
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);
    expect(html).toContain("Voting ends at L1 block");
    expect(html).toContain("400");
    expect(html).toContain("100 blocks to go");
  });

  it("links mainnet blocks to Etherscan", () => {
    const html = renderPage(`eip155:1:${L1_GOVERNOR}`);
    expect(html).toContain("https://etherscan.io/block/150");
    expect(html).toContain("https://etherscan.io/block/400");
  });

  it("shows tallies and mounts the vote panel", () => {
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);
    expect(html).toContain('data-testid="l1-tallies"');
    expect(html).toContain("2 voters");
    expect(html).toContain('data-testid="l1-vote-panel"');
  });

  it("warns when the indexer's text differs from Ethereum's, shows Ethereum's, and leaves voting on", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        entry: {
          ...l1Proposal().entry!,
          description: "# Harmless housekeeping\n\nNothing to see.",
        },
      })
    );
    const html = renderPage(`eip155:1337:${L1_GOVERNOR}`);

    expect(html).toContain('data-testid="l1-proposal-mismatch"');
    expect(html).toContain("Recover the bridge");
    expect(html).not.toContain("Harmless housekeeping");
    expect(html).not.toMatch(/voting is disabled/i);
    expect(html).toContain('data-blocked-reason=""');
  });

  it("refuses a governor in the link that is not the pinned one, before reading or registering it", () => {
    const html = renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);

    expect(html).toContain("does not recognize");
    expect(html).toContain(FOREIGN_GOVERNOR);
    expect(html).not.toContain('data-testid="l1-proposal-page"');
    expect(html).not.toContain('data-testid="l1-vote-panel"');
    expect(mocks.useL1Proposal).not.toHaveBeenCalled();
    expect(isL1VotingGovernor(FOREIGN_GOVERNOR)).toBe(false);
  });

  it("reads and registers the pinned governor as before", () => {
    const html = renderPage(`eip155:1337:${L1_GOVERNOR.toLowerCase()}`);

    expect(html).toContain('data-testid="l1-proposal-page"');
    expect(mocks.useL1Proposal).toHaveBeenCalledWith({
      proposalId: "42",
      governorAddress: L1_GOVERNOR.toLowerCase(),
      chainId: 1337,
    });
    expect(isL1VotingGovernor(L1_GOVERNOR)).toBe(true);
  });

  it("gives the Lifecycle tab the pinned governor's timelock", () => {
    const governorTimelock = {
      address: "0x0000000000000000000000000000000000000Ae1",
      chainId: 1337,
    };
    mocks.governorTimelock = governorTimelock;
    renderPage(`eip155:1337:${L1_GOVERNOR.toLowerCase()}`);

    expect(mocks.useL1VotingTimelock).toHaveBeenCalledWith({
      governor: L1_GOVERNOR,
    });
    expect(mocks.IndexerProposalStages).toHaveBeenCalledWith(
      expect.objectContaining({ governorType: "l1", governorTimelock })
    );
    mocks.governorTimelock = undefined;
  });

  it("waits for the pinned deployment before reading the governor", () => {
    mocks.deployment = { data: undefined, isLoading: true };
    renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);

    expect(mocks.useL1Proposal).not.toHaveBeenCalled();
    expect(isL1VotingGovernor(FOREIGN_GOVERNOR)).toBe(false);
  });

  it("with no pinned deployment, reads the link's governor as before", () => {
    mocks.deployment = { data: null, isLoading: false };
    const html = renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);

    expect(html).toContain('data-testid="l1-proposal-page"');
    expect(mocks.useL1Proposal).toHaveBeenCalledWith({
      proposalId: "42",
      governorAddress: FOREIGN_GOVERNOR,
      chainId: 1337,
    });
  });

  it("reports a missing proposal", () => {
    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null }));
    // Ethereum has no such proposal either.
    mocks.verification = {
      data: undefined,
      isError: true,
      isPending: false,
      error: new Error("no ProposalCreated event"),
    };
    expect(renderPage(`eip155:1:${L1_GOVERNOR}`)).toContain(
      "Proposal not found"
    );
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
