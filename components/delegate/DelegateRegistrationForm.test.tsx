// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { siweApi } from "@/lib/siwe/client";

import { DelegateRegistrationForm } from "./DelegateRegistrationForm";

const useSiwe = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/use-siwe", () => ({ useSiwe }));
vi.mock("@/components/siwe/SiweGate", () => ({
  SiweGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/form/MarkdownEditor", () => ({
  MarkdownEditor: () => null,
}));
vi.mock("sonner", () => ({ toast: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("retries storage deletion after the picture disappears from the profile", async () => {
  const address = `0x${"1".repeat(40)}`;
  const picture = "https://example.test/avatar.png";
  const refreshSession = vi.fn(async () => {});
  const removeAvatar = vi
    .spyOn(siweApi, "removeAvatar")
    .mockRejectedValueOnce(new Error("Storage unavailable"))
    .mockResolvedValueOnce(undefined);
  useSiwe.mockReturnValue({
    session: {
      address,
      profile: { picture },
      ownedFields: [],
      privacyControlsAvailable: true,
    },
    refreshSession,
  });
  const view = render(<DelegateRegistrationForm />);

  fireEvent.click(view.getByRole("button", { name: "Remove avatar" }));
  await waitFor(() => expect(refreshSession).toHaveBeenCalled());
  useSiwe.mockReturnValue({
    session: {
      address,
      profile: { picture: null },
      ownedFields: [],
      privacyControlsAvailable: true,
      pendingAvatarCleanup: [{ id: "pending", picture }],
    },
    refreshSession,
  });
  view.unmount();
  const reopened = render(<DelegateRegistrationForm />);

  expect(reopened.queryByTestId("profile-avatar-preview")).toBeNull();
  fireEvent.click(
    await reopened.findByRole("button", { name: "Retry avatar removal" })
  );
  await waitFor(() => expect(refreshSession).toHaveBeenCalledTimes(2));
  expect(removeAvatar.mock.calls).toEqual([[picture], [picture]]);
});
