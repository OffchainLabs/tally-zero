// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { HttpRequestError, LimitExceededRpcError, RpcRequestError } from "viem";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { isL1VotingGovernor } from "@/config/governors";
import type { UseL1ProposalResult } from "@/hooks/use-l1-proposal";
import { ProposalNotFoundError } from "@/lib/l1-voting/proposal";
import { DeploymentCheckError } from "@/lib/l1-voting/trust";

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
  useVerifiedProposal: vi.fn(),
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
  L1VotePanel: ({
    proposalId,
    blockedReason,
    blockedPending,
  }: {
    proposalId: string;
    blockedReason?: string | null;
    blockedPending?: boolean;
  }) => (
    <div
      data-testid="l1-vote-panel"
      data-proposal-id={proposalId}
      data-blocked-reason={blockedReason ?? ""}
      data-blocked-pending={String(!!blockedPending)}
    />
  ),
}));
// The trust hooks read Ethereum through wagmi; here the chain agrees with the indexer.
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: () => mocks.deployment,
  useVerifiedProposal: (...args: unknown[]) => {
    mocks.useVerifiedProposal(...args);
    return mocks.verification;
  },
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

function pendingVerification() {
  mocks.verification = {
    data: undefined,
    isError: false,
    isPending: true,
    error: null,
  };
}

function failWith(error: Error, refetch?: () => void) {
  mocks.verification = {
    data: undefined,
    isError: true,
    isPending: false,
    error,
    refetch,
  };
}

function logRequestError() {
  return new HttpRequestError({
    url: "https://rpc.example/v2/KEY123",
    status: 429,
    body: { method: "eth_getLogs", params: [] },
  });
}

function expectRetry(refetch: () => void) {
  const { getByRole } = render(<ProposalPage proposalId="42" />);
  fireEvent.click(getByRole("button", { name: "Try again" }));
  expect(refetch).toHaveBeenCalledTimes(1);
}

