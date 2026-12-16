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
/** What Safe{Wallet} answers a transaction with: its queue's hash, not a transaction. */
const SAFE_TX_HASH = `0x${"5a".repeat(32)}` as Hex;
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
    ensure: async () => {},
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
            chain.votes.get(args![0]!.toLowerCase()) ??
            BigInt(5) * BigInt(10) ** BigInt(24)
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

function savePair(arbitrum: Address, ethereum: Address) {
  sessionStorage.setItem(
    STORAGE_KEYS.L1_PAIRING_DRAFT,
    JSON.stringify({ arbitrum, ethereum })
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

async function submitArbitrumClaim() {
  renderPage();
  await status();
  await type("l1-reg-l1-voter", VOTER);
  await clickAction(await step1Control("l1-reg-l2-submit"));
}

async function status() {
  return (await findRegElement("status")).getAttribute("data-status");
}

/** The address a side shows (not while it's being chosen). */
function shown(testId: string) {
  return screen.getByTestId(testId).getAttribute("data-value");
}

/**
 * Choose a side's address the way a user does: open its input ("Change", or "Another … address"
 * in a list), type, Continue.
 */
async function type(testId: string, value: string) {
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
  return waitFor(() => {
    const row = document.querySelector<HTMLElement>(
      `[data-testid="l1-reg-source"][data-arbitrum="${arbitrum}"]`
    );
    expect(row).toBeTruthy();
    return row!;
  });
}

/** The rows of the "Voting wallet" list, by the Ethereum address each picks ("" for none). */
function voters() {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-testid="l1-reg-voter"]'),
  ].map((row) => ({
    ethereum: row.getAttribute("data-ethereum"),
    checked: row.getAttribute("aria-checked") === "true",
    text: row.textContent,
  }));
}

const todayText = () => regText("today");
const afterTiles = () =>
  [regText("after-arbitrum"), regText("after-ethereum")] as const;
const barParts = () =>
  [...regElement("power-bar").querySelectorAll<HTMLElement>("[data-part]")].map(
    (p) => [p.dataset.part, p.title]
  );

