import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { redirect, resolveContenderPage } = vi.hoisted(() => ({
  redirect: vi.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
  resolveContenderPage: vi.fn(),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  redirect,
}));
vi.mock("@/lib/tally-data/server", () => ({ resolveContenderPage }));
vi.mock("@/components/election/ContenderProfileLoader", () => ({
  ContenderProfileLoader: () => null,
}));

const { ContenderProfileLoader } =
  await import("@/components/election/ContenderProfileLoader");
const { default: ContenderPage } = await import("./contender/[address]/page");
const { default: ElectionContenderPage } =
  await import("./elections/[electionIndex]/contender/[address]/page");

const ADDRESS = "0x358E76A0C6224dCABCe39ff395b284e7da9bf413";
const candidate = { address: ADDRESS, name: "Current", version: 2 };
const snapshot = { address: ADDRESS, name: "Voted on", version: 1 };

/** The props the page handed the profile loader. */
function loaderProps(node: ReactNode): Record<string, unknown> | null {
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown> & {
    children?: ReactNode;
  };
  if (node.type === ContenderProfileLoader) return props;
  const children = Array.isArray(props.children)
    ? props.children
    : [props.children];
  for (const child of children) {
    const found = loaderProps(child as ReactNode);
    if (found) return found;
  }
  return null;
}

beforeEach(() => {
  redirect.mockClear();
  resolveContenderPage.mockReset();
});

describe("contender pages", () => {
  it("renders the address page with the selected profile", async () => {
    resolveContenderPage.mockResolvedValue({
      kind: "show",
      candidate,
      registrationSnapshot: null,
    });
    const page = await ContenderPage({
      params: Promise.resolve({ address: ADDRESS }),
    });
    expect(resolveContenderPage).toHaveBeenCalledWith(ADDRESS);
    expect(loaderProps(page)).toMatchObject({
      address: ADDRESS,
      initialCandidate: candidate,
    });
  });

  it("sends the address page to the election page that shows the same profile", async () => {
    resolveContenderPage.mockResolvedValue({
      kind: "redirect",
      electionIndex: 5,
    });
    await expect(
      ContenderPage({ params: Promise.resolve({ address: ADDRESS }) })
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith(
      `/security-council/elections/5/contender/${ADDRESS.toLowerCase()}`
    );
  });

  it("renders the election page with the selection for that election", async () => {
    resolveContenderPage.mockResolvedValue({
      kind: "show",
      candidate,
      registrationSnapshot: snapshot,
    });
    const page = await ElectionContenderPage({
      params: Promise.resolve({ electionIndex: "4", address: ADDRESS }),
    });
    expect(resolveContenderPage).toHaveBeenCalledWith(ADDRESS, 4);
    expect(loaderProps(page)).toMatchObject({
      address: ADDRESS,
      initialCandidate: candidate,
      registrationSnapshot: snapshot,
    });
  });
});
