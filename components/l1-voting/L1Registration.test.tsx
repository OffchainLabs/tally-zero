// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  type Address,
  createPublicClient,
  custom,
  getAddress,
  type Hex,
  HttpRequestError,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";
import { SAFE_ABI } from "@/lib/l1-voting/safe";
import { DeploymentCheckError } from "@/lib/l1-voting/trust";

import { L1Registration } from "./L1Registration";

/**
 * The page runs against mocked wagmi hooks over a small fake of both chains: who each address
 * names in the two DelegateMappings, account code, and Safe owners. A mined claim updates the fake,
 * so the next read shows it.
 */

const regElement = (id: string) => screen.getByTestId(`l1-reg-${id}`);
const findRegElement = (id: string) => screen.findByTestId(`l1-reg-${id}`);
const queryRegElement = (id: string) => screen.queryByTestId(`l1-reg-${id}`);
const regText = (id: string) => regElement(id).textContent;
const findRegText = async (id: string) =>
  (await findRegElement(id)).textContent;

const stepState = (chain: "arbitrum" | "ethereum") =>
  regElement(`step-${chain}`).getAttribute("data-state");

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
// The Safe's owners.
const ALICE = addr(0xa1);
const BOB = addr(0xb0);
const VOTER = addr(0xe1);
const OTHER = addr(0xe2);
const L1_MAPPING = addr(0xd0e11);
const L2_MAPPING = addr(0xd0e12);
const TOKEN = addr(0x70);
/** The hash the wallet sends, and the hash mined after a speed-up. */
const SENT_HASH = `0x${"cd".repeat(32)}` as Hex;
const REPRICED_HASH = `0x${"ef".repeat(32)}` as Hex;

const chain = {
  /** Arbitrum One DelegateMapping: Arbitrum address -> Ethereum address. */
  l2: new Map<string, Address>(),
  /** Ethereum DelegateMapping: Ethereum address -> Arbitrum address. */
  l1: new Map<string, Address>(),
  code: new Map<string, Hex>(),
  /** Account code on Ethereum, for an address whose code there isn't its code on Arbitrum One. */
  ethereumCode: new Map<string, Hex>(),
  owners: new Map<string, Address[]>(),
  /** Voting power on Arbitrum One; 5M ARB for any address not set. */
  votes: new Map<string, bigint>(),
  /** ARB balances on Arbitrum One; none for any address not set. */
  balances: new Map<string, bigint>(),
  /** ARB delegate of each holder; nobody for any address not set. */
  delegatesTo: new Map<string, Address>(),
};

const mocks = vi.hoisted(() => ({
  ethereumDown: false,
  ensure: vi.fn(),
  deploymentUnavailable: false,
  deploymentError: null as Error | null,
  refetchDeployment: vi.fn(),
  account: { address: undefined as string | undefined, isConnected: true },
  params: new URLSearchParams(),
  replace: vi.fn(),
  fetch: vi.fn(),
  writeContractAsync: vi.fn(),
  registrations: vi.fn(),
  registration: vi.fn(),
  /** The Safe the SIWE session acts as, if any. */
  actingAs: null as string | null,
  sessionSafes: [] as string[],
  failClaimed: null as ((who: string) => boolean) | null,
  failMulticall: false,
  tokenRead: vi.fn(),
  /** While it returns true for `who`, ARB getVotes for `who` rejects. */
  failVotes: null as ((who: string) => boolean) | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  /** While set, every receipt wait reports the sent transaction replaced for this reason. */
  replaced: null as "cancelled" | "replaced" | "repriced" | null,
  /** While set, every receipt reports the transaction reverted. */
  reverted: false,
  /** How many receipt waits time out, as viem's do after 180 s, before one returns. */
  receiptTimeouts: 0,
  /**
   * While set, getOwners on an address with no owners entry goes through a real viem client, whose
   * eth_call answers with this, so the page sees viem's own errors.
   */
  ownersCall: null as null | (() => Promise<unknown>),
  /** The chain the connected wallet is on. Unset, it's on whichever chain a step needs. */
  walletChainId: null as number | null,
}));

