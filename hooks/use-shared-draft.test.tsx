// @vitest-environment jsdom
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { siweApi, SiweApiError } from "@/lib/siwe/client";
import { siweKeys } from "@/lib/siwe/keys";

import { useDraftMutations, useSharedDraft } from "./use-drafts";
import { useSiwe } from "./use-siwe";

vi.mock("./use-siwe", () => ({ useSiwe: vi.fn() }));

describe("useSharedDraft retries", () => {
  let client: QueryClient;

  afterEach(() => {
    cleanup();
    client?.clear();
    vi.restoreAllMocks();
  });

  it.each([
    { error: new SiweApiError(404, "not_found", "Draft not found."), calls: 1 },
    { error: new SiweApiError(502, "error", "Bad gateway."), calls: 4 },
    { error: new SiweApiError(503, "error", "Service unavailable."), calls: 4 },
    { error: new TypeError("Failed to fetch"), calls: 4 },
  ])("makes $calls requests for $error.message", async ({ error, calls }) => {
    const getDraft = vi
      .spyOn(siweApi, "getSharedDraft")
      .mockRejectedValue(error);
    client = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
    });
    const { result } = renderHook(() => useSharedDraft("missing-slug"), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    await waitFor(() => expect(result.current.error).toBe(error));

    expect(result.current.error).toBe(error);
    expect(getDraft).toHaveBeenCalledTimes(calls);
    expect(getDraft).toHaveBeenCalledWith("missing-slug");
  });

  it("holds a cached shared draft until the link is checked again", async () => {
    const revoked = new SiweApiError(404, "not_found", "Draft not found.");
    const getDraft = vi
      .spyOn(siweApi, "getSharedDraft")
      .mockRejectedValue(revoked);
    client = new QueryClient();
    const key = siweKeys.sharedDraft("revoked");
    client.setQueryData(key, { description: "Previously public" });
    const { result } = renderHook(() => useSharedDraft("revoked"), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.error).toBe(revoked));
    expect(result.current.data).toBeUndefined();
    expect(getDraft).toHaveBeenCalledOnce();
  });

  it("keeps the checked draft on screen while a tab return refetches it", async () => {
    const draft = { description: "Shared for review" };
    let finishRefetch: (value: typeof draft) => void = () => {};
    const getDraft = vi
      .spyOn(siweApi, "getSharedDraft")
      .mockResolvedValueOnce(draft as never)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRefetch = resolve as typeof finishRefetch;
          })
      );
    client = new QueryClient();
    const { result } = renderHook(() => useSharedDraft("shared"), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.data).toEqual(draft));

    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(getDraft).toHaveBeenCalledTimes(2));

    expect(result.current.isPending).toBe(false);
    expect(result.current.data).toEqual(draft);
    act(() => finishRefetch(draft));
    focusManager.setFocused(undefined);
  });

  it("evicts the revoked link and invalidates the owner's draft", async () => {
    const subject = "0x1111111111111111111111111111111111111111";
    vi.mocked(useSiwe).mockReturnValue({
      effectiveAddress: subject,
    } as ReturnType<typeof useSiwe>);
    const revoke = vi
      .spyOn(siweApi, "revokeDraftShare")
      .mockResolvedValue(undefined);
    client = new QueryClient();
    const link = siweKeys.sharedDraft("revoked");
    const otherLink = siweKeys.sharedDraft("other");
    const privateDraft = siweKeys.draft(subject, "d1");
    client.setQueryData(link, { description: "Previously public" });
    client.setQueryData(otherLink, { description: "Still shared" });
    client.setQueryData(privateDraft, { description: "Owner's copy" });
    const { result } = renderHook(useDraftMutations, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    await result.current.revokeDraftShare({ id: "d1", slug: "revoked" });

    expect(revoke).toHaveBeenCalledWith("d1", "revoked");
    expect(client.getQueryData(link)).toBeUndefined();
    expect(client.getQueryData(otherLink)).toBeDefined();
    expect(client.getQueryState(privateDraft)?.isInvalidated).toBe(true);
  });
});
