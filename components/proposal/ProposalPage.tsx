"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";

import VoteModel from "@/components/container/VoteModel";
import { type CalldataOverrides } from "@/components/payload";
import { L1ProposalPage } from "@/components/proposal/L1ProposalPage";
import { ProposalCancelCard } from "@/components/proposal/ProposalCancelCard";
import { ProposalPageError } from "@/components/proposal/ProposalPageError";
import { ProposalPageSkeleton } from "@/components/proposal/ProposalPageSkeleton";
import { ProposalVoteCard } from "@/components/proposal/ProposalVoteCard";
import { ProposalVoteSummaryCard } from "@/components/proposal/ProposalVoteSummaryCard";
import { Button } from "@/components/ui/Button";
import { GovernorBadge } from "@/components/ui/GovernorBadge";
import { isL1VotingChainId } from "@/config/chains";
import { isArbitrumGovernor } from "@/config/governors";
import { proposalSchema } from "@/config/schema";
import { useProposalById } from "@/hooks/use-proposal-by-id";
import { useProposalLifecycleStatus } from "@/hooks/use-proposal-lifecycle-status";
import { isL1VotingProposal } from "@/lib/l1-voting";
import {
  buildGovernorId,
  buildProposalPath,
  normalizeProposalTab,
  parseGovernorId,
  parseGovernorRef,
  type ProposalTab,
} from "@/lib/proposal-url";
import {
  isIncompleteProposalState,
  mergeProposalData,
} from "@/lib/proposal-utils";
import { findStateByValue } from "@/lib/state-utils";
import {
  extractProposalTitle,
  truncateMiddle,
  truncateText,
} from "@/lib/text-utils";
import type { ParsedProposal } from "@/types/proposal";
import { ArrowLeft } from "lucide-react";

type ProposalPageProps = {
  proposalId: string;
  initialProposal?: ParsedProposal | null;
};

/**
 * `govId` and `tab` come from useSearchParams, which makes the nearest
 * Suspense boundary show its fallback while a static page prerenders. The
 * fallback is the same page with no query, so the HTML still carries the
 * cached proposal body with the Description tab open. In the browser the
 * query is known at render time, so the first client paint already shows the
 * tab and governor the URL asked for.
 */
export function ProposalPage(props: ProposalPageProps) {
  return (
    <Suspense
      fallback={
        <ProposalPageBody
          {...props}
          requestedGovId={null}
          requestedTab="description"
        />
      }
    >
      <ProposalPageWithSearchParams {...props} />
    </Suspense>
  );
}

function ProposalPageWithSearchParams(props: ProposalPageProps) {
  const searchParams = useSearchParams();
  return (
    <ProposalPageBody
      {...props}
      requestedGovId={searchParams.get("govId")}
      requestedTab={
        normalizeProposalTab(searchParams.get("tab")) ?? "description"
      }
    />
  );
}

function ProposalPageBody({
  proposalId,
  initialProposal = null,
  requestedGovId,
  requestedTab,
}: ProposalPageProps & {
  requestedGovId: string | null;
  requestedTab: ProposalTab;
}) {
  const governorRef = parseGovernorRef(requestedGovId);

  // A governor id on an L1 chain is the L1 voting governor, which the Arbitrum
  // One reads below know nothing about. The Core and Treasury governors are
  // Arbitrum One's whatever chain the id names.
  if (
    governorRef &&
    isL1VotingChainId(governorRef.chainId) &&
    !isArbitrumGovernor(governorRef.governorAddress)
  ) {
    return (
      <ProposalPageFrame>
        <L1ProposalPage
          proposalId={proposalId}
          governorAddress={governorRef.governorAddress}
          chainId={governorRef.chainId}
        />
      </ProposalPageFrame>
    );
  }

  return (
    <ArbitrumProposalPage
      proposalId={proposalId}
      initialProposal={initialProposal}
      requestedGovId={requestedGovId}
      requestedTab={requestedTab}
    />
  );
}

function ProposalPageFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="space-y-6 pb-8 pt-6 md:pb-12 md:pt-10 lg:py-16">
      <div className="container px-0 md:px-8 max-w-screen-xl space-y-6">
        <Button asChild variant="ghost" size="sm" className="w-fit">
          <Link href="/proposals">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Proposals
          </Link>
        </Button>
        {children}
      </div>
    </div>
  );
}

function ArbitrumProposalPage({
  proposalId,
  initialProposal,
  requestedGovId,
  requestedTab,
}: {
  proposalId: string;
  initialProposal: ParsedProposal | null;
  requestedGovId: string | null;
  requestedTab: ProposalTab;
}) {
  const router = useRouter();
  const governorAddress = useMemo(
    () => parseGovernorId(requestedGovId),
    [requestedGovId]
  );
  const [activeTab, setActiveTab] = useState<ProposalTab>(requestedTab);

  // handleTabChange sets the tab optimistically and then writes the URL.
  // Back/forward and router.replace change the URL without going through it,
  // so follow the URL whenever it changes.
  useEffect(() => {
    setActiveTab(requestedTab);
  }, [requestedTab]);

  const stableInitialProposal = useMemo(() => {
    if (!initialProposal) return null;

    return isIncompleteProposalState(initialProposal.state)
      ? null
      : initialProposal;
  }, [initialProposal]);
  const shouldFetchLiveProposal = stableInitialProposal === null;

  const {
    proposal: fetchedProposal,
    isLoading: isLiveLoading,
    error: liveError,
    refetch: refetchLiveProposal,
  } = useProposalById({
    proposalId,
    governorAddress,
    enabled: shouldFetchLiveProposal,
  });
  const proposal = useMemo(
    () => mergeProposalData(stableInitialProposal, fetchedProposal),
    [stableInitialProposal, fetchedProposal]
  );
  const isLoading =
    !proposal && (isLiveLoading || (shouldFetchLiveProposal && !liveError));
  const error = proposal ? null : liveError;

  useEffect(() => {
    if (!proposal) return;

    const liveParams = new URLSearchParams(window.location.search);
    const liveGovId = liveParams.get("govId");
    const liveTabRaw = liveParams.get("tab");
    const liveActiveTab = normalizeProposalTab(liveTabRaw) ?? "description";

    const canonicalGovId = buildGovernorId(
      proposal.contractAddress,
      proposal.networkId
    );
    const canonicalUrl = buildProposalPath({
      proposalId: proposal.id,
      governorAddress: proposal.contractAddress,
      chainId: proposal.networkId,
      tab: liveActiveTab,
    });
    const isTabCanonical =
      liveActiveTab === "description"
        ? liveTabRaw === null
        : liveTabRaw === liveActiveTab;
    const isGovIdCanonical =
      liveGovId?.toLowerCase() === canonicalGovId.toLowerCase();

    if (!isGovIdCanonical || !isTabCanonical) {
      window.history.replaceState(null, "", canonicalUrl);
      router.replace(canonicalUrl, { scroll: false });
    }
  }, [proposal, router]);

  const handleTabChange = useCallback(
    (tab: ProposalTab) => {
      setActiveTab(tab);
      if (!proposal) return;

      const nextUrl = buildProposalPath({
        proposalId: proposal.id,
        governorAddress: proposal.contractAddress,
        chainId: proposal.networkId,
        tab,
      });

      window.history.replaceState(null, "", nextUrl);
      router.replace(nextUrl, { scroll: false });
    },
    [proposal, router]
  );

  return (
    <ProposalPageFrame>
      {isLoading && <ProposalPageSkeleton />}

      {!isLoading && error && (
        <ProposalPageError
          title="Failed to load proposal"
          message={error.message}
        />
      )}

      {!isLoading && !error && !proposal && (
        <ProposalPageError
          title="Proposal not found"
          message={`Could not find proposal ${proposalId}.`}
        />
      )}

      {!isLoading && proposal && (
        <ProposalPageContent
          proposal={proposal}
          activeTab={activeTab}
          onTabChange={handleTabChange}
          onProposalCanceled={refetchLiveProposal}
        />
      )}
    </ProposalPageFrame>
  );
}