vi.mock("@/env", () => ({ env: {} }));
vi.mock("@/hooks/use-siwe", () => ({
  useSiwe: () => ({
    actingAs: mocks.actingAs,
    session: { safes: mocks.sessionSafes },
  }),
}));
vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    dismiss: vi.fn(),
  },
}));
vi.mock("next/navigation", () => {
  // Same identity on every render, like Next's router.
  const router = { replace: mocks.replace };
  return {
    useRouter: () => router,
    usePathname: () => "/delegates/l1-registration",
    useSearchParams: () => mocks.params,
  };
});
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
}));
vi.mock("@/hooks/use-profile-name", () => ({
  useProfileName: () => null,
}));
// These tests read addresses as printed in full; the short default has its own tests.
vi.mock("@/lib/address-format", () => ({
  useAddressFormat: () => "full",
  setAddressFormat: vi.fn(),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: (chainId: number) => ({
    ensure: mocks.ensure,
    isWrongNetwork:
      mocks.walletChainId !== null && mocks.walletChainId !== chainId,
  }),
}));
// Claim targets come from the pinned deployment, not the indexer.
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: () =>
    mocks.deploymentError
      ? {
          data: undefined,
          isPending: false,
          error: mocks.deploymentError,
          refetch: mocks.refetchDeployment,
        }
      : mocks.deploymentUnavailable
        ? { data: null, isPending: false }
        : {
            data: {
              l1DelegateMapping: L1_MAPPING,
              l2DelegateMapping: L2_MAPPING,
              l2Token: TOKEN,
            },
            isPending: false,
          },
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: {
    registration: mocks.registration,
    registrations: mocks.registrations,
  },
}));
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: ({ chainId }: { chainId?: number } = {}) => {
    const client = {
      getCode: async ({ address }: { address: string }) =>
        (chainId === 1 && mocks.ethereumDown
          ? await Promise.reject(new Error("code RPC failed"))
          : undefined) ??
        (chainId === 1
          ? chain.ethereumCode.get(address.toLowerCase())
          : undefined) ??
        chain.code.get(address.toLowerCase()) ??
        "0x",
      readContract: async ({
        address,
        functionName,
        args,
      }: {
        address: string;
        functionName: string;
        args?: string[];
      }) => {
        if (functionName === "claimed") {
          if (mocks.failClaimed?.(args![0]!))
            throw new Error("RPC rate limited");
          const map =
            address.toLowerCase() === L1_MAPPING.toLowerCase()
              ? chain.l1
              : chain.l2;
          return map.get(args![0]!.toLowerCase()) ?? zeroAddress;
        }
        if (functionName === "getOwners") {
          const call = mocks.ownersCall;
          if (call && !chain.owners.has(address.toLowerCase()))
            return createPublicClient({
              transport: custom({ request: call }, { retryCount: 0 }),
            }).readContract({
              address: address as Address,
              abi: SAFE_ABI,
              functionName: "getOwners",
            });
          return chain.owners.get(address.toLowerCase()) ?? [];
        }
        mocks.tokenRead(functionName, args![0]);
        if (functionName === "balanceOf")
          return chain.balances.get(args![0]!.toLowerCase()) ?? BigInt(0);
        if (functionName === "delegates")
          return chain.delegatesTo.get(args![0]!.toLowerCase()) ?? zeroAddress;
        if (functionName === "getVotes" && mocks.failVotes?.(args![0]!))
          throw new Error("RPC rate limited");
        if (functionName === "getVotes")
          return (
            chain.votes.get(args![0]!.toLowerCase()) ?? BigInt(5) * MILLION_ARB
          );
        throw new Error(`unexpected read ${functionName}`);
      },
      waitForTransactionReceipt: async ({
        hash,
        onReplaced,
      }: {
        hash: Hex;
        onReplaced?: (r: {
          reason: string;
          transactionReceipt: object;
        }) => void;
      }) => {
        if (mocks.receiptTimeouts > 0) {
          mocks.receiptTimeouts--;
          throw new WaitForTransactionReceiptTimeoutError({ hash });
        }
        // A sped-up transaction is mined under the repriced copy's hash.
        const receipt = {
          status: mocks.reverted ? "reverted" : "success",
          transactionHash: mocks.replaced === "repriced" ? REPRICED_HASH : hash,
        };
        if (mocks.replaced)
          onReplaced?.({ reason: mocks.replaced, transactionReceipt: receipt });
        return receipt;
      },
    };
    // Multicall3 with allowFailure: each read's result, or its failure, in order.
    const multicall = async ({
      contracts,
    }: {
      contracts: { address: string; functionName: string; args?: string[] }[];
    }) => {
      if (mocks.failMulticall) throw new Error("no multicall");
      return Promise.all(
        contracts.map((c) =>
          client.readContract(c).then(
            (result) => ({ status: "success" as const, result }),
            (error: unknown) => ({ status: "failure" as const, error })
          )
        )
      );
    };
    return { ...client, multicall };
  },
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
}));