beforeEach(() => {
  vi.clearAllMocks();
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

  it("tells an EOA voting from its own address there's nothing to do", async () => {
    renderPage();
    expect(await status()).toBe("same");
    expect(regText("nothing")).toBe(
      "Nothing to do. On Ethereum this wallet votes with its own voting power."
    );
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(queryRegElement("step-ethereum")).toBeNull();
    // Today's source is the one selected, and marked current.
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis wallet votes on Ethereum with its own voting power: 5M ARB."
      )
    );
    const own = await source(ALICE);
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(own.textContent).toMatch(/^Your own voting powerCurrent/);
    expect(shown("l1-reg-delegate")).toBe(ALICE);
    expect(shown("l1-reg-l1-voter")).toBe(ALICE);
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

  it("opens a signer on its own pairing, with no Safe to set up, even signed in acting as the Safe", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(ALICE);
    expect(shown("l1-reg-l1-voter")).toBe(ALICE);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(regText("nothing")).toBe(
      "Nothing to do. On Ethereum this wallet votes with its own voting power."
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
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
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
    expect(stepState("arbitrum")).toBe("done");
    expect(stepState("ethereum")).toBe("now");
    const submit = await findRegElement("l1-submit");
    expect(submit.textContent).toMatch(
      /Name 0x5afe.*beef as your Arbitrum One address/i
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
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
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
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: ALICE, ethereum: VOTER });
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
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual(linked);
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
      expect(
        JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
      ).toEqual({ ...link, fromLink: true });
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
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(queryRegElement("from-link")).toBeTruthy();
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ ...link, fromLink: true });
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
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual(linked);

    // The Safe connects from Safe{Wallet}; the page remounts for it.
    cleanup();
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(ALICE);
    expect(await findRegElement("from-link")).toBeTruthy();
  });

  it("doesn't show step 1's finished transaction under the button for a different Ethereum address", async () => {
    await submitArbitrumClaim();
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    await type("l1-reg-l1-voter", OTHER);
    await waitFor(() => expect(stepState("arbitrum")).not.toBe("done"));
    const step = regElement("step-arbitrum");
    expect(step.textContent).toMatch(/replaces it with/);
    expect(regText("l2-submit")).toMatch(/Name 0x\S+ as your Ethereum address/);
    expect(step.textContent).not.toMatch(/View transaction/);
  });

  it.each([
    ["holder", "Continue"],
    ["holder", "Enter"],
    ["voter", "Continue"],
    ["voter", "Enter"],
  ] as const)(
    "keeps the pair while a step's wallet prompt is open (%s, %s)",
    async (mode, how) => {
      let resolve!: (hash: Hex) => void;
      mocks.writeContractAsync.mockReturnValueOnce(
        new Promise((r) => (resolve = r))
      );
      const holder = mode === "holder";
      if (!holder) {
        chain.l2.set(ALICE.toLowerCase(), VOTER);
        connect(VOTER);
      }
      renderPage({ arbitrum: ALICE, ethereum: VOTER });
      await status();
      // Open the input for the side this wallet picks, then press the step.
      const testId = holder ? "l1-reg-l1-voter" : "l1-reg-delegate";
      fireEvent.click(await screen.findByTestId(`${testId}-change`));
      await clickAction(
        holder
          ? await step1Control("l1-reg-l2-submit")
          : await findRegElement("l1-submit")
      );
      const input = screen.getByTestId(`${testId}-input`) as HTMLInputElement;
      fireEvent.change(input, { target: { value: holder ? OTHER : BOB } });
      const next = screen.getByTestId(`${testId}-continue`);
      expect((next as HTMLButtonElement).disabled).toBe(true);
      if (how === "Enter") fireEvent.submit(input.form!);
      else fireEvent.click(next);
      await act(async () => {});
      expect(shown(testId)).toBe(holder ? VOTER : ALICE);

      await act(async () => resolve(SENT_HASH));
      await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
      if (holder) expectClaim(L2_MAPPING, VOTER, 42161);
      else expectClaim(L1_MAPPING, ALICE, 1);
      expect(shown(testId)).toBe(holder ? VOTER : ALICE);
    }
  );

  it.each([
    ["an EOA", ALICE],
    ["a Safe", SAFE],
  ] as const)(
    "tells %s removing its Ethereum address that the address can vote until then",
    async (_, wallet) => {
      connect(wallet);
      chain.l2.set(wallet.toLowerCase(), VOTER);
      renderPage({ arbitrum: wallet, ethereum: zeroAddress });
      const wait = await findRegText("step1-wait");
      expect(wait).toContain(
        `Until then, ${VOTER} can still vote on Ethereum with Connected wallet's voting power.`
      );
      expect(wait).not.toContain(zeroAddress);
      expect(wait).not.toMatch(/won't count/);
    }
  );

  it("tells another wallet what the Arbitrum One side names, not what its step 1 would replace", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await findRegElement("safe-handoff");
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(queryRegElement("arbitrum-replace-confirm")).toBeNull();
    expect(regText("arbitrum-names-other")).toMatch(
      /^On Arbitrum One, 0x\S+ names 0x\S+ as its Ethereum address, not 0x\S+\. Only 0x\S+ can change that\.$/
    );
    expect(regText("arbitrum-names-other")).toContain(VOTER.slice(-4));
  });

  it("prints in full the Arbitrum One address step 2's button names", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    expect((await findRegElement("l1-submit")).textContent).toMatch(
      new RegExp(`^Name ${SAFE} as your Arbitrum One address`)
    );
  });

  it("prints in full the address a contract this page can't drive has to name", async () => {
    const contract = getAddress("0xc0de00000000000000000000000000000000c0de");
    chain.code.set(contract.toLowerCase(), "0x6080");
    connect(VOTER);
    renderPage({ arbitrum: contract, ethereum: OTHER });
    await waitFor(() =>
      expect(regText("todo")).toContain(`DelegateMapping.claim(${OTHER})`)
    );
    // Who sends it follows the address format, here full.
    expect(regText("tx-details")).toContain(`sent by ${contract}`);
  });

  it("numbers the Ethereum row 2 once step 1 is done, as its popover says", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    await waitFor(() => expect(stepState("ethereum")).toBe("now"));
    expect(stepState("arbitrum")).toBe("done");
    const row = regElement("step-ethereum");
    expect(row.querySelector("span")!.textContent).toBe("2");
    expect(
      within(row)
        .getByTestId("l1-reg-step2-optional-why")
        .getAttribute("aria-label")
    ).toBe("Why step 2 is optional");
  });

  it("says the address, not this wallet, votes with its own voting power when the same-address pair isn't this wallet", async () => {
    renderPage({ arbitrum: OTHER, ethereum: OTHER });
    expect(await status()).toBe("same");
    expect(regText("nothing")).toBe(
      "Nothing to do. On Ethereum this address votes with its own voting power."
    );
  });

  it("prints the addresses in After this as the address format says", async () => {
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        `Arbitrum One · ${SAFE} votes with5M ARB`,
        `Ethereum · ${OTHER} votes with5M ARB`,
      ])
    );

    cleanup();
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    await waitFor(() =>
      expect(barParts()).toContainEqual([
        "theirs",
        `${SAFE}'s voting power: 5M ARB`,
      ])
    );
  });

  it("doesn't call the wallet's voting power unused while the address it names on Arbitrum One can vote with it", async () => {
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    chain.l1.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("paired");
    expect(await findRegText("after-also-votes")).toBe(
      `On Arbitrum One this wallet still names ${OTHER}, which can vote on Ethereum with your voting power (5M ARB).`
    );
    expect(barParts()).toEqual([["theirs", `${SAFE}'s voting power: 5M ARB`]]);
    expect(regText("after")).not.toMatch(/not used/i);
  });

  it("doesn't guess what a connected Safe votes with while its code can't be read", async () => {
    connect(SAFE);
    // Only the Safe's code read fails.
    const read = chain.code.get.bind(chain.code);
    const failCode = vi
      .spyOn(chain.code, "get")
      .mockImplementation((key: string) => {
        if (key === SAFE.toLowerCase()) throw new Error("RPC rate limited");
        return read(key);
      });
    try {
      renderPage({ arbitrum: SAFE, ethereum: OTHER });
      expect(await findRegText("pairing-error")).toMatch(/rate limited/);
      expect(queryRegElement("today")).toBeNull();
      // Neither "This wallet itself" nor "None yet": both depend on the code.
      expect(voters().map((v) => v.ethereum)).toEqual([OTHER]);
    } finally {
      failCode.mockRestore();
    }
  });

  it("pairs a Safe on both chains with its own address from a link, each step from a session on that step's chain", async () => {
    // SAFE has code on both chains: the fake's code is the same on each unless set apart.
    connect(SAFE);
    // From the vote panel, the Safe is connected on Ethereum.
    mocks.walletChainId = 1;
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    expect(await status()).toBe("half");
    expect(regText("from-link")).toMatch(/^This pair came from a link\./);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(voters()).toEqual([
      {
        ethereum: "",
        checked: false,
        text: "None yetCurrentIts voting power isn't used on Ethereum.",
      },
      { ethereum: SAFE, checked: true, text: "This address on Ethereum" },
    ]);
    expect(queryRegElement("nothing")).toBeNull();
    expect(stepState("arbitrum")).toBe("now");
    expect(stepState("ethereum")).toBe("later");
    expect(regText("step-arbitrum")).toMatch(
      /^1On Arbitrum One, this address names itself as its Ethereum address/
    );
    expect(regText("step-arbitrum")).toMatch(
      /votes from Connected wallet on Ethereum can't use Connected wallet's voting power\./
    );
    expect(regText("step-ethereum")).toMatch(
      /^2On Ethereum, this address names itself as its Arbitrum One address/
    );
    expect(regText("step2-waits")).toBe("Available after the step above.");
    expect(regText("switch-arbitrum")).toBe(
      "Next: connect this address on Arbitrum One.Switch wallet"
    );
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(queryRegElement("handover-check")).toBeNull();

    // Step 1 from a Safe{Wallet} session on Arbitrum One.
    cleanup();
    mocks.params = new URLSearchParams();
    mocks.walletChainId = 42161;
    renderPage();
    expect(await status()).toBe("half");
    expect(regText("from-link")).toMatch(/^This pair came from a link\./);
    expect(regText("handover-address")).toBe(SAFE);
    const step1 = await step1Control("l1-reg-l2-submit");
    expect(step1.textContent).toContain(
      `Name ${SAFE} as your Ethereum address`
    );
    await clickAction(step1);
    expectClaim(L2_MAPPING, SAFE, 42161);
    await waitFor(() => expect(stepState("arbitrum")).toBe("done"));
    expect(stepState("ethereum")).toBe("now");
    expect(regText("switch-ethereum")).toBe(
      "Next: connect this address on Ethereum.Switch wallet"
    );
    expect(queryRegElement("l1-submit")).toBeNull();

    // Step 2 from a session on Ethereum.
    cleanup();
    mocks.walletChainId = 1;
    renderPage();
    const step2 = await findRegElement("l1-submit");
    expect(step2.textContent).toContain(
      `Name ${SAFE} as your Arbitrum One address`
    );
    await clickAction(step2);
    expectClaim(L1_MAPPING, SAFE, 1);
    await waitFor(() =>
      expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.")
    );
    expect(await status()).toBe("paired");
  });

  it.each(["types", "picks"])(
    "pairs a Safe on both chains with its own address when it %s that address as its voting wallet",
    async (how) => {
      connect(SAFE);
      renderPage();
      // It still opens with the Ethereum side to choose.
      await waitFor(() =>
        expect(voters().map((v) => v.ethereum)).toEqual(["", SAFE])
      );
      expect(voters()[0]).toMatchObject({ checked: true });
      expect(voters()[1]).toMatchObject({
        checked: false,
        text: "This address on Ethereum",
      });
      expect(queryRegElement("steps")).toBeNull();

      if (how === "types") await type("l1-reg-l1-voter", SAFE);
      else
        fireEvent.click(
          document.querySelector<HTMLElement>(
            `[data-testid="l1-reg-voter"][data-ethereum="${SAFE}"]`
          )!
        );
      expect(await status()).toBe("half");
      expect(voters()[1]).toMatchObject({ ethereum: SAFE, checked: true });
      expect(stepState("arbitrum")).toBe("now");
      expect(stepState("ethereum")).toBe("later");
      // Kept for the Safe{Wallet} session on the other chain.
      expect(
        JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
      ).toEqual({ arbitrum: SAFE, ethereum: SAFE });
    }
  );

  it("reads a Safe on both chains that names itself on each as paired", async () => {
    connect(SAFE);
    chain.l2.set(SAFE.toLowerCase(), SAFE);
    chain.l1.set(SAFE.toLowerCase(), SAFE);
    renderPage();
    expect(await status()).toBe("paired");
    expect(voters()).toEqual([
      {
        ethereum: SAFE,
        checked: true,
        text: "This address on EthereumCurrent",
      },
    ]);
    expect(stepState("arbitrum")).toBe("done");
    expect(stepState("ethereum")).toBe("done");
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");
  });

  it("links the mined replacement after speeding up step 1", async () => {
    mocks.replaced = "repriced";
    mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    await submitArbitrumClaim();
    const link = await within(regElement("step-arbitrum")).findByText(
      /View transaction/
    );
    const href = link.closest("a")!.getAttribute("href");
    expect(href).toContain(REPRICED_HASH);
    expect(href).not.toContain(SENT_HASH);
  });

  it("keeps waiting on step 1's transaction after a receipt wait times out", async () => {
    mocks.receiptTimeouts = 1;
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Arbitrum One")
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    const link = within(regElement("step-arbitrum")).getByText(
      /View transaction/
    );
    expect(link.closest("a")!.getAttribute("href")).toContain(SENT_HASH);
  });

  it("holds the pair and every other control while step 1's wallet prompt is open", async () => {
    // ALICE names VOTER today; a link pairs her with OTHER instead.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    let resolve!: (hash: Hex) => void;
    mocks.writeContractAsync.mockReturnValueOnce(
      new Promise((r) => (resolve = r))
    );
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    const submit = (await step1Control(
      "l1-reg-l2-submit"
    )) as HTMLButtonElement;
    const radios = () => screen.getAllByRole<HTMLButtonElement>("radio");
    expect(radios().some((r) => r.disabled)).toBe(false);

    await clickAction(submit);
    expectClaim(L2_MAPPING, OTHER, 42161);
    expect(submit.textContent).toBe("Confirm in your wallet…");
    expect(submit.disabled).toBe(true);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect((regElement("handover-confirm") as HTMLInputElement).disabled).toBe(
      true
    );
    expect((regElement("from-link-own") as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(
      document.querySelector(
        `[data-testid="l1-reg-voter"][data-ethereum="${VOTER}"]`
      )!
    );
    await act(async () => {});
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);

    await act(async () => resolve(SENT_HASH));
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Named on Arbitrum One")
    );
    expect(radios().some((r) => r.disabled)).toBe(false);
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
  });

  it("doesn't toast when the wallet prompt is rejected, and offers step 1 again", async () => {
    mocks.writeContractAsync.mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), { code: 4001 })
    );
    await submitArbitrumClaim();
    const submit = regElement("l2-submit") as HTMLButtonElement;
    await waitFor(() =>
      expect(submit.textContent).toBe(`Name ${VOTER} as your Ethereum address`)
    );
    expect(submit.disabled).toBe(false);
    expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("doesn't count step 1 as done when its transaction reverts", async () => {
    mocks.reverted = true;
    // A reverted claim changes nothing on chain.
    mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Transaction failed on chain",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(stepState("arbitrum")).toBe("now");
    expect(regText("step-arbitrum")).not.toMatch(/View transaction/);
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(false);
  });

  it("doesn't count step 1 as done when the wallet cancelled the transaction", async () => {
    // The cancel mines a transfer in its place, so the claim never lands.
    mocks.replaced = "cancelled";
    mocks.writeContractAsync.mockResolvedValue(`0x${"cd".repeat(32)}`);
    await submitArbitrumClaim();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The transaction was cancelled in your wallet.",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(regText("step-arbitrum")).not.toMatch(/View transaction/);
  });

  function renderRemoval() {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage({
      arbitrum: ALICE,
      ethereum: zeroAddress,
    });
  }

  it("says what each side names when an EOA this wallet names on Ethereum names another wallet", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    expect(regText("status")).toBe("Not named back");
    // The EOA can still sign for this wallet on a proposal, as step 1's wait line says.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x\S+ on Ethereum, but 0x\S+ names another wallet on Arbitrum One, so votes from this wallet count only on proposals 0x\S+ signs for\.$/
      )
    );
    const current = await source(ALICE);
    expect(current.textContent).toMatch(
      /CurrentThis wallet names it on Ethereum, but it names another wallet on Arbitrum One, so votes count only on proposals it signs for\./
    );
    expect(regText("step1-wait")).toMatch(/only on proposals 0x\S+ signs for/);
    expect(regElement("l2-claim").getAttribute("data-names")).toBe(OTHER);
    // This wallet named the Arbitrum One side on Ethereum, which doesn't make that side its own:
    // the page says what that side names and who can change it, and offers no replacement.
    expect(regText("switch-arbitrum")).toMatch(/^Only 0x\S+ can send this/);
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(regText("arbitrum-names-other")).toMatch(
      /names 0x\S+ as its Ethereum address, not Connected wallet\. Only 0x\S+ can change that\.$/
    );
  });

  it("says votes from a wallet naming a Safe that names another wallet don't count", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x\S+ on Ethereum, but 0x\S+ doesn't name it back on Arbitrum One, so its votes on Ethereum don't count on new proposals\.$/
      )
    );
    expect((await source(SAFE)).textContent).toMatch(
      /CurrentDoesn't count today: this wallet names it on Ethereum, but it doesn't name this wallet on Arbitrum One\./
    );
    expect(queryRegElement("arbitrum-replaces")).toBeNull();
    expect(await findRegElement("arbitrum-names-other")).toBeTruthy();
  });

  it("says votes from a wallet naming an EOA that names nobody count only on proposals it signs for", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    expect(regText("status")).toBe("Needs a signature per proposal");
    // Only this wallet's claim on Ethereum links them. Today says which chain each claim is on,
    // and that the EOA's signature is still needed on each proposal.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x\S+ on Ethereum\. 0x\S+ names nobody on Arbitrum One, so votes from this wallet count only on proposals 0x\S+ signs for, with its voting power \(5M ARB\)\. Send 0x\S+ each proposal's signing link from the vote panel, or ask 0x\S+ to name this wallet on Arbitrum One\.$/
      )
    );
    expect(todayText()).not.toMatch(/don't count/);
    expect((await source(ALICE)).textContent).toMatch(
      /CurrentThis wallet names it on Ethereum\. It names nobody on Arbitrum One, so votes count only on proposals it signs for\./
    );
    expect(stepState("arbitrum")).toBe("now");
    // Step 1's wait note agrees: until then the EOA signs per proposal.
    expect(regText("step1-wait")).toMatch(
      /Until then, votes from Connected wallet on Ethereum use 0x\S+'s voting power only on proposals 0x\S+ signs for, with the signing link from the vote panel\.$/
    );
  });

  it("shows a working pairing as current and done, and picking its own voting power undoes it on Ethereum", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("paired");
    const safe = await source(SAFE);
    expect(safe.getAttribute("aria-checked")).toBe("true");
    expect(safe.textContent).toMatch(/Current/);
    for (const step of ["arbitrum", "ethereum"]) {
      const row = screen.getByTestId(`l1-reg-step-${step}`);
      expect(row.getAttribute("data-state")).toBe("done");
      // Each step shows the logo of the chain its transaction goes to.
      expect(
        row
          .querySelector("img[data-chain-logo]")
          ?.getAttribute("data-chain-logo")
      ).toBe(step);
    }
    expect(regText("nothing")).toBe("Nothing to do. This pairing is set up.");

    // Its own voting power: the Ethereum side names this wallet itself instead, and says what that
    // replaces.
    fireEvent.click(await source(VOTER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(VOTER));
    expect(queryRegElement("step-arbitrum")).toBeNull();
    expect(await findRegText("replaces")).toMatch(
      /This replaces your current pairing with 0x5afe.*\(its voting power: 5M ARB now\)\. On new proposals voted on Ethereum, its votes use its own voting power \(5M ARB now\) instead\. A vote not yet cast on a proposal already open uses the new pairing too\./i
    );
    const undo = regElement("l1-submit");
    expect(undo.textContent).toMatch(
      /^Name this wallet as its own Arbitrum One address/
    );
    await clickAction(undo);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L1_MAPPING, VOTER, 1);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("undoes the wallet's Arbitrum One claim when it picks itself to vote with its voting power", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("half");
    await waitFor(() =>
      expect(voters().find((v) => v.ethereum === ALICE)?.text).toMatch(
        /^This wallet itself/
      )
    );
    fireEvent.click(
      screen
        .getAllByTestId("l1-reg-voter")
        .find((row) => row.getAttribute("data-ethereum") === ALICE)!
    );
    const step = await findRegElement("step-arbitrum");
    expect(step.textContent).toMatch(
      /^1On Arbitrum One, this wallet names itself/
    );
    // Until step 1 counts, the wallet signs as itself and VOTER can still use its voting power.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet votes on Ethereum with its own voting power: 5M ARB, signing for each proposal\. On Arbitrum One it still names 0x\S+, which can vote with this voting power too\. On each proposal, whichever of the two votes first uses it\.$/
      )
    );
    const wait = regText("step1-wait");
    expect(wait).toMatch(
      /Until then, this wallet can still vote on Ethereum with its own voting power by signing for each proposal, and 0x\S+ can vote with it too\. On each proposal, whichever of the two votes first uses it\.$/
    );
    expect(wait).not.toMatch(/Connected wallet|can't use/);
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.textContent).toMatch(
      /^Name this wallet as its own Ethereum address/
    );
    // It replaces what the wallet names today, so it waits for the confirm.
    expect(submit.disabled).toBe(true);
    fireEvent.click(regElement("arbitrum-replace-confirm"));
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L2_MAPPING, ALICE, 42161);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("shows both sides with Change when the linked pair has neither side this wallet", async () => {
    connect(OTHER);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(regElement("delegate-change")).toBeTruthy();
    expect(regElement("l1-voter-change")).toBeTruthy();
    expect(queryRegElement("source")).toBeNull();
    expect(queryRegElement("voter")).toBeNull();
    expect(await findRegText("safe-handoff")).toMatch(
      /^Only .* can send this, from Safe\{Wallet\}/
    );
  });

  it("calls a pair half done, not signing per proposal, when its Ethereum side isn't this wallet", async () => {
    // OTHER names ALICE on Ethereum; ALICE names no one. A link pairs them.
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await status()).toBe("half");
    expect(regText("status")).toBe("Half done");
    const step2 = regElement("step-ethereum");
    expect(step2.getAttribute("data-state")).toBe("done");
    expect(
      within(step2).getByTestId("l1-reg-l1-claim-unchecked").textContent
    ).toBe(
      `${OTHER} sent this on Ethereum. Any address can name any Arbitrum One address there, so it doesn't show who controls ${OTHER}.`
    );
  });

  it("warns that naming a new Arbitrum address replaces the current pairing", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), OTHER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    // Paired on Ethereum with OTHER, an EOA that never named it back: it signs per proposal.
    expect(await status()).toBe("signing");
    await type("l1-reg-delegate", SAFE);
    expect(await findRegText("replaces")).toMatch(
      /replaces your current pairing/
    );
  });

  it("spells out and confirms a step 1 that replaces what the Arbitrum address names", async () => {
    // ALICE is paired with VOTER. A link pairs her with OTHER instead.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage({ arbitrum: ALICE, ethereum: OTHER });
    expect(await status()).toBe("half");
    const notice = await findRegElement("arbitrum-replaces");
    expect(notice.textContent).toContain(VOTER);
    expect(notice.textContent).toContain(OTHER);
    const submit = regElement("l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // From a link, the button names the full address.
    expect(submit.textContent).toContain(OTHER);

    fireEvent.click(regElement("arbitrum-replace-confirm"));
    // The replace is confirmed; OTHER still has to be ticked as the user's.
    expect(queryRegElement("arbitrum-replace-confirm")).toBeNull();
    expect(submit.disabled).toBe(true);
    fireEvent.click(regElement("handover-confirm"));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(chain.l2.get(ALICE.toLowerCase())).toBe(OTHER));
  });

  describe("step 1 for another Ethereum address", () => {
    const check = () => queryRegElement("handover-check");

    it("prints the address in full, says what step 1 does, and waits for a tick", async () => {
      chain.votes.set(ALICE.toLowerCase(), BigInt(20) * MILLION_ARB);
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      const box = await findRegElement("handover-check");
      expect(
        within(box).getByTestId("l1-reg-handover-address").textContent
      ).toBe(OTHER);
      expect(box.textContent).toContain(
        "This step lets it vote on Ethereum with your voting power (20M ARB now) on every new proposal, until you name another Ethereum address. Only continue if it's your own Ethereum wallet, or you confirmed it with its owner yourself."
      );
      const submit = regElement("l2-submit") as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(submit);
      expect(chain.l2.get(ALICE.toLowerCase())).toBeUndefined();

      const tick = within(box).getByTestId(
        "l1-reg-handover-confirm"
      ) as HTMLInputElement;
      fireEvent.click(tick);
      expect(submit.disabled).toBe(false);
      // Unticking takes it back.
      fireEvent.click(tick);
      expect(submit.disabled).toBe(true);
    });

    it("asks again if the claim being replaced changes on chain", async () => {
      chain.l2.set(ALICE.toLowerCase(), BOB);
      const client = renderPage({ arbitrum: ALICE, ethereum: OTHER });
      fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
      fireEvent.click(await findRegElement("handover-confirm"));
      const submit = () => regElement("l2-submit") as HTMLButtonElement;
      expect(submit().disabled).toBe(false);
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      await act(async () => {
        await client.invalidateQueries({ queryKey: ["l1-voting", "claim"] });
      });
      await waitFor(() =>
        expect(regText("arbitrum-replaces")).toContain(VOTER)
      );
      expect(submit().disabled).toBe(true);
      expect(queryRegElement("arbitrum-replace-confirm")).toBeTruthy();
      expect((regElement("handover-confirm") as HTMLInputElement).checked).toBe(
        false
      );
    });

    it("asks again after a change, even when returning to the first address", async () => {
      chain.l2.set(ALICE.toLowerCase(), BOB);
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
      fireEvent.click(await findRegElement("handover-confirm"));
      for (const target of [VOTER, OTHER]) {
        await type("l1-reg-l1-voter", target);
        await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(target));
        expect(await findRegElement("arbitrum-replace-confirm")).toBeTruthy();
        const tick = await findRegElement("handover-confirm");
        expect((tick as HTMLInputElement).checked).toBe(false);
        expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(
          true
        );
      }
    });

    it("isn't asked when the wallet names itself or removes its Ethereum address", async () => {
      renderRemoval();
      await findRegElement("l2-submit");
      expect(check()).toBeNull();
    });

    it("isn't shown to the Ethereum wallet, which doesn't send step 1", async () => {
      connect(VOTER);
      chain.l1.set(VOTER.toLowerCase(), ALICE);
      renderPage();
      await findRegElement("switch-arbitrum");
      expect(check()).toBeNull();
    });

    it("isn't shown to a signer looking at a Safe's step, only to the Safe connected", async () => {
      renderPage({ arbitrum: SAFE, ethereum: VOTER });
      expect(await findRegElement("safe-handoff")).toBeTruthy();
      expect(check()).toBeNull();

      cleanup();
      connect(SAFE);
      renderPage();
      const box = await findRegElement("handover-check");
      expect(box.textContent).toContain("your voting power");
      const submit = regElement("l2-submit") as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(within(box).getByTestId("l1-reg-handover-confirm"));
      expect(submit.disabled).toBe(false);
    });
  });

  describe("Copy pairing link", () => {
    it("hands a Safe's unfinished pair to the second wallet without sending anything", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      connect(SAFE);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      renderPage({ ref: "vote-panel" });
      await status();
      await clickAction(
        screen.getByRole("button", { name: "Copy pairing link" })
      );
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${VOTER}`
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Pairing link copied",
        expect.anything()
      );

      cleanup();
      sessionStorage.clear();
      connect(VOTER);
      const link = new URL(writeText.mock.calls[0]![0]);
      renderPage(Object.fromEntries(link.searchParams));
      await findRegElement("from-link");
      expect(stepState("arbitrum")).toBe("done");
      expect(stepState("ethereum")).toBe("now");
      expect(await findRegText("l1-submit")).toContain(SAFE);
      expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    });

    it("copies the selected addresses, including a self-pair, and waits for edits to be confirmed", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      renderPage();
      await clickAction(await findRegElement("copy-link"));
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${ALICE}&ethereum=${ALICE}`
      );
      fireEvent.click(regElement("delegate-change"));
      fireEvent.change(regElement("delegate-input"), {
        target: { value: SAFE },
      });
      expect(queryRegElement("copy-link")).toBeNull();
      fireEvent.click(regElement("delegate-continue"));
      await clickAction(await findRegElement("copy-link"));
      expect(writeText).toHaveBeenLastCalledWith(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${ALICE}`
      );
    });

    it("offers the link for manual copying when clipboard access is denied", async () => {
      vi.stubGlobal("navigator", {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error("Denied")),
        },
      });
      renderPage({ arbitrum: SAFE, ethereum: VOTER });
      await clickAction(await findRegElement("copy-link"));
      const fallback = screen.getByRole<HTMLInputElement>("textbox", {
        name: /copy this pairing link manually/i,
      });
      expect(fallback.readOnly).toBe(true);
      expect(fallback.value).toBe(
        `${window.location.origin}/delegates/l1-registration?arbitrum=${SAFE}&ethereum=${VOTER}`
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      fireEvent.click(regElement("from-link-own"));
      expect(fallback.isConnected).toBe(false);
    });
  });

  describe("a pair from a link", () => {
    const linkNotice = () => queryRegElement("from-link");

    it("says where it came from and prints both addresses", async () => {
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      expect(await status()).toBe("half");
      expect(await findRegText("from-link")).toBe(
        `This pair came from a link. Before you send anything, check both addresses with whoever sent it.Arbitrum OneConnected walletEthereum${OTHER}Use my own pairing instead`
      );
      expect(
        JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
      ).toEqual({ arbitrum: ALICE, ethereum: OTHER, fromLink: true });
    });

    it("says so again after the wallet switch", async () => {
      sessionStorage.setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify({ arbitrum: ALICE, ethereum: OTHER, fromLink: true })
      );
      connect(OTHER);
      renderPage();
      expect(await status()).toBe("half");
      expect(await findRegElement("from-link")).toBeTruthy();
    });

    it("goes back to the wallet's own pairing on request", async () => {
      renderPage({ arbitrum: ALICE, ethereum: OTHER });
      fireEvent.click(await findRegElement("from-link-own"));
      expect(await status()).toBe("same");
      expect(linkNotice()).toBeNull();
      expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
    });
  });

  it("says what a Safe names on Arbitrum One, and that only the Safe sends its step 1", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage({ arbitrum: SAFE, ethereum: OTHER });
    await findRegElement("arbitrum-names-other");
    expect(await findRegElement("safe-handoff")).toBeTruthy();
    expect(queryRegElement("l2-submit")).toBeNull();
  });

  it("confirms a step 1 that removes the Arbitrum address's Ethereum address", async () => {
    renderRemoval();
    expect(await findRegText("arbitrum-replaces")).toMatch(/removes it/);
    expect(queryRegElement("copy-link")).toBeNull();
    expect((regElement("l2-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(regText("arbitrum-replace-confirm")).toBe("Remove it");
  });

  it("says a finished removal is done, and doesn't offer it again", async () => {
    renderRemoval();
    fireEvent.click(await findRegElement("arbitrum-replace-confirm"));
    await clickAction(regElement("l2-submit"));
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(queryRegElement("step-arbitrum")).toBeNull());
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(regText("nothing")).toBe(
      "Nothing to do. On Arbitrum One, this address names no Ethereum address."
    );
    expect(queryRegElement("status")).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Removed on Arbitrum One");
    expect(chain.l2.get(ALICE.toLowerCase())).toBe(zeroAddress);
  });

  it("starts on Arbitrum One: step 2 has no button until step 1 is done", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(await findRegText("step2-waits")).toBe(
      "Available after the step above."
    );
    expect(regElement("step-arbitrum")).toBeTruthy();
    expect(queryRegElement("l1-submit")).toBeNull();
  });

  it("keeps the pair across the switch to the wallet that does step 1", async () => {
    // VOTER names ALICE on Ethereum; ALICE, an EOA, names no one on Arbitrum One.
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    expect(await findRegElement("switch-arbitrum")).toBeTruthy();

    // The user switches to ALICE in the wallet; the page remounts for her.
    cleanup();
    connect(ALICE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect((await step1Control("l1-reg-l2-submit")).textContent).toContain(
      `Name ${VOTER} as your Ethereum address`
    );
  });

  it("drops only its own query params from the link", async () => {
    renderPage({
      arbitrum: SAFE,
      ethereum: VOTER,
      ref: "vote-panel",
    });
    await status();
    expect(mocks.replace).toHaveBeenCalledWith(
      "/delegates/l1-registration?ref=vote-panel",
      { scroll: false }
    );
  });

  it("doesn't restore a saved pair the connected wallet isn't in", async () => {
    savePair(OTHER, OTHER);
    connect(VOTER);
    renderPage();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    // Kept for when a wallet in it comes back.
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: OTHER, ethereum: OTHER });
  });

  it("lets a wallet with voting power of its own pick another source, and shows what each uses", async () => {
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: ALICE.toLowerCase() },
    ]);
    chain.votes.set(
      ALICE.toLowerCase(),
      BigInt(601) * BigInt(10) ** BigInt(24)
    );
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("same");
    // Today it names nothing on Ethereum, so it votes with its own: that row is current.
    await waitFor(() =>
      expect(todayText()).toBe(
        "TodayThis wallet votes on Ethereum with its own voting power: 601M ARB."
      )
    );
    const own = await source(ALICE);
    // None of the 601M is ARB it holds: all of it was delegated to it.
    await waitFor(() =>
      expect(own.textContent).toBe(
        "Your own voting powerCurrentAll of it delegated to you by other holders601M ARB"
      )
    );
    const safe = await source(SAFE);
    await waitFor(() =>
      expect(safe.textContent).toMatch(
        /Names this wallet on Arbitrum One5M ARB$/
      )
    );

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    // Afterwards it votes with its own on Arbitrum One and the Safe's on Ethereum.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with601M ARB",
      "Ethereum · You vote with5M ARB",
    ]);
    expect(barParts().map(([part]) => part)).toEqual(["unused", "theirs"]);
    // The Safe already names it: only this wallet's step is left, to name the Safe on Ethereum.
    expect(stepState("arbitrum")).toBe("done");
    expect(regElement("step-ethereum").contains(regElement("l1-submit"))).toBe(
      true
    );
    expect(regText("tx-details")).toMatch(
      /claim\(0x5afe.*\) on the delegate mapping on Ethereum$/i
    );

    // Back to its own: nothing to do.
    fireEvent.click(own);
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(queryRegElement("l1-submit")).toBeNull();
    expect(regElement("nothing")).toBeTruthy();
  });

  it("pairs with the typed Safe without moving any of the wallet’s own ARB", async () => {
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * MILLION_ARB);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    await waitFor(async () =>
      expect((await source(ALICE)).textContent).toMatch(
        /80M ARB you hold \+ 20M ARB delegated to you by others100M ARB$/
      )
    );
    await type("l1-reg-delegate", SAFE);
    const submit = await findRegElement("l1-submit");
    // The only steps are the two claims: none moves the wallet's ARB.
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-testid^="l1-reg-step-"]'
        ),
      ].map((row) => row.dataset.testid)
    ).toEqual(["l1-reg-step-arbitrum", "l1-reg-step-ethereum"]);
    expect(regText("tx-details")).not.toMatch(/delegate\(/);
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · You vote with100M ARB",
        "Ethereum · You vote with5M ARB",
      ])
    );
    await clickAction(submit);
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expectClaim(L1_MAPPING, SAFE, 1);
  });

  it("keeps today's pairing as the current option when the wallet already votes with another address", async () => {
    savePair(SAFE, ALICE);
    chain.votes.set(ALICE.toLowerCase(), BigInt(601) * MILLION_ARB);
    chain.votes.set(OTHER.toLowerCase(), BigInt(7) * MILLION_ARB);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // On Ethereum ALICE names OTHER, which names her back: she votes with OTHER's 7M today.
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), ALICE);
    renderPage();
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayOn Arbitrum One, 0x\S+ names this wallet, so it votes on Ethereum with 0x\S+'s voting power: 7M ARB\.$/
      )
    );
    const today = await source(OTHER);
    expect(today.textContent).toMatch(/Current7M ARB$/);
    expect(today.getAttribute("aria-checked")).toBe("false");
    expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
    expect(await findRegText("replaces")).toMatch(
      /replaces your current pairing with 0x.* \(its voting power: 7M ARB now\)\. On new proposals voted on Ethereum, its votes use 0x5afe.*'s voting power \(5M ARB now\) instead\./i
    );
  });

  it("keeps today's voting power unknown after a failed read and lets the wallet retry", async () => {
    savePair(SAFE, ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // ALICE names OTHER on Ethereum; OTHER names BOB, so her votes don't count.
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), BOB);
    mocks.failClaimed = (who) => who.toLowerCase() === OTHER.toLowerCase();
    renderPage();
    const error = await findRegElement("today-error");
    expect(error.textContent).toMatch(
      /^Couldn't read whether 0x.* names this wallet back on Arbitrum One: RPC rate limited/
    );
    expect(todayText()).toMatch(/^TodayThis wallet names 0x.* on Ethereum\.$/);
    expect((await source(OTHER)).textContent).not.toMatch(/Current/);
    mocks.failClaimed = null;
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(todayText()).toMatch(/names another wallet on Arbitrum One/)
    );
    expect(queryRegElement("today-error")).toBeNull();
  });

  it("picking its own voting power is the reset: it drops the saved pair", async () => {
    savePair(SAFE, ALICE);
    chain.votes.set(ALICE.toLowerCase(), BigInt(10) ** BigInt(24));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    fireEvent.click(await source(ALICE));
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("shows existing delegation only once and offers no token write", async () => {
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: ALICE.toLowerCase() },
    ]);
    // It holds 80M and delegates all of it to the Safe; nobody delegates to it.
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.votes.set(SAFE.toLowerCase(), BigInt(85) * MILLION_ARB);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * MILLION_ARB);
    chain.delegatesTo.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    expect(await findRegText("existing-delegation")).toMatch(
      /80M ARB you already delegate to 0x5afe/i
    );
    await waitFor(() =>
      expect(afterTiles()).toEqual([
        "Arbitrum One · You vote with0 ARB",
        "Ethereum · You vote with85M ARB",
      ])
    );
    expect(barParts().map(([part]) => part)).toEqual(["yours", "theirs"]);
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-testid^="l1-reg-step-"]'
        ),
      ].map((row) => row.dataset.testid)
    ).toEqual(["l1-reg-step-arbitrum", "l1-reg-step-ethereum"]);
    expect(regText("tx-details")).not.toMatch(/delegate\(/);
  });

  it("says so when a connected Safe's claim can't be read, instead of saying it names nobody", async () => {
    connect(SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = (who) => who.toLowerCase() === SAFE.toLowerCase();
    renderPage({ arbitrum: SAFE });
    expect(await findRegText("arbitrum-claim-error")).toMatch(
      /^Couldn't read what Connected wallet names on Arbitrum One: RPC rate limited/i
    );
    expect(queryRegElement("today")).toBeNull();
    expect(voters().some((v) => /Current/.test(v.text ?? ""))).toBe(false);

    mocks.failClaimed = null;
    fireEvent.click(
      within(regElement("arbitrum-claim-error")).getByText("Try again")
    );
    await waitFor(() =>
      expect(todayText()).toMatch(
        /names 0x0000.*00e1 as its Ethereum wallet\./i
      )
    );
    expect(queryRegElement("arbitrum-claim-error")).toBeNull();
  });

  for (const link of [
    {},
    { arbitrum: SAFE },
    { arbitrum: SAFE, ethereum: SAFE },
  ] as Record<string, string>[])
    it(`connected as a Safe with no code on Ethereum, opens ?${new URLSearchParams(link)} with the Ethereum side to choose`, async () => {
      connect(SAFE);
      chain.ethereumCode.set(SAFE.toLowerCase(), "0x");
      renderPage(link);
      // A Safe has no key on Ethereum, and with no code there it can't pair with its own address.
      await waitFor(() =>
        expect(voters().map((v) => v.ethereum)).toEqual([""])
      );
      expect(voters()[0]).toMatchObject({ checked: true });
      expect(voters()[0]!.text).toMatch(/^None yetCurrent/);
      expect(queryRegElement("copy-link")).toBeNull();
      expect(shown("l1-reg-delegate")).toBe(SAFE);
      expect(queryRegElement("delegate-change")).toBeNull();
      expect(regElement("l1-voter-change")).toBeTruthy();
      expect(todayText()).toMatch(
        /names no Ethereum wallet, so its voting power isn't used on Ethereum\./
      );
      expect(queryRegElement("status")).toBeNull();
      expect(regText("nothing")).toBe(
        "Nothing to do yet. Pick a voting wallet above to use this voting power on Ethereum."
      );
    });

  it("connected as a Safe on both chains, keeps a link's pair with its own address and gives it both steps", async () => {
    connect(SAFE);
    renderPage({ arbitrum: SAFE, ethereum: SAFE });
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(voters()).toContainEqual(
      expect.objectContaining({ ethereum: SAFE, checked: true })
    );
    expect(stepState("arbitrum")).toBe("now");
    expect(stepState("ethereum")).toBe("later");
    expect(queryRegElement("nothing")).toBeNull();
  });

  it("connected as a Safe that names an Ethereum address, shows that pair", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(queryRegElement("l1-voter-input")).toBeNull();
    // Each address links to the explorer of the chain it's on.
    expect(
      [...regElement("step-ethereum").querySelectorAll("a")].map((link) =>
        link.getAttribute("href")
      )
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${SAFE}`,
      // "Optional: the vote panel does this step for you when 0x…e1 first votes"
      `https://etherscan.io/address/${VOTER}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    expect(
      [...regElement("step-arbitrum").querySelectorAll("a")].map((link) =>
        link.getAttribute("href")
      )
    ).toEqual([
      `https://arbiscan.io/address/${SAFE}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    // Step 2 says which address does it, not "your Ethereum address".
    const step2 = regText("step-ethereum");
    expect(step2).toMatch(
      new RegExp(
        `On Ethereum, ${VOTER} names Connected wallet as its Arbitrum One address`,
        "i"
      )
    );
    // The pill still links to the connected wallet's explorer page.
    const pill = regElement("step-ethereum").querySelector(
      "[data-connected-wallet]"
    );
    expect(pill?.textContent).toBe("Connected wallet");
    expect(pill?.getAttribute("href")).toBe(
      `https://arbiscan.io/address/${SAFE}`
    );
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(regText("delegate")).toBe("Connected wallet");
    expect(step2).toMatch(
      new RegExp(`Only ${VOTER} can send this, on Ethereum\\.`, "i")
    );
    // This wallet is the Safe: its side is fixed, and the Ethereum side can change.
    expect(queryRegElement("delegate-change")).toBeNull();
    expect(regElement("l1-voter-change")).toBeTruthy();
  });

  it("step 1 says which Arbitrum One address names which Ethereum address", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(await findRegText("step-arbitrum")).toMatch(
      new RegExp(
        `On Arbitrum One, ${ALICE} names Connected wallet as its Ethereum address`,
        "i"
      )
    );
    expect(regText("switch-arbitrum")).toMatch(
      /^Only .* can send this, on Arbitrum One\. If it's your wallet, switch to it\./
    );
  });

  it("a same-address wallet changes nothing until it lets another wallet vote with its voting power", async () => {
    connect(VOTER);
    renderPage();
    expect(await status()).toBe("same");
    expect(queryRegElement("steps")).toBeNull();

    fireEvent.click(regElement("l1-voter-change"));
    // This wallet stays the Arbitrum One side; only the Ethereum side is asked for.
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    const input = regElement("l1-voter-input");
    const next = regElement("l1-voter-continue") as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "0x1234" } });
    expect(next.disabled).toBe(true);
    expect(screen.getByText("Enter a full address.")).toBeTruthy();
    // Typing reads nothing: the pair waits for Continue.
    fireEvent.change(input, { target: { value: OTHER } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queryRegElement("steps")).toBeNull();
    expect(queryRegElement("status")).toBeNull();
    fireEvent.click(next);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(stepState("arbitrum")).toBe("now");
    expect(stepState("ethereum")).toBe("later");
    // The chosen side can change again (Cancel keeps it); this wallet's side can't.
    fireEvent.click(regElement("l1-voter-change"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(queryRegElement("delegate-change")).toBeNull();
    // "This wallet itself" goes back to voting with its own.
    const itself = screen
      .getAllByTestId("l1-reg-voter")
      .find((row) => row.getAttribute("data-ethereum") === VOTER)!;
    expect(itself.textContent).toMatch(/^This wallet itself/);
    fireEvent.click(itself);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("says when a done step 1 isn't confirmed on Ethereum yet, and how long that takes", async () => {
    connect(VOTER);
    chain.l2.set(VOTER.toLowerCase(), OTHER);
    mocks.registration.mockResolvedValue({
      l2Claim: { l1Address: OTHER.toLowerCase(), timestamp: 1_700_000_000 },
      l2ClaimProvable: false,
      l1Claimers: [],
    });
    renderPage();
    expect(await findRegText("provable")).toMatch(
      /^Not yet\. Ethereum can read this step about 7 days after it's made.*\(up to 14 days if confirmation is delayed\)\.$/
    );
  });

  it("doesn't confirm step 1 from the indexer's record of an older claim", async () => {
    connect(VOTER);
    chain.l2.set(VOTER.toLowerCase(), OTHER);
    // The indexer hasn't seen the new claim yet: its record is of the one before.
    mocks.registration.mockResolvedValue({
      l2Claim: { l1Address: SAFE.toLowerCase(), timestamp: 1_700_000_000 },
      l2ClaimProvable: true,
      l1Claimers: [],
    });
    renderPage();
    const provable = await findRegElement("provable");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.registration).toHaveBeenCalled();
    expect(provable.textContent).toBe("Unknown");
  });

  it("doesn't link a done step to the indexer's record of another claim", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    // The indexer still has the Safe's claim before this one, and another wallet's claim on
    // Ethereum; neither is the transaction behind the rows on screen.
    mocks.registration.mockResolvedValue({
      l2Claim: {
        l1Address: OTHER.toLowerCase(),
        timestamp: 1_700_000_000,
        txHash: `0x${"a2".repeat(32)}`,
      },
      l2ClaimProvable: true,
      l1Claimers: [
        { l1Address: OTHER.toLowerCase(), txHash: `0x${"a1".repeat(32)}` },
      ],
    });
    renderPage();
    expect(await status()).toBe("paired");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.registration).toHaveBeenCalled();
    expect(screen.queryByText(/View transaction/)).toBeNull();
    // With nothing to link, step 1's line under the title is hidden, not an empty gap.
    expect(regElement("l2-claim").hidden).toBe(true);
    expect(regElement("l2-claim").getAttribute("data-names")).toBe(VOTER);
  });

  it("lets a wallet named by several Arbitrum One addresses pick one", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    chain.l2.set(OTHER.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
      { l2Delegate: OTHER.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    await source(OTHER);
    expect(
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"))
    ).toEqual([VOTER, SAFE, OTHER]);
    fireEvent.click(await source(OTHER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(OTHER));
  });

  it("still reads a visible suggestion's power if the batch fails", async () => {
    mocks.failMulticall = true;
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE, l1Address: ALICE },
    ]);
    renderPage();
    const row = await source(SAFE);
    await waitFor(() => expect(row.textContent).toMatch(/5M ARB$/));
  });

  it("lists three addresses that named this wallet at a time, most voting power first", async () => {
    const namers = Array.from({ length: 30 }, (_, i) => addr(0x10000 + i));
    mocks.registrations.mockResolvedValue(
      namers.map((n) => ({ l2Delegate: n, l1Address: ALICE }))
    );
    chain.votes.set(namers[29]!.toLowerCase(), BigInt(9) * MILLION_ARB);
    chain.votes.set(namers[5]!.toLowerCase(), BigInt(7) * MILLION_ARB);
    // One of them can't be read: it goes last, and only its row goes without an amount.
    mocks.failVotes = (who) => who.toLowerCase() === namers[0]!.toLowerCase();
    renderPage();
    expect(await status()).toBe("same");
    const rows = () =>
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"));
    await waitFor(() =>
      expect(rows()).toEqual([ALICE, namers[29], namers[5], namers[1]])
    );
    await waitFor(async () =>
      expect((await source(namers[29]!)).textContent).toMatch(/9M ARB$/)
    );
    expect(regText("named-by-note")).toBe(
      '"Names this wallet on Arbitrum One" proves nothing: any Arbitrum One address can name any Ethereum address. Pick one only if you know who runs it.'
    );
    const more = regElement("named-by-more");
    expect(more.textContent).toBe("Show more (27 not shown)");
    fireEvent.click(more);
    await waitFor(() => expect(rows()).toHaveLength(7));
    while (queryRegElement("named-by-more"))
      fireEvent.click(regElement("named-by-more"));
    await waitFor(() => expect(rows()).toHaveLength(31));
    expect(rows()[30]).toBe(namers[0]);
    await waitFor(async () =>
      expect((await source(namers[1]!)).textContent).toMatch(/5M ARB$/)
    );
    expect((await source(namers[0]!)).textContent).not.toMatch(/ARB/);
  });

  it("keeps a signer's wallet as itself when its Safe is on the Arbitrum One side", async () => {
    connect(ALICE);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(await findRegElement("safe-handoff")).toBeTruthy();
    expect(shown("l1-reg-l1-voter")).toBe(ALICE);
    expect(regElement("delegate-change")).toBeTruthy();
    expect(screen.queryByText(/signers?$/)).toBeNull();
  });
});

