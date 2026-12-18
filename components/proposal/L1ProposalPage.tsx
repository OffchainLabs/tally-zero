"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";

import { L1VotePanel } from "@/components/l1-voting/L1VotePanel";
import IndexerProposalStages from "@/components/proposal/IndexerProposalStages";
import { L1ProposalActions } from "@/components/proposal/L1ProposalActions";
import { L1ProposalVoters } from "@/components/proposal/L1ProposalVoters";
import { ProposalPageError } from "@/components/proposal/ProposalPageError";
import { ProposalPageSkeleton } from "@/components/proposal/ProposalPageSkeleton";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { GovernorBadge } from "@/components/ui/GovernorBadge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/Tabs";
import {
  L1_VOTING_GOVERNOR_NAME,
  registerL1VotingGovernor,
} from "@/config/governors";
import { useL1Proposal } from "@/hooks/use-l1-proposal";
import {
  useL1VotingDeployment,
  useVerifiedProposal,
} from "@/hooks/use-l1-voting-trust";
import { addressesEqual } from "@/lib/address-utils";
import { VOTE_COLORS, type VoteType } from "@/lib/badge-colors";
import {
  explorerChainForChainId,
  getBlockExplorerUrl,
} from "@/lib/explorer-utils";
import { formatVotingPower } from "@/lib/format-utils";
import {
  getL1VotingDeadline,
  l1ProposalView,
  snapshotLockExplanation,
} from "@/lib/l1-proposal";
import { ProposalNotFoundError } from "@/lib/l1-voting/proposal";
import { readErrorText } from "@/lib/l1-voting/read-error";
import {
  DEPLOYMENT_CHECK_FAILED,
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";
import { proposalSanitizeSchema } from "@/lib/sanitize-schema";
import { findStateByValue } from "@/lib/state-utils";
import type { TallyProposalVoteSummary } from "@/lib/tally-data/types";
import { extractProposalTitle, truncateText } from "@/lib/text-utils";
import { cn } from "@/lib/utils";

type L1ProposalTab = "description" | "actions" | "stages" | "voters";

/** How long the Ethereum check waits for the indexer's creation block before starting without it. */
const INDEXER_HINT_WAIT_MS = 3_000;

// How RPCs word a cap on eth_getLogs ranges: the range part of shouldSplitLogRangeError
// (hooks/use-my-delegators.ts), which also matches rate limits and server faults.
const LOG_RANGE_CAP =
  /block range|response size exceeded|more than|exceeds limit/i;
const RATE_LIMIT = /status: 429|too many requests|rate limit|rate exceeded/i;

/** Whether a smaller L1 block range could get the Ethereum check past this error. */
function isLogRangeCap(error: Error): boolean {
  return (
    !(error instanceof ProposalNotFoundError) &&
    LOG_RANGE_CAP.test(error.message) &&
    !RATE_LIMIT.test(error.message)
  );
}

/**
 * The detail page of a proposal on the L1 voting governor. Tallies, voters and
 * stages come from the indexer; the proposal's text and actions are read from
 * its ProposalCreated event through the user's own Ethereum RPC and checked
 * against the proposal id. Until that check passes the page shows the
 * indexer's text and voting stays disabled; once it passes, the text shown is
 * Ethereum's, whatever the indexer says.
 */
export function L1ProposalPage({
  proposalId,
  governorAddress,
  chainId,
}: {
  proposalId: string;
  governorAddress: string;
  chainId: number;
}) {
  // Where a deployment is pinned, the link's governor must be it before anything is read from
  // or registered for that address. With no pin, the link's governor is used as given.
  const {
    data: deployment,
    isLoading,
    error: deploymentError,
    refetch: refetchDeployment,
  } = useL1VotingDeployment();
  if (isLoading) return <ProposalPageSkeleton />;
  // A deployment that couldn't be loaded or checked isn't "no pin": the page stops rather than
  // trusting the link's governor.
  if (deploymentError instanceof DeploymentCheckError)
    return (
      <ProposalPageError
        title="L1 voting is paused"
        message={DEPLOYMENT_CHECK_FAILED}
      />
    );
  if (deploymentError)
    return (
      <div className="space-y-3">
        <ProposalPageError
          title="Failed to load proposal"
          message={`Couldn't check the L1 voting contracts on Ethereum: ${readErrorText(deploymentError)}`}
        />
        <Button variant="outline" onClick={() => void refetchDeployment()}>
          Try again
        </Button>
      </div>
    );
  if (deployment && !addressesEqual(governorAddress, deployment.governor)) {
    return (
      <ProposalPageError
        title="Unknown governor"
        message={`This link names governor ${governorAddress}, which this app does not recognize as the L1 voting governor.`}
      />
    );
  }
  return (
    <L1ProposalPageBody
      proposalId={proposalId}
      governorAddress={governorAddress}
      chainId={chainId}
      deployment={deployment}
    />
  );
}

function L1ProposalPageBody({
  proposalId,
  governorAddress,
  chainId,
  deployment,
}: {
  proposalId: string;
  governorAddress: string;
  chainId: number;
  deployment: PinnedDeployment | null | undefined;
}) {
  // Address-only lookups downstream (badges, governor type) need to know it.
  registerL1VotingGovernor(governorAddress, chainId);

  const { entry, voteSummary, onChain, currentBlock, isLoading, error } =
    useL1Proposal({ proposalId, governorAddress, chainId });
  const [activeTab, setActiveTab] = useState<L1ProposalTab>("description");
  // The RPC settings sheet renders only in dev mode, read the same way SettingsSheet reads it.
  const searchParams = useSearchParams();
  const isDevMode = Array.from(searchParams.entries()).some(
    ([key, value]) => key.toLowerCase() === "devmode" && value === "true"
  );
  // The indexer's creation block only says where to look first; the content is still checked
  // against the proposal id. Wait briefly for the entry so the search can start there, but not
  // through the indexer's retries when it is down.
  const [hintWaitOverFor, setHintWaitOverFor] = useState<string | null>(null);
  useEffect(() => {
    if (!isLoading) return;
    const timer = setTimeout(
      () => setHintWaitOverFor(proposalId),
      INDEXER_HINT_WAIT_MS
    );
    return () => clearTimeout(timer);
  }, [isLoading, proposalId]);
  const waitForHint = isLoading && hintWaitOverFor !== proposalId;
  const verification = useVerifiedProposal(
    proposalId,
    deployment,
    waitForHint ? undefined : (entry?.createdAtBlock ?? null)
  );
  // No check runs without a pinned deployment.
  const checking = !!deployment && verification.isPending;
  // The range advice below reads the full message; what the page prints is the short form.
  const verifyError = verification.isError
    ? readErrorText(verification.error)
    : null;

  // Without the indexer the page still stands on Ethereum alone (see l1ProposalView), and the
  // vote panel uses the indexer only to suggest delegates, so a delegate can vote while it is down.
  const view = l1ProposalView({
    proposalId,
    entry,
    indexerError: error,
    onChain,
    verified: verification.data?.proposal,
    verifyError,
  });
  if (!view) {
    if (isLoading || (deployment && verification.isPending))
      return <ProposalPageSkeleton />;
    // Only a scan that found no event means not found; a failed read can be tried again, also
    // while the indexer is down, since the page can stand on Ethereum alone.
    if (
      verification.isError &&
      !(verification.error instanceof ProposalNotFoundError)
    )
      return (
        <div className="space-y-3">
          <ProposalPageError
            title="Failed to load proposal"
            message={`Couldn't read this proposal from Ethereum: ${verifyError}`}
          />
          <Button variant="outline" onClick={() => void verification.refetch()}>
            Try again
          </Button>
        </div>
      );
    if (error)
      return (
        <ProposalPageError title="Failed to load proposal" message={error} />
      );
    return (
      <ProposalPageError
        title="Proposal not found"
        message={`Could not find proposal ${proposalId}.`}
      />
    );
  }
  const { display, description } = view;
  const stateValue = findStateByValue(display.state);
  const title = truncateText(extractProposalTitle(description), 140);

  return (
    <div className="space-y-4" data-testid="l1-proposal-page">
      <div className="glass md:rounded-2xl border border-white/40 dark:border-white/10 p-4 sm:p-6 shadow-lg shadow-black/5">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <GovernorBadge governorName={L1_VOTING_GOVERNOR_NAME} />
            {stateValue && (
              <Badge
                data-testid="l1-proposal-state"
                data-state={display.state.toUpperCase()}
                className={cn(
                  "text-xs font-semibold inline-flex items-center",
                  stateValue.bgColor
                )}
              >
                <stateValue.icon
                  className="mr-1"
                  style={{ strokeWidth: "2" }}
                />
                {display.display}
              </Badge>
            )}
            {display.phaseLabel && (
              <span className="text-xs text-muted-foreground">
                {display.phaseLabel}
              </span>
            )}
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {title}
          </h1>
          {view.verified ? (
            <p
              data-testid="l1-proposal-verified"
              className="text-xs text-green-700 dark:text-green-400"
            >
              Verified on Ethereum: the text and actions below are the
              proposal&apos;s own, read from its creation transaction.
            </p>
          ) : null}
          {checking ? (
            <p
              data-testid="l1-proposal-checking"
              className="text-xs text-muted-foreground"
            >
              Not yet confirmed on Ethereum: the text below is from the indexer.
            </p>
          ) : null}
          {view.fromChainOnly ? (
            <p
              data-testid="l1-proposal-indexer-down"
              className="text-sm text-amber-700 dark:text-amber-400"
            >
              The indexer is unreachable, so this proposal is shown from
              Ethereum alone; tallies, voters and stages are unavailable. Voting
              still works: the vote panel reads Ethereum and Arbitrum One
              directly.
            </p>
          ) : !entry && !isLoading ? (
            <p
              data-testid="l1-proposal-not-indexed"
              className="text-sm text-muted-foreground"
            >
              The indexer has not recorded this proposal yet, so tallies, voters
              and stages may be incomplete.
            </p>
          ) : null}
          {view.mismatch ? (
            <p
              data-testid="l1-proposal-mismatch"
              className="text-sm text-destructive"
            >
              The indexer&apos;s description of this proposal differs from what
              was proposed on Ethereum. Showing the text from Ethereum, which is
              what a vote here is cast on.
            </p>
          ) : null}
          {verification.isError ? (
            <p
              data-testid="l1-proposal-unverified"
              className="text-sm text-destructive"
            >
              Could not confirm this proposal on Ethereum: {verifyError}
              {isDevMode && isLogRangeCap(verification.error) ? (
                <span className="block text-muted-foreground">
                  If your Ethereum RPC limits log ranges, lower the L1 block
                  range in RPC settings.
                </span>
              ) : null}
            </p>
          ) : null}
          {/* A failed check stays failed for the session, and voting with it, until checked again. */}
          {verification.isError ? (
            <Button
              variant="outline"
              onClick={() => void verification.refetch()}
            >
              Try again
            </Button>
          ) : null}
        </div>
      </div>

      <div className="grid md:grid-cols-3 gap-6">
        <div className="space-y-6 min-w-0">
          <L1VotingStatus
            chainId={chainId}
            snapshotBlock={view.snapshotBlock}
            snapshotLocked={view.snapshotLocked}
            deadlineBlock={onChain.deadlineBlock}
            currentBlock={currentBlock}
          />
          <L1Tallies voteSummary={voteSummary} quorum={view.quorum} />
          <L1VotePanel
            proposalId={proposalId}
            governorAddress={governorAddress}
            deployment={deployment}
            blockedReason={view.voteBlocked}
            blockedPending={checking}
          />
        </div>

        <div className="md:col-span-2 min-w-0 glass md:rounded-2xl border border-white/40 dark:border-white/10 p-4 sm:p-6 shadow-lg shadow-black/5">
          <Tabs
            value={activeTab}
            onValueChange={(tab) => setActiveTab(tab as L1ProposalTab)}
            className="flex flex-col"
          >
            <TabsList className="w-full justify-start">
              <TabsTrigger value="description">Description</TabsTrigger>
              {/* The actions are read by the Ethereum check, which needs a pinned deployment. */}
              {deployment ? (
                <TabsTrigger value="actions">Actions</TabsTrigger>
              ) : null}
              <TabsTrigger value="stages">Lifecycle</TabsTrigger>
              <TabsTrigger value="voters">Voters</TabsTrigger>
            </TabsList>
            <TabsContent value="description">
              <div className="glass-subtle backdrop-blur rounded-lg p-4 text-sm [overflow-wrap:anywhere] prose prose-sm dark:prose-invert max-w-none">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  rehypePlugins={[
                    [rehypeSanitize, proposalSanitizeSchema],
                    rehypeRaw,
                  ]}
                >
                  {description}
                </ReactMarkdown>
              </div>
            </TabsContent>
            <TabsContent value="actions">
              <div className="glass-subtle backdrop-blur rounded-lg p-4">
                <L1ProposalActions
                  actions={verification.data?.actions ?? null}
                  error={verifyError}
                />
              </div>
            </TabsContent>
            <TabsContent value="stages">
              <div className="glass-subtle backdrop-blur rounded-lg">
                <IndexerProposalStages
                  proposalId={proposalId}
                  governorAddress={governorAddress}
                  governorType="l1"
                />
              </div>
            </TabsContent>
            <TabsContent value="voters">
              <div className="glass-subtle backdrop-blur rounded-lg p-4">
                <L1ProposalVoters
                  proposalId={proposalId}
                  governorAddress={governorAddress}
                />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}

function BlockNumber({ block, chainId }: { block: number; chainId: number }) {
  const explorerChain = explorerChainForChainId(chainId);
  const text = block.toLocaleString();
  if (!explorerChain) return <span className="font-mono">{text}</span>;
  return (
    <a
      href={getBlockExplorerUrl(block, explorerChain)}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono underline decoration-dotted underline-offset-2 hover:text-primary"
    >
      {text}
    </a>
  );
}

function L1VotingStatus({
  chainId,
  snapshotBlock,
  snapshotLocked,
  deadlineBlock,
  currentBlock,
}: {
  chainId: number;
  snapshotBlock: number;
  snapshotLocked: boolean;
  deadlineBlock: number | undefined;
  currentBlock: number | null;
}) {
  const deadline =
    deadlineBlock !== undefined && deadlineBlock > 0 && currentBlock !== null
      ? getL1VotingDeadline(deadlineBlock, currentBlock, chainId)
      : null;

  return (
    <div className="glass rounded-2xl border border-white/40 dark:border-white/10 p-4 space-y-3 text-sm">
      <div data-testid="l1-snapshot">
        {snapshotLocked ? (
          <p className="font-medium">
            Snapshot locked at L1 block{" "}
            <BlockNumber block={snapshotBlock} chainId={chainId} />
          </p>
        ) : (
          <p className="font-medium">Snapshot not locked yet</p>
        )}
        <p className="text-xs text-muted-foreground mt-1">
          {snapshotLocked
            ? snapshotLockExplanation(chainId)
            : "Votes open once the snapshot is locked against a confirmed Arbitrum assertion."}
        </p>
      </div>

      <div data-testid="l1-deadline">
        {deadline ? (
          <>
            <p className="font-medium">
              Voting {deadline.hasEnded ? "ended" : "ends"} at L1 block{" "}
              <BlockNumber block={deadline.deadlineBlock} chainId={chainId} />
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {deadline.hasEnded
                ? `About ${deadline.estimatedAt.toLocaleString()}`
                : `${deadline.blocksRemaining.toLocaleString()} blocks to go, about ${deadline.estimatedAt.toLocaleString()}`}
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            Reading the voting deadline...
          </p>
        )}
      </div>
    </div>
  );
}

const TALLY_ROWS: Array<{ key: VoteType; label: string }> = [
  { key: "for", label: "For" },
  { key: "against", label: "Against" },
  { key: "abstain", label: "Abstain" },
];

function L1Tallies({
  voteSummary,
  quorum,
}: {
  voteSummary: TallyProposalVoteSummary | null;
  quorum: string | null;
}) {
  return (
    <div
      className="glass rounded-2xl border border-white/40 dark:border-white/10 p-4 space-y-2 text-sm"
      data-testid="l1-tallies"
    >
      {TALLY_ROWS.map(({ key, label }) => (
        <div key={key} className="flex items-center justify-between">
          <span className={cn("font-medium", VOTE_COLORS[key].text)}>
            {label}
          </span>
          <span className="tabular-nums">
            {voteSummary ? formatVotingPower(voteSummary[key].weight) : "-"}
            <span className="ml-2 text-xs text-muted-foreground">
              {voteSummary ? `${voteSummary[key].voterCount} voters` : ""}
            </span>
          </span>
        </div>
      ))}
      {quorum && (
        <p className="text-xs text-muted-foreground pt-1">
          Quorum: {formatVotingPower(quorum)}
        </p>
      )}
    </div>
  );
}