function connect(address: Address) {
  mocks.account.address = address;
}

const MILLION_ARB = BigInt(10) ** BigInt(24);

const savedPair = () =>
  JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!);

function suggestSources(voter: Address, ...sources: Address[]) {
  mocks.registrations.mockResolvedValue(
    sources.map((source) => ({
      l2Delegate: source.toLowerCase(),
      l1Address: voter.toLowerCase(),
    }))
  );
}

function expectClaim(address: Address, target: Address, chainId: number) {
  expect(mocks.writeContractAsync).toHaveBeenCalledWith(
    expect.objectContaining({
      address,
      functionName: "claim",
      args: [target],
      chainId,
    })
  );
}

async function clickAction(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

function renderPage(link?: Record<string, string>) {
  if (link) mocks.params = new URLSearchParams(link);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <L1Registration />
    </QueryClientProvider>
  );
  return client;
}

/**
 * A step 1 control (the send button or the Safe panel's first button), once step 1's check that
 * the Ethereum address is the user's is ticked, where step 1 asks for it.
 */
async function step1Control(testId: string) {
  await waitFor(() =>
    expect(
      queryRegElement("handover-confirm") ?? screen.queryByTestId(testId)
    ).toBeTruthy()
  );
  const check = queryRegElement("handover-confirm") as HTMLInputElement | null;
  if (check && !check.checked) fireEvent.click(check);
  return screen.findByTestId(testId);
}

async function status() {
  return (await findRegElement("status")).getAttribute("data-status");
}

/** The address a side shows (not while it's being chosen). */
function shown(testId: string) {
  return screen.getByTestId(testId).getAttribute("data-value");
}

function expectPair(arbitrum: string, ethereum: string) {
  expect(shown("l1-reg-delegate")).toBe(arbitrum);
  expect(shown("l1-reg-l1-voter")).toBe(ethereum);
}

function expectSteps(arbitrum: string, ethereum: string) {
  expect(stepState("arbitrum")).toBe(arbitrum);
  expect(stepState("ethereum")).toBe(ethereum);
}

async function openAdvanced() {
  const button = await findRegElement("advanced");
  if (button.getAttribute("aria-expanded") === "false") fireEvent.click(button);
}

/**
 * Choose a side's address the way a user does: open its input ("Change", or "Another … address"
 * in a list), type, Continue.
 */
async function type(testId: string, value: string) {
  await openAdvanced();
  const input = () => screen.queryByTestId(`${testId}-input`);
  const opener = () => screen.queryByTestId(`${testId}-change`);
  // The page works out which side this wallet is on (a Safe's owners load first).
  await waitFor(() => expect(input() ?? opener()).toBeTruthy());
  if (!input()) fireEvent.click(opener()!);
  fireEvent.change(input()!, { target: { value } });
  fireEvent.click(screen.getByTestId(`${testId}-continue`));
}

/** A row of the "Voting power from" list, by the Arbitrum One address it uses. */
async function source(arbitrum: Address) {
  await openAdvanced();
  return waitFor(() => {
    const row = document.querySelector<HTMLElement>(
      `[data-testid="l1-reg-source"][data-arbitrum="${arbitrum}"]`
    );
    expect(row).toBeTruthy();
    return row!;
  });
}