function ProposalPageContent({
  proposal,
  activeTab,
  onTabChange,
  onProposalCanceled,
}: {
  proposal: NonNullable<ReturnType<typeof useProposalById>["proposal"]>;
  activeTab: ProposalTab;
  onTabChange: (tab: ProposalTab) => void;
  onProposalCanceled: () => void;
}) {
  const [calldataOverrides, setCalldataOverrides] = useState<CalldataOverrides>(
    {}
  );
  const [showFullId, setShowFullId] = useState(false);

  // The governor calls a Core proposal Executed as soon as the L2 timelock
  // operation runs, which is where the L1 round trip starts. The header badge
  // follows the tracked stages instead, so it reads Executing until the
  // retryable ticket has been executed. `Executed` is the only label the stages
  // can change, so nothing else is traced for it; the stages tab shares the
  // same tracking session when it opens.
  const { state: displayState, isResolving: isStateResolving } =
    useProposalLifecycleStatus(proposal, {
      enabled: proposal.state.toLowerCase() === "executed",
    });

  const handleCalldataOverrideChange = useCallback(
    (index: number, newCalldata: string | undefined) => {
      setCalldataOverrides((prev) => {
        if (newCalldata === undefined) {
          const next = { ...prev };
          delete next[index];
          return next;
        }
        return { ...prev, [index]: newCalldata };
      });
    },
    []
  );

  const parsedProposal = proposalSchema.safeParse(proposal);

  if (!parsedProposal.success) {
    return (
      <ProposalPageError
        title="Invalid proposal data"
        message="The proposal data could not be parsed."
      />
    );
  }

  const stateValue = findStateByValue(displayState);
  if (!stateValue) {
    return (
      <ProposalPageError
        title="Unknown proposal state"
        message="The proposal state could not be recognized."
      />
    );
  }

  const title = truncateText(extractProposalTitle(proposal.description), 140);
  const hasCalldataOverrides = Object.keys(calldataOverrides).length > 0;

  return (
    <div className="space-y-4">
      <div className="glass md:rounded-2xl border border-white/40 dark:border-white/10 p-4 sm:p-6 shadow-lg shadow-black/5">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {proposal.governorName && (
              <GovernorBadge governorName={proposal.governorName} />
            )}
            <code className="rounded-md bg-black/5 px-2 py-1 text-[11px] text-muted-foreground dark:bg-white/5 break-all">
              {showFullId ? proposal.id : truncateMiddle(proposal.id)}
            </code>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px] text-muted-foreground"
              onClick={() => setShowFullId((prev) => !prev)}
            >
              {showFullId ? "Show less" : "Show full ID"}
            </Button>
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {title}
          </h1>
        </div>
      </div>

      <div className="grid md:grid-cols-3 gap-6">
        <div className="space-y-6 min-w-0">
          <ProposalVoteSummaryCard
            proposalId={proposal.id}
            governorAddress={proposal.contractAddress}
            isL1Voting={isL1VotingProposal(proposal)}
            votes={proposal.votes}
            startBlock={proposal.startBlock}
            endBlock={proposal.endBlock}
          />
          <ProposalCancelCard
            proposal={parsedProposal.data}
            onCanceled={onProposalCanceled}
          />
          <ProposalVoteCard
            proposal={parsedProposal.data}
            hasCalldataOverrides={hasCalldataOverrides}
          />
        </div>

        <VoteModel
          proposal={parsedProposal.data}
          stateValue={stateValue}
          isStateResolving={isStateResolving}
          isDesktop={true}
          variant="page"
          defaultTab={activeTab}
          onTabChange={onTabChange}
          className="md:col-span-2 min-w-0"
          calldataOverrides={calldataOverrides}
          onCalldataOverrideChange={handleCalldataOverrideChange}
        />
      </div>
    </div>
  );
}
