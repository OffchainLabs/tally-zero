"use client";

import {
  ArrowRight,
  ExternalLink,
  FileText,
  Plus,
  Share2,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { SiweAction } from "@/components/siwe/SiweGate";
import { Button } from "@/components/ui/Button";
import { GOVERNORS } from "@/config/governors";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useDraftMutations, useDraftsList } from "@/hooks/use-drafts";
import { useProposalEligibility } from "@/hooks/use-proposal-eligibility";
import { useSiwe } from "@/hooks/use-siwe";
import { getProposalEligibilityBlocker } from "@/lib/create-proposal-form-utils";
import { fromDraftGovernorType } from "@/lib/drafts/mapping";
import { getErrorMessage } from "@/lib/error-utils";
import type {
  DraftGovernorType,
  DraftStatus,
  DraftSummary,
} from "@/lib/siwe/types";

const GOVERNOR_LABEL: Record<DraftGovernorType, string> = {
  CONSTITUTIONAL: "Core",
  TREASURY: "Treasury",
};

/**
 * Draft lifecycle: draft (private and editable) → published (frozen and shared)
 * → submitted (an on-chain submission has been recorded).
 * The second click stays on the row to identify which draft is about to change.
 */
const STATUS_LABEL: Record<DraftStatus, string> = {
  draft: "Draft",
  published: "Published",
  submitted: "Submitted",
};

/**
 * Drafts content for /drafts, within the same page shell as /proposals.
 */
export default function MyDraftsList() {
  const { isConnected, isSignedIn, isLoadingSession } = useSiwe();
  const content = isLoadingSession ? (
    <LoadingState />
  ) : !isConnected || !isSignedIn ? (
    <EmptyState title="Sign in to see your drafts" action={<SiweAction />}>
      Drafts are saved to your account from the New Proposal page, so they
      follow you across devices. Anything you have typed there is kept in this
      browser until you save it. Signing in only signs a message; no transaction
      or gas is needed.
    </EmptyState>
  ) : (
    <DraftsContent />
  );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted-foreground">
        Proposal drafts saved to your account. Publish one to get a link you can
        circulate for review before submitting on chain.
      </p>
      {content}
    </div>
  );
}

function LoadingState() {
  return (
    <div
      className="glass rounded-2xl h-28 animate-pulse"
      aria-hidden="true"
      data-testid="drafts-loading"
    />
  );
}

function DraftsContent() {
  const { actingAs, effectiveAddress } = useSiwe();
  const { drafts, isLoading, error } = useDraftsList();

  if (isLoading) {
    return <LoadingState />;
  }

  if (error) {
    return (
      <p className="text-sm text-destructive" data-testid="drafts-error">
        {error.message}
      </p>
    );
  }

  const sorted = [...drafts].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt)
  );

  return (
    <div className="space-y-4">
      {actingAs ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="drafts-subject"
        >
          Showing drafts for{" "}
          <span className="font-mono">{effectiveAddress}</span>{" "}
          <span className="text-amber-500">(Safe)</span>
        </p>
      ) : null}
      {sorted.length === 0 ? (
        <EmptyState
          title="No drafts yet"
          action={
            <Button asChild size="sm" variant="outline">
              <Link href="/proposal/new">
                <Plus className="h-3.5 w-3.5 mr-1" />
                Start a proposal
              </Link>
            </Button>
          }
        >
          Save a proposal to your drafts from the New Proposal page and it will
          show up here.
        </EmptyState>
      ) : (
        <ul
          className="glass rounded-2xl overflow-clip divide-y divide-border/40"
          data-testid="drafts-list"
        >
          {sorted.map((draft) => (
            <DraftRow key={draft.id} draft={draft} />
          ))}
        </ul>
      )}
    </div>
  );
}

const DRAFT_CONFIRMATION = {
  publish: {
    prompt:
      "Publishing creates a public link. To edit the draft again before submission, revoke the link.",
    success: "Draft published — the share link is ready.",
    error: "publish draft",
  },
  delete: {
    prompt: "Delete this draft permanently?",
    success: "Draft deleted.",
    error: "delete draft",
  },
  revoke: {
    prompt: "Revoke this public link permanently?",
    success: "Public link revoked.",
    error: "revoke public link",
  },
};