const todayText = () => regText("today");
const afterTiles = () =>
  [regText("after-arbitrum"), regText("after-ethereum")] as const;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.ethereumDown = false;
  mocks.ensure.mockReset().mockResolvedValue(undefined);
  mocks.deploymentUnavailable = false;
  mocks.deploymentError = null;
  mocks.params = new URLSearchParams();
  mocks.actingAs = null;
  mocks.sessionSafes = [];
  mocks.failClaimed = null;
  mocks.failVotes = null;
  mocks.failMulticall = false;
  mocks.replaced = null;
  mocks.reverted = false;
  mocks.receiptTimeouts = 0;
  mocks.ownersCall = null;
  mocks.walletChainId = null;
  chain.l1.clear();
  chain.l2.clear();
  chain.code.clear();
  chain.ethereumCode.clear();
  chain.owners.clear();
  chain.votes.clear();
  chain.balances.clear();
  chain.delegatesTo.clear();
  chain.code.set(SAFE.toLowerCase(), "0x6080");
  chain.owners.set(SAFE.toLowerCase(), [ALICE, BOB]);
  sessionStorage.clear();
  connect(ALICE);
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.registrations.mockResolvedValue([]);
  mocks.registration.mockResolvedValue({
    l2Claim: null,
    l2ClaimProvable: null,
    l1Claimers: [],
  });
  // A mined claim shows up in the fake chain.
  mocks.writeContractAsync.mockImplementation(
    async (args: { address: string; functionName: string; args: string[] }) => {
      if (args.functionName === "claim") {
        const onL1 = args.address.toLowerCase() === L1_MAPPING.toLowerCase();
        (onL1 ? chain.l1 : chain.l2).set(
          mocks.account.address!.toLowerCase(),
          getAddress(args.args[0]!)
        );
      }
      return `0x${"cd".repeat(32)}`;
    }
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("pairing states", () => {
  it("says L1 voting is paused when the pin doesn't match the chain", async () => {
    mocks.deploymentError = new DeploymentCheckError(["rollup: A vs B"]);
    renderPage();
    expect(
      (await screen.findByTestId("l1-registration-unavailable")).textContent
    ).toMatch(/^L1 voting is paused on this site\./);
  });

  it("says L1 voting is not available while no deployment is pinned", async () => {
    mocks.deploymentUnavailable = true;
    renderPage();
    expect(
      await screen.findByTestId("l1-registration-unavailable")
    ).toBeTruthy();
  });

  it("keeps the RPC URL and request body out of registration errors", async () => {
    const error = new HttpRequestError({
      url: "https://rpc.example/v2/KEY123",
      status: 429,
      body: { method: "eth_call", params: [] },
    });
    mocks.deploymentError = error;
    renderPage();
    const notice = await screen.findByTestId("l1-registration-unavailable");
    expect(notice.textContent).toContain(error.shortMessage);
    expect(notice.textContent).not.toMatch(/KEY123|rpc\.example|eth_call/);
  });

  it("says what failed when the deployment can't be read, and tries again", async () => {
    mocks.deploymentError = new Error("HTTP request failed. Status: 429");
    renderPage();
    expect(
      (await screen.findByTestId("l1-registration-unavailable")).textContent
    ).toBe(
      "Couldn't check the L1 voting contracts on Ethereum: HTTP request failed. Status: 429"
    );
    fireEvent.click(screen.getByText("Try again"));
    expect(mocks.refetchDeployment).toHaveBeenCalledOnce();
  });

  it("explains the same EOA's first vote without requiring advance registration", async () => {
    renderPage();
    expect(await status()).toBe("same");
    expect(regText("nothing")).toBe(
      "When you first vote, the vote panel will ask you to sign for the snapshot and confirm a one-time Ethereum claim. The claim is also required before proposing."
    );
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(queryRegElement("step-ethereum")).toBeNull();
    expect(regText("pairing-summary")).toContain("Vote with the same wallet");
    expect(queryRegElement("delegate-change")).toBeNull();
    await openAdvanced();
    // Today's source is the one selected, and marked current.
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis wallet votes on Ethereum with its own voting power: 5M ARB."
      )
    );
    const own = await source(ALICE);
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(own.textContent).toMatch(/^Your own voting powerCurrent/);
    expectPair(ALICE, ALICE);
    // Voting with its own, there's no bar: nothing goes unused.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with5M ARB",
      "Ethereum · You vote with5M ARB",
    ]);
    expect(queryRegElement("power-bar")).toBeNull();
    expect(regText("how")).toMatch(
      /It doesn't matter which network your wallet is on now\. Each step switches it when needed\./
    );
  });

  it("lets the connected EOA open Advanced on the registration card and return to the same pair", async () => {
    renderPage();
    await findRegElement("pairing-summary");
    const toggle = within(screen.getByTestId("l1-registration")).getByRole(
      "button",
      { name: /^Advanced/ }
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryRegElement("delegate-change")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expectPair(ALICE, ALICE);
    fireEvent.click(regElement("l1-voter-change"));
    expect(regElement("l1-voter-input")).toBeTruthy();
    fireEvent.click(toggle);
    expect(await status()).toBe("same");
    expect(regElement("pairing-summary")).toBeTruthy();
    expect(regElement("copy-link")).toBeTruthy();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("offers the same-address Safe shortcut and keeps Advanced separate from consent", async () => {
    connect(SAFE);
    renderPage();
    const useSame = await screen.findByRole("button", {
      name: /Use the same Safe address/,
    });
    expect(regElement("advanced").getAttribute("aria-expanded")).toBe("false");
    expect(queryRegElement("copy-link")).toBeNull();
    fireEvent.click(useSame);
    await findRegElement("pairing-summary");
    expect(regText("status")).toBe("Not started");
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
    await openAdvanced();
    expect(regElement("l1-voter-change")).toBeTruthy();
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it.each(["arbitrum", "ethereum"] as const)(
    "starts from a Safe on %s and checks the other Safe before review",
    async (on) => {
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
      chain.owners.set(OTHER.toLowerCase(), [BOB]);
      connect(on === "arbitrum" ? SAFE : OTHER);
      renderPage();
      const form = await findRegElement("safe-setup");
      expect(regText("safe-timing")).toMatch(
        /execute.*within 3 days.*Queuing.*7 days.*14 days/
      );
      const field = within(form).getByRole("textbox", {
        name:
          on === "arbitrum"
            ? "Ethereum Safe address"
            : "Arbitrum One Safe address",
      });
      const review = within(form).getByRole("button", {
        name: "Review pairing",
      });
      expect(queryRegElement("copy-link")).toBeNull();
      expect(queryRegElement("status")).toBeNull();
      fireEvent.change(field, { target: { value: ALICE } });
      await within(form).findByText(/No Safe found/);
      expect(review.hasAttribute("disabled")).toBe(true);
      fireEvent.change(field, {
        target: { value: on === "arbitrum" ? OTHER : SAFE },
      });
      await waitFor(() => expect(review.hasAttribute("disabled")).toBe(false));
      fireEvent.click(review);
      await findRegElement("pairing-summary");
      expect(regText("arbitrum-wallet")).toContain(SAFE);
      expect(regText("ethereum-wallet")).toContain(OTHER);
      expect(regElement("copy-link")).toBeTruthy();
      expect(regElement("advanced").getAttribute("aria-expanded")).toBe(
        "false"
      );
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    }
  );

  it("never tells the Ethereum Safe, or a Safe connected on the wrong chain, that the Arbitrum One Safe is its own", async () => {
    // SAFE is a Safe on Arbitrum One only, OTHER a Safe on Ethereum only, BOTH a Safe on both.
    const BOTH = addr(0x5b07);
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
    chain.owners.set(OTHER.toLowerCase(), [BOB]);
    chain.code.set(BOTH.toLowerCase(), "0x6080");
    chain.owners.set(BOTH.toLowerCase(), [BOB]);
    chain.balances.set(SAFE.toLowerCase(), BigInt(5) * MILLION_ARB);
    chain.delegatesTo.set(SAFE.toLowerCase(), SAFE);

    mocks.walletChainId = 1;
    connect(OTHER);
    renderPage();
    const form = await findRegElement("safe-setup");
    expect(form.textContent).not.toMatch(/\byour\b/i);
    fireEvent.change(
      within(form).getByRole("textbox", { name: "Arbitrum One Safe address" }),
      { target: { value: SAFE } }
    );
    const review = within(form).getByRole("button", { name: "Review pairing" });
    await waitFor(() => expect(review.hasAttribute("disabled")).toBe(false));
    fireEvent.click(review);
    await waitFor(() =>
      expect(regText("power")).toContain(
        "All from ARB held by the Arbitrum One Safe"
      )
    );
    expect(regText("pairing-summary")).not.toMatch(/\byour\b/i);

    cleanup();
    sessionStorage.clear();
    chain.l1.set(OTHER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("paired");
    expect(regText("pairing-summary")).not.toMatch(/\byour\b/i);

    cleanup();
    sessionStorage.clear();
    chain.l1.clear();
    chain.l2.clear();
    mocks.walletChainId = 42161;
    connect(BOTH);
    renderPage({ arbitrum: SAFE, ethereum: BOTH });
    await findRegElement("pairing-summary");
    expect(regText("pairing-summary")).not.toMatch(/\byour\b/i);
  });

  it("points an Ethereum Safe's form to the Arbitrum One addresses that named it", async () => {
    chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
    chain.ethereumCode.set(OTHER.toLowerCase(), "0x6080");
    chain.owners.set(OTHER.toLowerCase(), [BOB]);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    suggestSources(OTHER, SAFE);
    mocks.walletChainId = 1;
    connect(OTHER);
    renderPage();
    await findRegElement("safe-setup");
    const summary = await findRegElement("named-by-summary");
    expect(summary.textContent).toContain(
      "Review Arbitrum One addresses naming this wallet (1)"
    );
    fireEvent.click(within(summary).getByRole("button"));
    expect(regElement("advanced").getAttribute("aria-expanded")).toBe("true");
    expect((await source(SAFE)).textContent).toContain(
      "Names this wallet on Arbitrum One"
    );
  });

  it("moves focus to Advanced when the review of addresses naming this wallet opens it", async () => {
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    suggestSources(ALICE, SAFE);
    renderPage();
    const summary = await findRegElement("named-by-summary");
    const review = within(summary).getByRole("button");
    expect(review.getAttribute("aria-expanded")).toBe("false");
    review.focus();
    fireEvent.click(review);
    const advanced = regElement("advanced");
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(advanced);
  });

  it("keeps the warning and both addresses when Advanced opens on a linked Safe pair", async () => {
    connect(SAFE);
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    await findRegElement("pairing-summary");
    expect(regElement("from-link")).toBeTruthy();
    await openAdvanced();
    expect(regElement("from-link")).toBeTruthy();
    expectPair(SAFE, SAFE);
    expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
      false
    );
    expect(regElement("l2-submit").hasAttribute("disabled")).toBe(true);
  });

  it("opens a signer on its own pairing, with no Safe to set up, even signed in acting as the Safe", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    expectPair(ALICE, ALICE);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(regText("nothing")).toBe(
      "When you first vote, the vote panel will ask you to sign for the snapshot and confirm a one-time Ethereum claim. The claim is also required before proposing."
    );
    expect(queryRegElement("steps")).toBeNull();
    // Nothing on the page names the Safe: no row, link or step for it.
    expect(document.body.innerHTML.toLowerCase()).not.toContain(
      SAFE.slice(2).toLowerCase()
    );
    expect(
      document.querySelector(
        `[data-testid="l1-reg-source"][data-arbitrum="${SAFE}"]`
      )
    ).toBeNull();
    expect(screen.queryByText(/signers?$/)).toBeNull();
  });

  it.each([
    ["holder", ALICE, OTHER],
    ["visitor", SAFE, OTHER],
  ] as const)(
    "skips voter-only reads for a %s",
    async (_, arbitrum, ethereum) => {
      renderPage({ arbitrum, ethereum });
      await status();
      await waitFor(() =>
        expect(regText("after-arbitrum")).toContain("5M ARB")
      );
      expect(mocks.tokenRead.mock.calls).toEqual([["getVotes", arbitrum]]);
      expect(mocks.registrations).not.toHaveBeenCalled();
    }
  );

  it("shows the on-chain default while indexer suggestions are still loading", async () => {
    mocks.registrations.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(await status()).toBe("same");
    expect(mocks.registrations).toHaveBeenCalledOnce();
  });

  it("says so when the wallet's own claims can't be read, instead of showing a fresh pair", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = () => true;
    renderPage();
    expect(await findRegText("claims-error")).toMatch(/rate limited/);
    expect(queryRegElement("status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("paired");
    // Paired, the fields are read-only explorer links, each on its own chain.
    expect(
      regElement("delegate").querySelector("a")?.getAttribute("href")
    ).toBe(`https://arbiscan.io/address/${SAFE}`);
    expect(
      regElement("l1-voter").querySelector("a")?.getAttribute("href")
    ).toBe(`https://etherscan.io/address/${VOTER}`);
  });

  it("says so when the pairing can't be read", async () => {
    // The connected wallet's claims succeed, the selected source's does not.
    mocks.failClaimed = (who) => who === SAFE;
    renderPage({ arbitrum: SAFE, ethereum: ALICE });
    expect(await findRegText("pairing-error")).toMatch(/rate limited/);
    expect(queryRegElement("status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("half");
  });

  /** A voter picks a contract on Arbitrum One with no owners entry, read through real viem. */
  async function pickContractSource(answer: () => Promise<unknown>) {
    const contract = addr(0xc0de);
    chain.code.set(contract.toLowerCase(), "0x6080");
    mocks.ownersCall = answer;
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", contract);
  }

  it.each([
    [
      "reverts",
      () =>
        Promise.reject(
          Object.assign(new Error("execution reverted"), {
            code: 3,
            data: "0x",
          })
        ),
    ],
    [
      "reverts with no reason",
      () =>
        Promise.reject(
          Object.assign(new Error("execution reverted"), { code: -32000 })
        ),
    ],
    ["returns no data", () => Promise.resolve("0x")],
  ])(
    "tells a contract that isn't a Safe (getOwners %s) to send its claim itself",
    async (_, answer) => {
      await pickContractSource(answer);
      expect(
        await screen.findByText(/is a contract this page can't drive/)
      ).toBeTruthy();
      expect(queryRegElement("safe-owners-error")).toBeNull();
    }
  );

  it("says when a contract's owners can't be read, with Try again", async () => {
    await pickContractSource(() => Promise.reject(new Error("fetch failed")));
    const error = await findRegElement("safe-owners-error");
    expect(error.textContent).toMatch(/^Couldn't read who owns/);
    expect(within(error).getByText("Try again")).toBeTruthy();
    expect(
      screen.queryByText(/is a contract this page can't drive/)
    ).toBeNull();
  });

  it("says it's checking a contract's owners, and reads them again on Try again", async () => {
    let fail!: (error: Error) => void;
    await pickContractSource(() => new Promise((_, reject) => (fail = reject)));
    expect(await findRegText("safe-owners-loading")).toBe(
      "Checking the Safe's owners…"
    );
    expect(queryRegElement("safe-handoff")).toBeNull();
    expect(
      screen.queryByText(/is a contract this page can't drive/)
    ).toBeNull();

    await act(async () => fail(new Error("fetch failed")));
    const error = await findRegElement("safe-owners-error");
    expect(queryRegElement("safe-owners-loading")).toBeNull();
    mocks.ownersCall = () => Promise.resolve("0x");
    fireEvent.click(within(error).getByText("Try again"));
    expect(
      await screen.findByText(/is a contract this page can't drive/)
    ).toBeTruthy();
    expect(queryRegElement("safe-owners-error")).toBeNull();
  });

  it("shows a failed Arbitrum One claim read once, not again as the pairing's error", async () => {
    mocks.failClaimed = (who) => who.toLowerCase() === ALICE.toLowerCase();
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await findRegText("arbitrum-claim-error")).toMatch(/rate limited/);
    expect(queryRegElement("pairing-error")).toBeNull();
    expect(screen.getAllByText("Try again")).toHaveLength(1);
  });

  it("opens on its own voting power, lists the Safe that named it, and finishes that pairing on Ethereum", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();

    // Nothing changes until the wallet picks: it opens on today's source, its own.
    expect(await status()).toBe("same");
    const safe = await source(SAFE);
    expect(safe.getAttribute("aria-checked")).toBe("false");
    await waitFor(() =>
      expect(safe.textContent).toMatch(
        /Names this wallet on Arbitrum One.*5M ARB$/
      )
    );
    expect(queryRegElement("l1-submit")).toBeNull();

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    // The Safe's side is done; only this wallet's side is left.
    expectSteps("done", "now");
    const submit = await findRegElement("l1-submit");
    expect(submit.textContent).toMatch(
      /Name 0x5afe.*beef as the voting power source/i
    );
    await clickAction(submit);
    expectClaim(L1_MAPPING, SAFE, 1);
    await waitFor(async () => expect(await status()).toBe("paired"));
    // The done row says Done once, and links the transaction just sent.
    const step2 = regElement("step-ethereum");
    expect(step2.getAttribute("data-state")).toBe("done");
    expect(step2.textContent!.match(/Done/g)).toHaveLength(1);
    expect(
      within(step2)
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href")
    ).toBe(`https://etherscan.io/tx/${SENT_HASH}`);
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");
  });

  it("moves through a list with the arrow keys, and tabs into it once", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    const own = await source(VOTER);
    const safe = await source(SAFE);
    const tabStops = () =>
      [
        ...regElement("delegate").querySelectorAll<HTMLElement>(
          '[role="radio"]'
        ),
      ].map((r) => r.tabIndex);
    // Only the chosen row is in the tab order.
    await waitFor(() => expect(tabStops()).toEqual([0, -1, -1]));

    own.focus();
    fireEvent.keyDown(own, { key: "ArrowDown" });
    await waitFor(() => expect(safe.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(safe);
    expect(tabStops()).toEqual([-1, 0, -1]);

    fireEvent.keyDown(safe, { key: "ArrowUp" });
    await waitFor(() => expect(own.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(own);
  });

  it("keeps the focus in the list when an arrow key picks the row with an input", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    suggestSources(VOTER, SAFE);
    renderPage();
    await openAdvanced();
    expect(await status()).toBe("same");
    const own = await source(VOTER);
    const safe = await source(SAFE);
    const another = regElement("delegate-change");

    safe.focus();
    fireEvent.keyDown(safe, { key: "ArrowDown" });
    await waitFor(() =>
      expect(another.getAttribute("aria-checked")).toBe("true")
    );
    // The input opens under the row, and the next arrow key still moves through the list.
    expect(regElement("delegate-input")).toBeTruthy();
    expect(document.activeElement).toBe(another);
    fireEvent.keyDown(another, { key: "ArrowDown" });
    await waitFor(() => expect(own.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(own);

    // A click still puts the focus in the input.
    fireEvent.click(another);
    expect(document.activeElement).toBe(regElement("delegate-input"));
  });

  it("walks an EOA through naming a separate Ethereum address, then says which wallet does step 2", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    const submit = await step1Control("l1-reg-l2-submit");
    expect(regElement("step2-waits")).toBeTruthy();
    expect(queryRegElement("switch-ethereum")).toBeNull();
    await clickAction(submit);
    expectClaim(L2_MAPPING, VOTER, 42161);
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(regElement("l2-claim").getAttribute("data-names")).toBe(VOTER);
    // Step 1 done: step 2 now says which wallet does it.
    expect(regText("switch-ethereum")).toMatch(
      new RegExp(
        `Only ${VOTER} can send this, on Ethereum\\. If it's your wallet, switch to it\\.`,
        "i"
      )
    );
    // The pair is kept for the switch to the Ethereum wallet.
    expect(savedPair()).toEqual({ arbitrum: ALICE, ethereum: VOTER });
  });

  it("keeps a link's notice after the wallet switch when step 2's prompt is rejected", async () => {
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    const linked = { arbitrum: ALICE, ethereum: OTHER, fromLink: true };
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify(linked)
    );
    connect(OTHER);
    renderPage();
    await status();
    expect(await findRegElement("from-link")).toBeTruthy();
    let reject!: (error: unknown) => void;
    mocks.writeContractAsync.mockReturnValueOnce(
      new Promise((_, r) => (reject = r))
    );
    await clickAction(await findRegElement("l1-submit"));
    expect(queryRegElement("from-link")).toBeTruthy();
    await act(async () => {
      reject(Object.assign(new Error("User rejected"), { code: 4001 }));
    });
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(savedPair()).toEqual(linked);
  });

  it.each([
    [
      "Voting wallet",
      { arbitrum: ALICE, ethereum: OTHER },
      `[data-testid="l1-reg-voter"][data-ethereum="${OTHER}"]`,
    ],
    [
      "Voting power from",
      { arbitrum: SAFE, ethereum: ALICE },
      `[data-testid="l1-reg-source"][data-arbitrum="${SAFE}"]`,
    ],
  ])(
    "keeps a link's notice when the %s row already selected is clicked",
    async (_, link, selector) => {
      renderPage(link);
      await status();
      expect(await findRegElement("from-link")).toBeTruthy();
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(selector);
        expect(found?.getAttribute("aria-checked")).toBe("true");
        return found!;
      });
      fireEvent.click(row);
      await act(async () => {});
      expect(queryRegElement("from-link")).toBeTruthy();
      expect(savedPair()).toEqual({ ...link, fromLink: true });
    }
  );

  it("puts back a link's pair and its notice on Cancel after Change on Voting wallet", async () => {
    connect(VOTER);
    const link = { arbitrum: SAFE, ethereum: VOTER };
    renderPage(link);
    expect(await status()).toBe("half");
    expect(await findRegElement("from-link")).toBeTruthy();
    fireEvent.click(regElement("l1-voter-change"));
    expect(queryRegElement("from-link")).toBeNull();
    fireEvent.click(screen.getByText("Cancel"));
    expect(await status()).toBe("half");
    expectPair(SAFE, VOTER);
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(savedPair()).toEqual({ ...link, fromLink: true });
  });

  it("keeps a link's pair and its notice for the Safe through Connect the Safe", async () => {
    // A signer opens a link's pair after the wallet switch; the Safe hasn't named anyone.
    const linked = { arbitrum: SAFE, ethereum: ALICE, fromLink: true };
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify(linked)
    );
    renderPage();
    fireEvent.click(await findRegElement("safe-connect"));
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(savedPair()).toEqual(linked);

    // The Safe connects from Safe{Wallet}; the page remounts for it.
    cleanup();
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    await findRegElement("l1-voter");
    expectPair(SAFE, ALICE);
    expect(await findRegElement("from-link")).toBeTruthy();
  });
});
