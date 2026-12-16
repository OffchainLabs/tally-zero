import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { REGISTRATION_PATH } from "@/lib/l1-voting/pairing";

import { DelegatesSideMenu } from "./DelegatesSideMenu";

const mocks = vi.hoisted(() => ({
  usePathname: vi.fn(),
  useL1VotingDeployment: vi.fn(),
  knownDeployment: vi.fn(),
  isLocalChainsEnabled: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: mocks.usePathname,
}));

vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: mocks.useL1VotingDeployment,
}));

vi.mock("@/lib/l1-voting/deployment", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/deployment")>()),
  knownDeployment: mocks.knownDeployment,
}));

vi.mock("@/config/chains", async (importActual) => ({
  ...(await importActual<typeof import("@/config/chains")>()),
  isLocalChainsEnabled: mocks.isLocalChainsEnabled,
}));

describe("DelegatesSideMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usePathname.mockReturnValue("/delegates");
    mocks.useL1VotingDeployment.mockReturnValue({
      data: undefined,
      isPending: true,
    });
    mocks.knownDeployment.mockReturnValue(undefined);
    mocks.isLocalChainsEnabled.mockReturnValue(false);
  });

  it("hides Ethereum voting while no L1 voting deployment is pinned", () => {
    expect(renderMenu()).not.toContain(`href="${REGISTRATION_PATH}"`);
  });

  it("links Ethereum voting where a deployment is pinned or on local chains, without reading the chain", () => {
    mocks.knownDeployment.mockReturnValue({ governor: "0x1" });
    expect(renderMenu()).toContain(`href="${REGISTRATION_PATH}"`);

    mocks.knownDeployment.mockReturnValue(undefined);
    mocks.isLocalChainsEnabled.mockReturnValue(true);
    expect(renderMenu()).toContain(`href="${REGISTRATION_PATH}"`);
    expect(mocks.useL1VotingDeployment).not.toHaveBeenCalled();
  });

  it("marks Delegates active for delegate list and profile routes", () => {
    mocks.usePathname.mockReturnValue(
      "/delegates/0x1111111111111111111111111111111111111111"
    );

    const html = renderMenu();

    expect(linkHasCurrentPage(html, "/delegates")).toBe(true);
    expect(linkHasCurrentPage(html, "/delegates/my-delegation")).toBe(false);
  });

  it("marks My Delegation active only on the My Delegation route", () => {
    mocks.usePathname.mockReturnValue("/delegates/my-delegation");

    const html = renderMenu();

    expect(linkHasCurrentPage(html, "/delegates/my-delegation")).toBe(true);
    expect(linkHasCurrentPage(html, "/delegates")).toBe(false);
  });

  it("never marks Delegates active on the Ethereum voting route", () => {
    mocks.usePathname.mockReturnValue(REGISTRATION_PATH);
    expect(linkHasCurrentPage(renderMenu(), "/delegates")).toBe(false);

    mocks.knownDeployment.mockReturnValue({ governor: "0x1" });
    const html = renderMenu();
    expect(linkHasCurrentPage(html, REGISTRATION_PATH)).toBe(true);
    expect(linkHasCurrentPage(html, "/delegates")).toBe(false);
  });
});

function renderMenu(): string {
  return renderToStaticMarkup(<DelegatesSideMenu />);
}

function linkHasCurrentPage(html: string, href: string): boolean {
  const escapedHref = href.replaceAll("/", "\\/");
  return new RegExp(
    `<a(?=[^>]*href="${escapedHref}")(?=[^>]*aria-current="page")`
  ).test(html);
}
