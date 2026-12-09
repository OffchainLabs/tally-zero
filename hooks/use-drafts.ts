"use client";

import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { siweApi, SiweApiError } from "@/lib/siwe/client";
import { siweKeys } from "@/lib/siwe/keys";
import type {
  Draft,
  DraftFields,
  DraftSubmission,
  DraftSummary,
} from "@/lib/siwe/types";

import { useSiwe } from "./use-siwe";

/**
 * The subject every draft read and write belongs to — the signer, or the Safe
 * being acted as. Non-null implies a session, so it is the only gate these
 * queries need.
 *
 * `skipToken` rather than `enabled`: it narrows the value inside the queryFn
 * closure, so nothing here needs a cast or an invented placeholder subject.
 */
function useDraftSubject() {
  return useSiwe().effectiveAddress;
}

/**
 * The drafts list for the current effective subject. Kept apart from the
 * mutations so a component that only saves (the proposal form's dialog) does
 * not subscribe to, and so fetch, a list it never shows.
 */
export function useDraftsList() {
  const subject = useDraftSubject();

  const list = useQuery<DraftSummary[]>({
    queryKey: siweKeys.drafts(subject),
    queryFn: subject ? () => siweApi.listDrafts() : skipToken,
    staleTime: 30_000,
  });

  return {
    drafts: list.data ?? [],
    isLoading: list.isLoading,
    error: list.error as Error | null,
  };
}

/** Create, update, publish, and delete drafts for the current effective subject. */
export function useDraftMutations() {
  const subject = useDraftSubject();
  const queryClient = useQueryClient();

  // Individual drafts nest under the list key, so invalidating the list root
  // refreshes them too — see lib/siwe/keys.ts.
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: siweKeys.drafts(subject) });

  const create = useMutation({
    mutationFn: (fields: DraftFields) => siweApi.createDraft(fields),
    onSuccess: (draft) => {
      // Seed the new draft's own query so a caller that navigates to
      // ?draft=<id> right away finds it loaded instead of showing a skeleton
      // (which would unmount the proposal form).
      queryClient.setQueryData(siweKeys.draft(subject, draft.id), draft);
      return invalidate();
    },
  });

  const patch = useMutation({
    mutationFn: ({ id, ...fields }: { id: string } & Partial<DraftFields>) =>
      siweApi.patchDraft(id, fields),
    onSuccess: invalidate,
  });

  // Publishing mints a public link and freezes edits until it is revoked.
  const publish = useMutation({
    mutationFn: (id: string) => siweApi.publishDraft(id),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: (id: string) => siweApi.deleteDraft(id),
    onSuccess: (_result, id) => {
      // Drop the deleted draft outright — invalidating would refetch it into a
      // 404 for anything still observing that key.
      queryClient.removeQueries({ queryKey: siweKeys.draft(subject, id) });
      return invalidate();
    },
  });

  const revokeShare = useMutation({
    mutationFn: ({ id, slug }: { id: string; slug: string }) =>
      siweApi.revokeDraftShare(id, slug),
    onSuccess: async (_result, { slug }) => {
      const filter = { queryKey: siweKeys.sharedDraft(slug), exact: true };
      await queryClient.cancelQueries(filter);
      queryClient.removeQueries(filter);
      return invalidate();
    },
  });

  return {
    createDraft: create.mutateAsync,
    isCreating: create.isPending,
    patchDraft: patch.mutateAsync,
    isPatching: patch.isPending,
    publishDraft: publish.mutateAsync,
    isPublishing: publish.isPending,
    deleteDraft: remove.mutateAsync,
    isDeleting: remove.isPending,
    revokeDraftShare: revokeShare.mutateAsync,
    isRevokingShare: revokeShare.isPending,
  };
}

/**
 * One full draft, including description and actions, which the list view omits.
 * Pass null to stand down — used by the proposal form, which only has an id
 * when it was opened with `?draft=`.
 */
export function useDraft(id: string | null) {
  const subject = useDraftSubject();

  return useQuery<Draft>({
    queryKey: siweKeys.draft(subject, id),
    queryFn: subject && id ? () => siweApi.getDraft(id) : skipToken,
    staleTime: 30_000,
  });
}

/**
 * A published draft read by its share slug. No session involved: the slug is
 * itself the capability, which is why this key carries no identity.
 */
export function useSharedDraft(slug: string) {
  const query = useQuery<Draft>({
    queryKey: siweKeys.sharedDraft(slug),
    queryFn: () => siweApi.getSharedDraft(slug),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    // A 404 is the server's final answer about this slug, so retrying it only
    // holds the reader on the skeleton. Everything else (the proxy's 502/503,
    // a dropped connection) is worth the default three attempts.
    retry: (count, error) =>
      !(error instanceof SiweApiError && error.status === 404) && count < 3,
  });

  // A previous response can outlive the share link in the browser cache, so
  // hold it until this mount has checked the link. Later refetches (tab
  // return, reconnect) keep the checked draft on screen, so the mark-submitted
  // form keeps what was typed; a 404 from one still hides it via `error`.
  const isPending = !query.isFetchedAfterMount;
  return {
    data: isPending || query.error ? undefined : query.data,
    isPending,
    error: isPending ? null : query.error,
  };
}

/**
 * Records the on-chain submission of a published draft.
 *
 * Any signed-in user may record it, including a delegate submitting another
 * author's proposal. The server records the effective subject as `submittedBy`
 * and stores what it is sent without reading the chain. Both callers check the
 * receipt in the browser first (the recorder as the transaction confirms, the
 * shared page's form before it enables submit); that is a UI safeguard, not a
 * trust boundary.
 */
export function useMarkSubmitted(slug: string) {
  const subject = useDraftSubject();
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (onchain: DraftSubmission) =>
      siweApi.markSubmitted(slug, onchain),
    onSuccess: (draft) => {
      queryClient.setQueryData(siweKeys.sharedDraft(slug), draft);
      // The submitter may be the author too, and their list would otherwise
      // keep saying "Published" until it went stale.
      if (subject) {
        return queryClient.invalidateQueries({
          queryKey: siweKeys.drafts(subject),
        });
      }
    },
  });

  return {
    markSubmitted: mutation.mutateAsync,
    isSubmitting: mutation.isPending,
    error: mutation.error as Error | null,
  };
}