describe("Safe steps", () => {
  it("tells a signer only the Safe sends its step 1, from Safe{Wallet}, and sends nothing itself", async () => {
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    const handoff = await findRegElement("safe-handoff");
    expect(handoff.textContent).toMatch(
      /^Only .* can send this, from Safe\{Wallet\} ?\. If it's your Safe, open WalletConnect in Safe\{Wallet\} and connect it to this page\./
    );
    expect(
      within(handoff).getByTestId("l1-reg-safe-open").getAttribute("href")
    ).toBe(`https://app.safe.global/home?safe=arb1:${SAFE}`);
    expect(queryRegElement("l2-submit")).toBeNull();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("sends a connected Safe's step 1 to its queue and waits for the chain, not a receipt", async () => {
    connect(SAFE);
    // Safe{Wallet} queues it for the signers: nothing runs on chain yet.
    mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
    renderPage({ arbitrum: SAFE, ethereum: VOTER });
    const submit = await step1Control("l1-reg-l2-submit");
    await clickAction(submit);
    expectClaim(L2_MAPPING, VOTER, 42161);
    expect((await screen.findByTestId("tx-queued")).textContent).toContain(
      "In the Safe's queue."
    );
    expect(submit.textContent).toBe("Send to the queue again");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/View transaction/)).toBeNull();
  });

  it("queues step 2 for a contract wallet on Ethereum", async () => {
    connect(SAFE);
    // Step 1 is done: OTHER names the Safe on Arbitrum One.
    chain.l2.set(OTHER.toLowerCase(), SAFE);
    mocks.writeContractAsync.mockResolvedValueOnce(SAFE_TX_HASH);
    renderPage({ arbitrum: OTHER, ethereum: SAFE });
    const submit = await findRegElement("l1-submit");
    await clickAction(submit);
    expectClaim(L1_MAPPING, OTHER, 1);
    const queued = await screen.findByTestId("tx-queued");
    expect(
      within(queued)
        .getByText(/Open the queue/)
        .getAttribute("href")
    ).toBe(`https://app.safe.global/transactions/queue?safe=eth:${SAFE}`);
    expect(chain.l1.get(SAFE.toLowerCase())).toBeUndefined();
  });
});