function DraftRow({ draft }: { draft: DraftSummary }) {
  const {
    publishDraft,
    deleteDraft,
    revokeDraftShare,
    isPublishing,
    isDeleting,
    isRevokingShare,
  } = useDraftMutations();
  const { copy, copied } = useCopyToClipboard();
  const [confirming, setConfirming] = useState<
    keyof typeof DRAFT_CONFIRMATION | null
  >(null);
  const isEditable = draft.status === "draft";
  const mutationPending = isPublishing || isDeleting || isRevokingShare;

  // Publishing mints the share link, which only a subject at or above the
  // governor's proposal threshold may do: the one the drafts belong to, so the
  // Safe when acting as one. The indexer does not enforce this yet.
  const { effectiveAddress } = useSiwe();
  const governorType = fromDraftGovernorType(draft.governorType);
  const { eligibility, proposalThreshold, isError } = useProposalEligibility(
    governorType,
    { address: effectiveAddress }
  );
  const publishBlocker = getProposalEligibilityBlocker(
    eligibility,
    GOVERNORS[governorType].name,
    "Publishing a draft",
    { proposalThreshold, isError }
  );
  // The tooltip is lost on touch; a settled block (below, or a failed read)
  // is also written out. A read still in flight stays quiet.
  const showPublishNotice = isEditable && (eligibility === "below" || isError);

  async function confirm() {
    if (!confirming) return;
    const messages = DRAFT_CONFIRMATION[confirming];
    try {
      if (confirming === "revoke") {
        if (!draft.shareSlug) return;
        await revokeDraftShare({ id: draft.id, slug: draft.shareSlug });
      } else {
        await (confirming === "publish" ? publishDraft : deleteDraft)(draft.id);
      }
      toast.success(messages.success);
    } catch (cause) {
      toast.error(getErrorMessage(cause, messages.error));
    } finally {
      setConfirming(null);
    }
  }

  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex items-start gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <FileText className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">
            {draft.title}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {GOVERNOR_LABEL[draft.governorType]} · {STATUS_LABEL[draft.status]}{" "}
            · Updated {new Date(draft.updatedAt).toLocaleString()}
          </p>
        </div>
      </div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-amber-400">
            {DRAFT_CONFIRMATION[confirming].prompt}
          </p>
          <Button
            size="sm"
            variant={confirming === "publish" ? "default" : "destructive"}
            data-testid={`confirm-${confirming}`}
            disabled={mutationPending}
            onClick={confirm}
          >
            Yes, {confirming}
          </Button>
          <Button
            size="sm"
            variant="outline"
            // A request already sent cannot be cancelled; hiding the prompt
            // would only make it look as though it had been.
            disabled={mutationPending}
            onClick={() => setConfirming(null)}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link
              href={`/proposal/new?draft=${encodeURIComponent(draft.id)}`}
              data-testid="open-draft"
            >
              {isEditable
                ? "Continue editing"
                : draft.status === "published"
                  ? "Open to submit"
                  : "Open as copy"}
              <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
            </Link>
          </Button>
          {isEditable ? (
            <Button
              size="sm"
              variant="outline"
              data-testid="publish-draft"
              onClick={() => setConfirming("publish")}
              disabled={Boolean(publishBlocker)}
              title={publishBlocker ?? undefined}
            >
              <Share2 className="mr-1.5 h-3.5 w-3.5" />
              Publish
            </Button>
          ) : null}
          {draft.shareSlug ? (
            <>
              <Button
                size="sm"
                variant="outline"
                data-testid="copy-share-link"
                onClick={() =>
                  copy(
                    `${window.location.origin}/drafts/shared/${draft.shareSlug}`
                  )
                }
              >
                {copied ? "Copied!" : "Copy share link"}
              </Button>
              <Button size="sm" variant="ghost" asChild>
                <Link href={`/drafts/shared/${draft.shareSlug}`}>
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                  View
                </Link>
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirming("revoke")}
              >
                Revoke public link
              </Button>
            </>
          ) : null}
          {isEditable ? (
            <Button
              size="sm"
              variant="ghost"
              data-testid="delete-draft"
              onClick={() => setConfirming("delete")}
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              Delete
            </Button>
          ) : null}
          {showPublishNotice ? (
            <p
              className="basis-full text-xs text-amber-400"
              data-testid="publish-threshold-notice"
            >
              {publishBlocker}
            </p>
          ) : null}
        </div>
      )}
    </li>
  );
}

function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="glass rounded-2xl px-6 py-12 flex flex-col items-center gap-3 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-white/5">
        <FileText className="h-5 w-5 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <p className="text-sm text-muted-foreground max-w-sm">{children}</p>
      </div>
      {action}
    </div>
  );
}