describe("ProposalPage for an L1 voting proposal", () => {
  afterEach(cleanup);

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

  it("starts the Ethereum check at the indexer's creation block, once the entry has loaded", () => {
    const entry = l1Proposal().entry!;
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({ entry: { ...entry, createdAtBlock: 77 } })
    );
    renderPage();
    expect(mocks.useVerifiedProposal).toHaveBeenLastCalledWith(
      "42",
      { governor: L1_GOVERNOR, l1ChainId: 1337 },
      77
    );

    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null }));
    renderPage();
    expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeNull();

    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({ entry: null, isLoading: true })
    );
    renderPage();
    expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeUndefined();
  });

  it("starts the Ethereum check without the creation block once the indexer has been pending for a while", () => {
    vi.useFakeTimers();
    try {
      mocks.useL1Proposal.mockReturnValue(
        l1Proposal({ entry: null, isLoading: true })
      );
      mocks.searchParams = new URLSearchParams({
        govId: LOCAL_GOV_ID,
      });
      const { rerender } = render(<ProposalPage proposalId="42" />);
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeUndefined();

      act(() => vi.advanceTimersByTime(2_999));
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeUndefined();

      act(() => vi.advanceTimersByTime(1));
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeNull();

      // Another proposal waits for its own entry
      rerender(<ProposalPage proposalId="43" />);
      expect(mocks.useVerifiedProposal.mock.lastCall?.[0]).toBe("43");
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeUndefined();

      // An entry that answers later still passes its creation block
      mocks.useL1Proposal.mockReturnValue(
        l1Proposal({ entry: { ...l1Proposal().entry!, createdAtBlock: 77 } })
      );
      rerender(<ProposalPage proposalId="43" />);
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBe(77);
    } finally {
      vi.useRealTimers();
    }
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

  it("warns when the indexer's text differs from Ethereum's, shows Ethereum's, and leaves voting on", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        entry: {
          ...l1Proposal().entry!,
          description: "# Harmless housekeeping\n\nNothing to see.",
        },
      })
    );
    const html = renderPage();

    expect(html).toContain('data-testid="l1-proposal-mismatch"');
    expect(html).toContain("Recover the bridge");
    expect(html).not.toContain("Harmless housekeeping");
    expect(html).not.toMatch(/voting is disabled/i);
    expect(html).toContain('data-blocked-reason=""');
  });

  it("labels the indexer's text as not yet confirmed while the Ethereum check runs", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({
        entry: {
          ...l1Proposal().entry!,
          description: "# Harmless housekeeping\n\nNothing to see.",
        },
      })
    );
    pendingVerification();
    const checking = renderPage();
    expect(checking).toContain('data-testid="l1-proposal-checking"');
    expect(checking).toContain(
      "Not yet confirmed on Ethereum: the text below is from the indexer."
    );
    expect(checking).toContain("Nothing to see.");
    // The vote panel shows the check as loading, not as a stop.
    expect(checking).toContain('data-blocked-pending="true"');

    // A failed check says so in its own line instead.
    failWith(new Error("HTTP request failed. Status: 429"));
    const failed = renderPage();
    expect(failed).toContain('data-testid="l1-proposal-unverified"');
    expect(failed).not.toContain('data-testid="l1-proposal-checking"');
    expect(failed).toContain('data-blocked-pending="false"');
  });

  it("disables voting in the panel until Ethereum confirms the proposal", () => {
    pendingVerification();
    expect(renderPage()).toContain(
      'data-blocked-reason="Checking the proposal&#x27;s content on Ethereum…"'
    );

    failWith(new Error("HTTP request failed. Status: 429"));
    expect(renderPage()).toContain(
      'data-blocked-reason="Could not confirm this proposal&#x27;s content on Ethereum (HTTP request failed. Status: 429), so voting is disabled."'
    );
  });

  it.each([
    [
      "says the indexer is down only when its request failed",
      { error: "Governance indexer request failed: 502" },
      "l1-proposal-indexer-down",
    ],
    [
      "says the indexer has not recorded a proposal it answered no entry for",
      {},
      "l1-proposal-not-indexed",
    ],
    [
      "says nothing about the indexer while its first request is pending",
      { isLoading: true },
      null,
    ],
  ])("with no indexer entry, %s", (_, over, shown) => {
    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null, ...over }));
    const html = renderPage();

    expect(html).toContain('data-testid="l1-proposal-verified"');
    for (const id of ["l1-proposal-indexer-down", "l1-proposal-not-indexed"])
      expect(html.includes(`data-testid="${id}"`)).toBe(id === shown);
    // Whether voting is open is the vote panel's to say: the proposal may be closed.
    expect(html).not.toContain("Voting still works");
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

  it("stops when the pinned deployment doesn't match the chain", () => {
    mocks.knownDeployment.mockReturnValue({
      governor: L1_GOVERNOR,
      l1ChainId: 1337,
    });
    mocks.deployment = {
      data: undefined,
      isLoading: false,
      error: new DeploymentCheckError(["rollup: pinned A, chain says B"]),
    };
    const html = renderPage();

    expect(html).toContain("L1 voting is paused");
    expect(html).toContain("don&#x27;t match what your Ethereum RPC reports");
    // Settings exist only in dev mode. No "?" before it: a proposal's address already has one.
    expect(html).toContain(
      "add devmode=true to this page&#x27;s address and check it in Settings."
    );
    expect(html).not.toContain("Try again");
    expect(html).not.toContain('data-testid="l1-vote-panel"');
    expect(mocks.useL1Proposal).not.toHaveBeenCalled();
  });

  it("stops when the deployment can't be loaded, rather than reading the link's governor", () => {
    const refetch = vi.fn();
    mocks.deployment = {
      data: undefined,
      isLoading: false,
      error: new Error("RPC down"),
      refetch,
    };
    const html = renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);

    // A failed read is not a pause: it says what failed and can be tried again.
    expect(html).toContain(
      "Couldn&#x27;t check the L1 voting contracts on Ethereum: RPC down"
    );
    expect(html).not.toContain("L1 voting is paused");
    expect(mocks.useL1Proposal).not.toHaveBeenCalled();

    expectRetry(refetch);
  });

  it("shows a failed deployment read's viem error without the RPC URL", () => {
    mocks.deployment = {
      data: undefined,
      isLoading: false,
      error: new HttpRequestError({
        url: "https://rpc.example/v2/KEY123",
        status: 503,
      }),
      refetch: vi.fn(),
    };
    const html = renderPage();

    expect(html).toContain(
      "Couldn&#x27;t check the L1 voting contracts on Ethereum: HTTP request failed."
    );
    expect(html).not.toContain("KEY123");
  });

  it("with no pinned deployment, reads the link's governor as before", () => {
    mocks.deployment = { data: null, isLoading: false };
    // The Ethereum check is disabled without a deployment, so it stays pending with no data.
    pendingVerification();
    const html = renderPage(`eip155:1337:${FOREIGN_GOVERNOR}`);

    expect(html).toContain('data-testid="l1-proposal-page"');
    expect(mocks.useL1Proposal).toHaveBeenCalledWith({
      proposalId: "42",
      governorAddress: FOREIGN_GOVERNOR,
      chainId: 1337,
    });

    // The actions are read by that check, so there is no Actions tab to wait on it.
    const { queryByRole } = render(<ProposalPage proposalId="42" />);
    expect(queryByRole("tab", { name: "Description" })).not.toBeNull();
    expect(queryByRole("tab", { name: "Actions" })).toBeNull();
  });

  describe("with a pinned deployment, before its check of the contracts has passed", () => {
    beforeEach(() => {
      // A pin on every chain: only the one on this app's L1 (1337 here) counts.
      mocks.knownDeployment.mockImplementation((l1ChainId: number) => ({
        governor: L1_GOVERNOR,
        l1ChainId,
      }));
      // The content check needs the checked deployment, so it has not started.
      pendingVerification();
    });

    it("shows the pinned governor's proposal from the indexer while the check runs, with voting waiting", () => {
      mocks.deployment = { data: undefined, error: null };
      const html = renderPage();

      expect(html).toContain("Recover the bridge");
      expect(html).toContain("Move funds back.");
      expect(html).toContain('data-testid="l1-proposal-checking"');
      expect(html).toContain('data-blocked-pending="true"');
      expect(html).toContain(
        'data-blocked-reason="Checking the proposal&#x27;s content on Ethereum…"'
      );
      expect(mocks.useVerifiedProposal.mock.lastCall?.[1]).toBeUndefined();
    });

    it("shows it when the check can't read Ethereum, with voting off, and can check again", () => {
      const refetch = vi.fn();
      mocks.deployment = { data: undefined, error: logRequestError(), refetch };
      const html = renderPage();

      expect(html).toContain("Move funds back.");
      expect(html).toContain(
        "Could not confirm this proposal on Ethereum: HTTP request failed. Status 429 (rate limited)."
      );
      expect(html).not.toContain('data-testid="l1-proposal-checking"');
      expect(html).toContain('data-blocked-pending="false"');
      expect(html).toContain(
        "(HTTP request failed. Status 429 (rate limited).), so voting is disabled."
      );
      expect(html).not.toContain("KEY123");

      expectRetry(refetch);
    });

    it.each([
      ["another governor", `eip155:1337:${FOREIGN_GOVERNOR}`],
      [
        "the pinned address on a chain that is not this app's L1",
        `eip155:1:${L1_GOVERNOR}`,
      ],
    ])("reads nothing for %s until the check has passed", (_, govId) => {
      for (const deployment of [
        { data: undefined, error: null },
        { data: undefined, error: new Error("RPC down"), refetch: vi.fn() },
      ]) {
        mocks.deployment = deployment;
        const html = renderPage(govId);
        expect(html).not.toContain('data-testid="l1-proposal-page"');
        expect(mocks.useL1Proposal).not.toHaveBeenCalled();
      }
    });
  });

  describe("when the proposal could not be confirmed", () => {
    const ADVICE =
      "If your Ethereum RPC limits log ranges, lower the L1 block range in RPC settings.";

    it("says why, and in dev mode what to try for a log range cap", () => {
      failWith(new Error("eth_getLogs is limited to a 500 block range"));
      const html = renderPage(LOCAL_GOV_ID, {
        devmode: "true",
      });
      expect(html).toContain('data-testid="l1-proposal-unverified"');
      expect(html).toContain(
        "Could not confirm this proposal on Ethereum: eth_getLogs is limited to a 500 block range"
      );
      expect(html).toContain(ADVICE);
    });

    it.each([
      "Invalid parameters were provided to the RPC method.\n\nDetails: Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range",
      "Request exceeds defined limit.\n\nDetails: query returned more than 10000 results",
    ])("gives the advice for a provider's range cap: %s", (message) => {
      failWith(new Error(message));
      expect(renderPage(LOCAL_GOV_ID, { DevMode: "true" })).toContain(ADVICE);
    });

    it("gives no advice outside dev mode, where the RPC settings cannot be opened", () => {
      failWith(new Error("eth_getLogs is limited to a 500 block range"));
      for (const params of [{}, { devmode: "1" }] as Record<string, string>[]) {
        const html = renderPage(LOCAL_GOV_ID, params);
        expect(html).toContain(
          "Could not confirm this proposal on Ethereum: eth_getLogs is limited to a 500 block range"
        );
        expect(html).not.toContain(ADVICE);
      }
    });

    it("shows a viem error's short form, without the RPC URL or request body", () => {
      failWith(logRequestError());
      mocks.searchParams = new URLSearchParams({
        govId: LOCAL_GOV_ID,
      });
      const { container, getByRole, getByTestId } = render(
        <ProposalPage proposalId="42" />
      );
      const actionsTab = getByRole("tab", { name: "Actions" });
      fireEvent.mouseDown(actionsTab, { button: 0 });
      fireEvent.click(actionsTab);

      expect(getByTestId("l1-proposal-unverified").textContent).toBe(
        "Could not confirm this proposal on Ethereum: HTTP request failed. Status 429 (rate limited)."
      );
      expect(
        getByTestId("l1-vote-panel").getAttribute("data-blocked-reason")
      ).toBe(
        "Could not confirm this proposal's content on Ethereum (HTTP request failed. Status 429 (rate limited).), so voting is disabled."
      );
      expect(container.textContent).toContain(
        "Could not read the actions from Ethereum: HTTP request failed. Status 429 (rate limited)."
      );
      expect(container.innerHTML).not.toMatch(/KEY123|Request body|viem@/);
    });

    it("still gives the range advice when only a viem error's detail names the cap", () => {
      failWith(
        new LimitExceededRpcError(
          new RpcRequestError({
            url: "https://rpc.example/v2/KEY123",
            body: { method: "eth_getLogs", params: [] },
            error: {
              code: -32005,
              message: "query returned more than 10000 results",
            },
          })
        )
      );
      const html = renderPage(LOCAL_GOV_ID, {
        devmode: "true",
      });

      expect(html).toContain(
        "Could not confirm this proposal on Ethereum: Request exceeds defined limit."
      );
      expect(html).toContain(ADVICE);
      expect(html).not.toContain("KEY123");
    });

    it("can check again without a reload", () => {
      const refetch = vi.fn();
      failWith(new Error("HTTP request failed. Status: 429"), refetch);
      mocks.searchParams = new URLSearchParams({
        govId: LOCAL_GOV_ID,
      });
      expectRetry(refetch);
    });
  });

  it("offers an Ethereum retry while the indexer is still pending after the hint wait", () => {
    vi.useFakeTimers();
    try {
      mocks.searchParams = new URLSearchParams({ govId: LOCAL_GOV_ID });
      mocks.useL1Proposal.mockReturnValue(
        l1Proposal({ entry: null, isLoading: true })
      );
      pendingVerification();
      const page = render(<ProposalPage proposalId="42" />);
      act(() => vi.advanceTimersByTime(3_000));
      expect(mocks.useVerifiedProposal.mock.lastCall?.[2]).toBeNull();

      const retry = vi.fn();
      failWith(logRequestError(), retry);
      page.rerender(<ProposalPage proposalId="42" />);
      fireEvent.click(page.getByRole("button", { name: "Try again" }));
      expect(retry).toHaveBeenCalledOnce();

      failWith(new ProposalNotFoundError(BigInt(42), L1_GOVERNOR));
      page.rerender(<ProposalPage proposalId="42" />);
      expect(page.queryByText("Proposal not found")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing proposal", () => {
    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null }));
    // Ethereum has no such proposal either.
    failWith(new ProposalNotFoundError(BigInt(42), L1_GOVERNOR));
    const html = renderPage();
    expect(html).toContain("Proposal not found");
    expect(html).not.toContain("Try again");
  });

  it("with no indexer entry, reports a failed Ethereum read as a failure that can be tried again, not as a missing proposal", () => {
    mocks.useL1Proposal.mockReturnValue(l1Proposal({ entry: null }));
    const refetch = vi.fn();
    failWith(logRequestError(), refetch);
    const html = renderPage();
    expect(html).not.toContain("Proposal not found");
    expect(html).toContain(
      "Couldn&#x27;t read this proposal from Ethereum: HTTP request failed."
    );
    expect(html).not.toContain("KEY123");

    expectRetry(refetch);
  });

  it("with the indexer unreachable too, reports the failed Ethereum read and can check again", () => {
    mocks.useL1Proposal.mockReturnValue(
      l1Proposal({ entry: null, error: "Failed to fetch" })
    );
    const refetch = vi.fn();
    failWith(logRequestError(), refetch);
    const html = renderPage();
    expect(html).toContain(
      "Couldn&#x27;t read this proposal from Ethereum: HTTP request failed."
    );
    expect(html).not.toContain("Proposal not found");

    expectRetry(refetch);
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
