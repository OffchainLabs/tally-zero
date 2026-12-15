// @vitest-environment jsdom
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type Address, getAddress, type Hex, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";
import { shortenAddress } from "@/lib/format-utils";
import {
  mergedSignatures,
  prevalidatedSignatures,
  type SafeTxState,
} from "@/lib/l1-voting/safe";
import { DeploymentCheckError } from "@/lib/l1-voting/trust";

import { L1Registration } from "./L1Registration";

/**
 * The page runs against mocked wagmi hooks over a small fake of both chains: who each address
 * names in the two DelegateMappings, account code, and Safe owners. A mined claim updates the fake,
 * so the next read shows it.
 */

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
// The Safe's owners have real keys: the page counts a Safe service confirmation only if its
// signature recovers to the owner listed for it.
const aliceKey = privateKeyToAccount(`0x${"a1".repeat(32)}`);
const bobKey = privateKeyToAccount(`0x${"b0".repeat(32)}`);
const ALICE = aliceKey.address;
const BOB = bobKey.address;
const VOTER = addr(0xe1);
const OTHER = addr(0xe2);
const L1_MAPPING = addr(0xd0e11);
const L2_MAPPING = addr(0xd0e12);
const MIRROR = addr(0x3);
const TOKEN = addr(0x70);
const SAFE_TX_HASH = `0x${"5a".repeat(32)}` as Hex;
let ALICE_SIG: Hex;
let BOB_SIG: Hex;
// Safe's hosted service on Arbitrum One: off the local chains the env can't name another.
const SERVICE = "https://safe-transaction-arbitrum.safe.global";
/** The hash the wallet sends, and the hash mined after a speed-up. */
const SENT_HASH = `0x${"cd".repeat(32)}` as Hex;
const REPRICED_HASH = `0x${"ef".repeat(32)}` as Hex;

const safeState: SafeTxState = {
  safe: SAFE,
  call: { to: L2_MAPPING, data: "0x1234" },
  nonce: BigInt(3),
  safeTxHash: SAFE_TX_HASH,
  threshold: 2,
  owners: [ALICE, BOB],
  approvedBy: [],
};

const chain = {
  /** Arbitrum One DelegateMapping: Arbitrum address -> Ethereum address. */
  l2: new Map<string, Address>(),
  /** Ethereum DelegateMapping: Ethereum address -> Arbitrum address. */
  l1: new Map<string, Address>(),
  code: new Map<string, Hex>(),
  owners: new Map<string, Address[]>(),
  /** Safe thresholds; every owner for a Safe not set. */
  thresholds: new Map<string, number>(),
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
  account: { address: undefined as string | undefined, isConnected: true },
  params: new URLSearchParams(),
  replace: vi.fn(),
  env: {} as Record<string, string | undefined>,
  fetch: vi.fn(),
  readSafeTx: vi.fn(),
  writeContractAsync: vi.fn(),
  signTypedDataAsync: vi.fn(),
  registrations: vi.fn(),
  registration: vi.fn(),
  /** The Safe the SIWE session acts as, if any. */
  actingAs: null as string | null,
  sessionSafes: [] as string[],
  /**
   * DelegateMapping.claimed reads so far; failClaimed(n, who) makes the nth one (from 0), or one
   * for `who`, reject.
   */
  claimedReads: 0,
  failClaimed: null as ((n: number, who: string) => boolean) | null,
  /** While it returns a promise for `who`, DelegateMapping.claimed reads for `who` wait for it. */
  claimedGate: null as ((who: string) => Promise<void> | null) | null,
  /** While it returns true for `who`, ARB getVotes for `who` rejects. */
  failVotes: null as ((who: string) => boolean) | null,
  /** While true, multicall rejects as a whole. */
  failMulticall: false,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  /** While set, Safe.getOwners waits for it. */
  ownersGate: null as Promise<void> | null,
  /** While true, Safe.getOwners rejects. */
  failOwners: false,
  /** Safe.getOwners reads started so far. */
  ownersReads: 0,
  /** While true, Safe.getThreshold rejects. */
  failThreshold: false,
  /** The wallet's network, if not the one each step needs. */
  walletChainId: null as number | null,
  /** While set, every receipt wait reports the sent transaction replaced for this reason. */
  replaced: null as "cancelled" | "replaced" | "repriced" | null,
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@/hooks/use-siwe", () => ({
  useSiwe: () => ({
    actingAs: mocks.actingAs,
    session: { safes: mocks.sessionSafes },
  }),
}));
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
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
    isSwitching: false,
  }),
}));
// Claim targets come from the pinned deployment, not the indexer.
vi.mock("@/hooks/use-l1-voting-trust", () => ({
  useL1VotingDeployment: () =>
    mocks.deploymentError
      ? { data: undefined, isPending: false, error: mocks.deploymentError }
      : mocks.deploymentUnavailable
        ? { data: null, isPending: false }
        : {
            data: {
              l1DelegateMapping: getAddress(
                "0x00000000000000000000000000000000000d0e11"
              ),
              l2DelegateMapping: getAddress(
                "0x00000000000000000000000000000000000d0e12"
              ),
              stateMirror: getAddress(
                "0x0000000000000000000000000000000000000003"
              ),
              l2Token: getAddress("0x0000000000000000000000000000000000000070"),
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
vi.mock("@/lib/l1-voting/safe", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/safe")>()),
  readSafeTx: mocks.readSafeTx,
}));
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => {
    const client = {
      getCode: async ({ address }: { address: string }) =>
        chain.code.get(address.toLowerCase()) ?? "0x",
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
          const gate = mocks.claimedGate?.(args![0]!);
          if (gate) await gate;
          if (mocks.failClaimed?.(mocks.claimedReads++, args![0]!))
            throw new Error("RPC rate limited");
          const map =
            address.toLowerCase() === L1_MAPPING.toLowerCase()
              ? chain.l1
              : chain.l2;
          return map.get(args![0]!.toLowerCase()) ?? zeroAddress;
        }
        if (functionName === "getOwners") {
          mocks.ownersReads++;
          if (mocks.ownersGate) await mocks.ownersGate;
          if (mocks.failOwners) throw new Error("RPC rate limited");
          return chain.owners.get(address.toLowerCase()) ?? [];
        }
        if (functionName === "getThreshold") {
          if (mocks.failThreshold) throw new Error("RPC rate limited");
          return BigInt(
            chain.thresholds.get(address.toLowerCase()) ??
              chain.owners.get(address.toLowerCase())?.length ??
              0
          );
        }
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
        // A sped-up transaction is mined under the repriced copy's hash.
        const receipt = {
          status: "success",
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
      if (mocks.failMulticall) throw new Error("no multicall3 here");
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
  useSignTypedData: () => ({ signTypedDataAsync: mocks.signTypedDataAsync }),
}));

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
  });
}

function connect(address: Address) {
  mocks.account.address = address;
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <L1Registration />
    </QueryClientProvider>
  );
}

/**
 * A step 1 control (the send button or the Safe panel's first button), once step 1's check that
 * the Ethereum address is the user's is ticked, where step 1 asks for it.
 */
async function step1Control(testId: string) {
  await waitFor(() =>
    expect(
      screen.queryByTestId("l1-reg-handover-confirm") ??
        screen.queryByTestId(testId)
    ).toBeTruthy()
  );
  const check = screen.queryByTestId(
    "l1-reg-handover-confirm"
  ) as HTMLInputElement | null;
  if (check && !check.checked) fireEvent.click(check);
  return screen.findByTestId(testId);
}

async function status() {
  return (await screen.findByTestId("l1-reg-status")).getAttribute(
    "data-status"
  );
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

/** Asks the Safe Transaction Service for this wallet's Safes, as a user does with a click. */
async function findSafes() {
  fireEvent.click(await screen.findByTestId("l1-reg-find-safes"));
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

const todayText = () => screen.getByTestId("l1-reg-today").textContent;
const afterTiles = () =>
  [
    screen.getByTestId("l1-reg-after-arbitrum").textContent,
    screen.getByTestId("l1-reg-after-ethereum").textContent,
  ] as const;
const barParts = () =>
  [
    ...screen
      .getByTestId("l1-reg-power-bar")
      .querySelectorAll<HTMLElement>("[data-part]"),
  ].map((p) => [p.dataset.part, p.title]);
/** The power bar's legend: each entry's part and label. */
const legend = () =>
  [
    ...screen
      .getByTestId("l1-reg-power-bar")
      .parentElement!.querySelectorAll<HTMLElement>("li"),
  ].map((li) => [li.dataset.part, li.textContent]);

beforeAll(async () => {
  ALICE_SIG = await aliceKey.sign({ hash: SAFE_TX_HASH });
  BOB_SIG = await bobKey.sign({ hash: SAFE_TX_HASH });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deploymentUnavailable = false;
  mocks.deploymentError = null;
  mocks.params = new URLSearchParams();
  mocks.actingAs = null;
  mocks.sessionSafes = [];
  mocks.claimedReads = 0;
  mocks.failClaimed = null;
  mocks.claimedGate = null;
  mocks.failVotes = null;
  mocks.failMulticall = false;
  mocks.ownersGate = null;
  mocks.failOwners = false;
  mocks.ownersReads = 0;
  mocks.failThreshold = false;
  mocks.walletChainId = null;
  mocks.replaced = null;
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  chain.l1.clear();
  chain.l2.clear();
  chain.code.clear();
  chain.owners.clear();
  chain.thresholds.clear();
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
  mocks.readSafeTx.mockResolvedValue(safeState);
  mocks.signTypedDataAsync.mockResolvedValue(ALICE_SIG);
  // A mined claim or delegation shows up in the fake chain.
  mocks.writeContractAsync.mockImplementation(
    async (args: { address: string; functionName: string; args: string[] }) => {
      if (args.functionName === "delegate")
        chain.delegatesTo.set(
          mocks.account.address!.toLowerCase(),
          getAddress(args.args[0]!)
        );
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

  it("tells an EOA voting from its own address there's nothing to do", async () => {
    renderPage();
    expect(await status()).toBe("same");
    expect(screen.getByTestId("l1-reg-nothing").textContent).toBe(
      "Nothing to do. On Ethereum this wallet votes with its own voting power."
    );
    expect(screen.queryByTestId("l1-reg-step-arbitrum")).toBeNull();
    expect(screen.queryByTestId("l1-reg-step-ethereum")).toBeNull();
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
    expect(screen.queryByTestId("l1-reg-power-bar")).toBeNull();
    expect(screen.getByTestId("l1-reg-how").textContent).toMatch(
      /It doesn't matter which network your wallet is on now\. Each step switches it when needed\./
    );
  });

  it("preselects the Safe a signed-in owner is acting as, on what the Safe names", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(
      screen
        .getByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
        .getAttribute("aria-checked")
    ).toBe("true");
  });

  it("acting as a Safe that names nobody, leaves its Ethereum side to choose", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    renderPage();
    await waitFor(() =>
      expect(voters().map((v) => v.ethereum)).toEqual(["", ALICE])
    );
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    // "None yet" is today's, and stays picked until the owner picks a voting wallet.
    expect(voters()[0]).toMatchObject({ checked: true });
    expect(voters()[0]!.text).toMatch(/^None yetCurrent/);
    expect(todayText()).toMatch(
      /names no Ethereum wallet, so its voting power isn't used on Ethereum\./
    );
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
    expect(screen.queryByTestId("l1-reg-steps")).toBeNull();
  });

  it("says so when the wallet's own claims can't be read, instead of showing a fresh pair", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = () => true;
    renderPage();
    expect(
      (await screen.findByTestId("l1-reg-claims-error")).textContent
    ).toMatch(/rate limited/);
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("paired");
    // Paired, the fields are read-only explorer links, each on its own chain.
    expect(
      screen
        .getByTestId("l1-reg-delegate")
        .querySelector("a")
        ?.getAttribute("href")
    ).toBe(`https://arbiscan.io/address/${SAFE}`);
    expect(
      screen
        .getByTestId("l1-reg-l1-voter")
        .querySelector("a")
        ?.getAttribute("href")
    ).toBe(`https://etherscan.io/address/${VOTER}`);
  });

  it("says so when the pairing can't be read", async () => {
    // The wallet's own two claims read fine; the pairing's reads fail.
    mocks.failClaimed = (n) => n >= 2;
    renderPage();
    expect(
      (await screen.findByTestId("l1-reg-pairing-error")).textContent
    ).toMatch(/rate limited/);
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();

    mocks.failClaimed = null;
    fireEvent.click(screen.getByText("Try again"));
    expect(await status()).toBe("same");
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
    expect(safe.textContent).toMatch(/Named this wallet.*5M ARB$/);
    expect(screen.queryByTestId("l1-reg-l1-submit")).toBeNull();

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    // The Safe's side is done; only this wallet's side is left.
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
    ).toBe("done");
    expect(
      screen.getByTestId("l1-reg-step-ethereum").getAttribute("data-state")
    ).toBe("now");
    const submit = await screen.findByTestId("l1-reg-l1-submit");
    expect(submit.textContent).toMatch(
      /Name 0x5afe.*beef as your Arbitrum One address/i
    );
    await act(async () => {
      fireEvent.click(submit);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L1_MAPPING,
        functionName: "claim",
        args: [SAFE],
        chainId: 1,
      })
    );
    await waitFor(async () => expect(await status()).toBe("paired"));
    // The done row says Done once, and links the transaction just sent.
    const step2 = screen.getByTestId("l1-reg-step-ethereum");
    expect(step2.getAttribute("data-state")).toBe("done");
    expect(step2.textContent!.match(/Done/g)).toHaveLength(1);
    expect(
      within(step2)
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href")
    ).toBe(`https://etherscan.io/tx/${SENT_HASH}`);
    expect(screen.getByTestId("l1-reg-nothing").textContent).toBe(
      "Nothing to do. This pairing is set up."
    );
  });

  it("opens a row's explorer link without picking that row", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    expect(await status()).toBe("same");
    const safe = await source(SAFE);
    const link = safe.parentElement!.querySelector<HTMLAnchorElement>(
      `a[href="https://arbiscan.io/address/${SAFE}"]`
    )!;
    expect(link).toBeTruthy();
    // The link sits beside the radio, not in it, so it stays its own tab stop.
    expect(safe.contains(link)).toBe(false);
    expect(safe.querySelector("a")).toBeNull();
    expect(link.getAttribute("target")).toBe("_blank");
    fireEvent.keyDown(link, { key: "Enter" });
    fireEvent.click(link);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(safe.getAttribute("aria-checked")).toBe("false");
    expect(await status()).toBe("same");
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("walks an EOA through naming a separate Ethereum address, then says which wallet does step 2", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    const submit = await step1Control("l1-reg-l2-submit");
    expect(screen.getByTestId("l1-reg-step2-waits")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-switch-ethereum")).toBeNull();
    await act(async () => {
      fireEvent.click(submit);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L2_MAPPING,
        functionName: "claim",
        args: [VOTER],
        chainId: 42161,
      })
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
      ).toBe("done")
    );
    expect(
      screen.getByTestId("l1-reg-l2-claim").getAttribute("data-names")
    ).toBe(VOTER);
    // Step 1 done: step 2 now says which wallet does it.
    expect(screen.getByTestId("l1-reg-switch-ethereum").textContent).toMatch(
      new RegExp(`Next: connect ${VOTER} on Ethereum\\.`, "i")
    );
    // The pair is kept for the switch to the Ethereum wallet.
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: ALICE, ethereum: VOTER });
  });

  it("doesn't show step 1's finished transaction under the button for a different Ethereum address", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    await act(async () => {
      fireEvent.click(await step1Control("l1-reg-l2-submit"));
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
      ).toBe("done")
    );
    await type("l1-reg-l1-voter", OTHER);
    await waitFor(() =>
      expect(
        screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
      ).not.toBe("done")
    );
    const step = screen.getByTestId("l1-reg-step-arbitrum");
    expect(step.textContent).toMatch(/replaces it with/);
    expect(screen.getByTestId("l1-reg-l2-submit").textContent).toMatch(
      /Name 0x\S+ as your Ethereum address/
    );
    expect(step.textContent).not.toMatch(/View transaction/);
  });

  describe("after the wallet sped a transaction up, links the mined one", () => {
    // The chain read hasn't caught up yet, so each step still shows its button and link.
    beforeEach(() => {
      mocks.replaced = "repriced";
      mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    });
    const linkIn = async (testId: string) =>
      waitFor(() => {
        const link = within(screen.getByTestId(testId)).getByText(
          /View transaction/
        );
        return link.closest("a")!.getAttribute("href");
      });

    it("step 1", async () => {
      renderPage();
      await status();
      await type("l1-reg-l1-voter", VOTER);
      await act(async () => {
        fireEvent.click(await step1Control("l1-reg-l2-submit"));
      });
      const href = await linkIn("l1-reg-step-arbitrum");
      expect(href).toContain(REPRICED_HASH);
      expect(href).not.toContain(SENT_HASH);
    });

    it("step 2", async () => {
      connect(VOTER);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      mocks.registrations.mockResolvedValue([
        { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
      ]);
      renderPage();
      fireEvent.click(await source(SAFE));
      await act(async () => {
        fireEvent.click(await screen.findByTestId("l1-reg-l1-submit"));
      });
      const href = await linkIn("l1-reg-step-ethereum");
      expect(href).toContain(REPRICED_HASH);
      expect(href).not.toContain(SENT_HASH);
    });

    it("the delegate step", async () => {
      const M = BigInt(10) ** BigInt(24);
      mocks.sessionSafes = [SAFE.toLowerCase()];
      chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
      chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
      chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
      chain.l2.set(SAFE.toLowerCase(), ALICE);
      renderPage();
      await status();
      fireEvent.click(await source(SAFE));
      fireEvent.click(
        within(await screen.findByTestId("l1-reg-combine")).getByRole(
          "checkbox"
        )
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId("l1-reg-delegate-to-arbitrum"));
      });
      const href = await linkIn("l1-reg-step-delegate");
      expect(href).toContain(REPRICED_HASH);
      expect(href).not.toContain(SENT_HASH);
    });
  });

  it("doesn't count step 1 as done when the wallet cancelled the transaction", async () => {
    // The cancel mines a transfer in its place, so the claim never lands.
    mocks.replaced = "cancelled";
    mocks.writeContractAsync.mockResolvedValue(`0x${"cd".repeat(32)}`);
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    await act(async () => {
      fireEvent.click(await step1Control("l1-reg-l2-submit"));
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The transaction was cancelled in your wallet.",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    const submit = screen.getByTestId("l1-reg-l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect(screen.getByTestId("l1-reg-step-arbitrum").textContent).not.toMatch(
      /View transaction/
    );
  });

  it("shows a broken pairing and what each side names", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l2.set(ALICE.toLowerCase(), OTHER);
    renderPage();
    expect(await status()).toBe("broken");
    await waitFor(() =>
      expect(todayText()).toMatch(
        /This wallet names 0x\S+ on Ethereum, but 0x\S+ doesn't name it back on Arbitrum One, so its votes on Ethereum don't count on new proposals\./
      )
    );
    const current = await source(ALICE);
    expect(current.textContent).toMatch(
      /CurrentDoesn't count today: it doesn't name this wallet back on Arbitrum One\./
    );
    expect(
      screen.getByTestId("l1-reg-l2-claim").getAttribute("data-names")
    ).toBe(OTHER);
    expect(screen.getByTestId("l1-reg-switch-arbitrum")).toBeTruthy();
  });

  it("calls an EOA that signs for this address per proposal that, not broken, and points at step 1", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    expect(screen.getByTestId("l1-reg-status").textContent).toBe(
      "Signs per proposal"
    );
    // Its votes count only on proposals the EOA signs for, and Today says so.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet votes on Ethereum with 0x\S+'s voting power: 5M ARB, but only on proposals 0x\S+ signs for\. Send 0x\S+ each proposal's signing link from the vote panel\. Once 0x\S+ names this wallet on Arbitrum One, no signature is needed\.$/
      )
    );
    expect(todayText()).not.toMatch(/don't count/);
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
    ).toBe("now");
    // Step 1's wait note agrees: until then the EOA signs per proposal.
    expect(screen.getByTestId("l1-reg-step1-wait").textContent).toMatch(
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
    expect(screen.getByTestId("l1-reg-nothing").textContent).toBe(
      "Nothing to do. This pairing is set up."
    );

    // Its own voting power: the Ethereum side names this wallet itself instead, and says what that
    // replaces.
    fireEvent.click(await source(VOTER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(VOTER));
    expect(screen.queryByTestId("l1-reg-step-arbitrum")).toBeNull();
    expect((await screen.findByTestId("l1-reg-replaces")).textContent).toMatch(
      /This replaces your current pairing with 0x5afe.*\(5M ARB now\)\. On new proposals voted on Ethereum, its votes use its own voting power \(5M ARB now\) instead\. Proposals already open keep the old one\./i
    );
    const undo = screen.getByTestId("l1-reg-l1-submit");
    expect(undo.textContent).toMatch(
      /^Name this wallet as its own Arbitrum One address/
    );
    await act(async () => {
      fireEvent.click(undo);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L1_MAPPING,
        functionName: "claim",
        args: [VOTER],
        chainId: 1,
      })
    );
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
    const step = await screen.findByTestId("l1-reg-step-arbitrum");
    expect(step.textContent).toMatch(
      /^1On Arbitrum One, this wallet names itself/
    );
    // Until step 1 counts, the wallet signs as itself and VOTER can still use its voting power.
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet votes on Ethereum with its own voting power: 5M ARB, signing for each proposal\. On Arbitrum One it still names 0x\S+, which can vote with this voting power too\. On each proposal, whichever of the two votes first uses it\.$/
      )
    );
    const wait = screen.getByTestId("l1-reg-step1-wait").textContent;
    expect(wait).toMatch(
      /Until then, this wallet can still vote on Ethereum with its own voting power by signing for each proposal, and 0x\S+ can vote with it too\. On each proposal, whichever of the two votes first uses it\.$/
    );
    expect(wait).not.toMatch(/Connected wallet|can't use/);
    const submit = screen.getByTestId("l1-reg-l2-submit") as HTMLButtonElement;
    expect(submit.textContent).toMatch(
      /^Name this wallet as its own Ethereum address/
    );
    // It replaces what the wallet names today, so it waits for the confirm.
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("l1-reg-arbitrum-replace-confirm"));
    await act(async () => {
      fireEvent.click(submit);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L2_MAPPING,
        functionName: "claim",
        args: [ALICE],
        chainId: 42161,
      })
    );
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("shows both sides with Change when the linked pair has neither side this wallet", async () => {
    connect(OTHER);
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(screen.getByTestId("l1-reg-delegate-change")).toBeTruthy();
    expect(screen.getByTestId("l1-reg-l1-voter-change")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-source")).toBeNull();
    expect(screen.queryByTestId("l1-reg-voter")).toBeNull();
    expect(
      (await screen.findByTestId("l1-reg-switch-arbitrum")).textContent
    ).toMatch(/is a Safe, so connect one of its owners/);
  });

  it("says the wallet's own voting power goes unused when it votes with its Safe's", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(ALICE));
    expect((await screen.findByTestId("l1-reg-after")).textContent).toMatch(
      /This wallet's own 5M ARB of voting power is then not used on Ethereum\. To keep it, pick another Ethereum wallet for 0x5afe.*\.$/i
    );
  });

  it("doesn't say a wallet votes from itself while it names another address on Ethereum", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("paired");
    fireEvent.click(await source(VOTER));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(VOTER));
    // Another wallet to vote with this wallet's voting power: the holder layout.
    fireEvent.click(screen.getByTestId("l1-reg-l1-voter-change"));
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet names no other Ethereum wallet, but on Ethereum it names 0x5afe.*, so its votes there don't use its own voting power\.$/i
      )
    );
    const itself = voters().find((v) => v.ethereum === VOTER)!;
    expect(itself.text).toMatch(/^This wallet itself/);
    expect(itself.text).not.toMatch(/Current/);
  });

  it("drops the draft once a change finished by step 1 is paired", async () => {
    // ALICE is paired with VOTER; OTHER already names ALICE on Ethereum.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("paired");
    // ALICE holds the voting power: VOTER is today's voting wallet.
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    await waitFor(() =>
      expect(voters().find((v) => v.ethereum === VOTER)).toMatchObject({
        checked: true,
      })
    );
    await type("l1-reg-l1-voter", OTHER);
    // OTHER's claim alone doesn't make the pair broken: this wallet isn't OTHER.
    expect(await status()).toBe("half");
    expect(
      sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)
    ).not.toBeNull();
    fireEvent.click(
      await screen.findByTestId("l1-reg-arbitrum-replace-confirm")
    );
    fireEvent.click(await step1Control("l1-reg-l2-submit"));
    await waitFor(async () => expect(await status()).toBe("paired"));
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(screen.getByTestId("l1-reg-nothing")).toBeTruthy();
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("calls a pair half done, not signing per proposal, when its Ethereum side isn't this wallet", async () => {
    // OTHER names ALICE on Ethereum; ALICE names no one. A link pairs them.
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
    renderPage();
    expect(await status()).toBe("half");
    expect(screen.getByTestId("l1-reg-status").textContent).toBe("Half done");
    const step2 = screen.getByTestId("l1-reg-step-ethereum");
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
    expect((await screen.findByTestId("l1-reg-replaces")).textContent).toMatch(
      /replaces your current pairing/
    );
  });

  it("spells out and confirms a step 1 that replaces what the Arbitrum address names", async () => {
    // ALICE is paired with VOTER. A link pairs her with OTHER instead.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
    renderPage();
    expect(await status()).toBe("half");
    const notice = await screen.findByTestId("l1-reg-arbitrum-replaces");
    expect(notice.textContent).toContain(VOTER);
    expect(notice.textContent).toContain(OTHER);
    const submit = screen.getByTestId("l1-reg-l2-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // From a link, the button names the full address.
    expect(submit.textContent).toContain(OTHER);

    fireEvent.click(screen.getByTestId("l1-reg-arbitrum-replace-confirm"));
    // The replace is confirmed; OTHER still has to be ticked as the user's.
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("l1-reg-handover-confirm"));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(chain.l2.get(ALICE.toLowerCase())).toBe(OTHER));
  });

  describe("step 1 for another Ethereum address", () => {
    const check = () => screen.queryByTestId("l1-reg-handover-check");

    it("prints the address in full, says what step 1 does, and waits for a tick", async () => {
      const M = BigInt(10) ** BigInt(24);
      chain.votes.set(ALICE.toLowerCase(), BigInt(20) * M);
      mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
      renderPage();
      const box = await screen.findByTestId("l1-reg-handover-check");
      expect(
        within(box).getByTestId("l1-reg-handover-address").textContent
      ).toBe(OTHER);
      expect(box.textContent).toContain(
        "This step lets it vote on Ethereum with your voting power (20M ARB now) on every new proposal, until you name another Ethereum address. Only continue if it's your own Ethereum wallet, or you confirmed it with its owner yourself."
      );
      const submit = screen.getByTestId(
        "l1-reg-l2-submit"
      ) as HTMLButtonElement;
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

    it("asks again for a different Ethereum address", async () => {
      mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
      renderPage();
      fireEvent.click(await screen.findByTestId("l1-reg-handover-confirm"));
      await type("l1-reg-l1-voter", VOTER);
      await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(VOTER));
      const tick = (await screen.findByTestId(
        "l1-reg-handover-confirm"
      )) as HTMLInputElement;
      expect(tick.checked).toBe(false);
      expect(
        (screen.getByTestId("l1-reg-l2-submit") as HTMLButtonElement).disabled
      ).toBe(true);
    });

    it("isn't asked when the wallet names itself or removes its Ethereum address", async () => {
      chain.l2.set(ALICE.toLowerCase(), VOTER);
      mocks.params = new URLSearchParams({
        arbitrum: ALICE,
        ethereum: zeroAddress,
      });
      renderPage();
      await screen.findByTestId("l1-reg-l2-submit");
      expect(check()).toBeNull();
    });

    it("isn't shown to the Ethereum wallet, which doesn't send step 1", async () => {
      connect(VOTER);
      chain.l1.set(VOTER.toLowerCase(), ALICE);
      renderPage();
      await screen.findByTestId("l1-reg-switch-arbitrum");
      expect(check()).toBeNull();
    });

    it("holds a Safe's approvals until it's ticked", async () => {
      mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
      renderPage();
      const box = await screen.findByTestId("l1-reg-handover-check");
      expect(box.textContent).toContain(`${SAFE}'s voting power`);
      expect(screen.queryByTestId("l1-reg-safe-prepare")).toBeNull();
      fireEvent.click(within(box).getByTestId("l1-reg-handover-confirm"));
      expect(await screen.findByTestId("l1-reg-safe-prepare")).toBeTruthy();
    });
  });

  describe("a pair from a link", () => {
    const linkNotice = () => screen.queryByTestId("l1-reg-from-link");

    it("says where it came from and prints both addresses", async () => {
      mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
      renderPage();
      expect(await status()).toBe("half");
      expect((await screen.findByTestId("l1-reg-from-link")).textContent).toBe(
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
      expect(await screen.findByTestId("l1-reg-from-link")).toBeTruthy();
    });

    it("goes back to the wallet's own pairing on request", async () => {
      mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
      renderPage();
      fireEvent.click(await screen.findByTestId("l1-reg-from-link-own"));
      expect(await status()).toBe("same");
      expect(linkNotice()).toBeNull();
      expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
    });

    it("stops saying so once the pair is edited", async () => {
      mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: OTHER });
      renderPage();
      await screen.findByTestId("l1-reg-from-link");
      await type("l1-reg-l1-voter", VOTER);
      await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(VOTER));
      expect(linkNotice()).toBeNull();
      expect(
        JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
      ).toEqual({ arbitrum: ALICE, ethereum: VOTER });
    });

    it("isn't shown for a pair from the session that the user edited", async () => {
      sessionStorage.setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify({ arbitrum: ALICE, ethereum: OTHER })
      );
      renderPage();
      expect(await status()).toBe("half");
      expect(linkNotice()).toBeNull();
    });
  });

  it("names the full Ethereum address on step 1 after the wallet switch from a link", async () => {
    // The link's pair came back from the session, so it no longer comes from the URL.
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: ALICE, ethereum: OTHER })
    );
    renderPage();
    expect(await status()).toBe("half");
    expect((await step1Control("l1-reg-l2-submit")).textContent).toContain(
      `Name ${OTHER} as your Ethereum address`
    );
  });

  it("holds a Safe's step 1 behind the same confirm when it replaces the Safe's claim", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: OTHER });
    renderPage();
    await screen.findByTestId("l1-reg-arbitrum-replaces");
    expect(screen.queryByTestId("l1-reg-safe-prepare")).toBeNull();
    fireEvent.click(screen.getByTestId("l1-reg-arbitrum-replace-confirm"));
    expect(await step1Control("l1-reg-safe-prepare")).toBeTruthy();
  });

  it("confirms a step 1 that removes the Arbitrum address's Ethereum address", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    mocks.params = new URLSearchParams({
      arbitrum: ALICE,
      ethereum: zeroAddress,
    });
    renderPage();
    expect(
      (await screen.findByTestId("l1-reg-arbitrum-replaces")).textContent
    ).toMatch(/removes it/);
    expect(
      (screen.getByTestId("l1-reg-l2-submit") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      screen.getByTestId("l1-reg-arbitrum-replace-confirm").textContent
    ).toBe("Remove it");
  });

  it("says a finished removal is done, and doesn't offer it again", async () => {
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    mocks.params = new URLSearchParams({
      arbitrum: ALICE,
      ethereum: zeroAddress,
    });
    renderPage();
    fireEvent.click(
      await screen.findByTestId("l1-reg-arbitrum-replace-confirm")
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("l1-reg-l2-submit"));
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByTestId("l1-reg-step-arbitrum")).toBeNull()
    );
    expect(screen.queryByTestId("l1-reg-l2-submit")).toBeNull();
    expect(screen.getByTestId("l1-reg-nothing").textContent).toBe(
      "Nothing to do. On Arbitrum One, this address names no Ethereum address."
    );
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Removed on Arbitrum One");
    expect(chain.l2.get(ALICE.toLowerCase())).toBe(zeroAddress);
  });

  it("starts on Arbitrum One: step 2 has no button until step 1 is done", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect((await screen.findByTestId("l1-reg-step2-waits")).textContent).toBe(
      "Available after the step above."
    );
    expect(screen.getByTestId("l1-reg-step-arbitrum")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-l1-submit")).toBeNull();
  });

  it("opens on a linked pair and keeps it in the session", async () => {
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: SAFE, ethereum: VOTER, fromLink: true });
    expect(mocks.replace).toHaveBeenCalledWith("/delegates/l1-registration", {
      scroll: false,
    });
  });

  it("keeps the pair across the switch to the wallet that does step 1", async () => {
    // VOTER names ALICE on Ethereum; ALICE, an EOA, names no one on Arbitrum One.
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("signing");
    expect(await screen.findByTestId("l1-reg-switch-arbitrum")).toBeTruthy();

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

  it("drops the draft for a linked pair that is already paired, after the link's query goes", async () => {
    connect(VOTER);
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    mocks.params = new URLSearchParams({ arbitrum: ALICE, ethereum: VOTER });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const page = () => (
      <QueryClientProvider client={client}>
        <L1Registration />
      </QueryClientProvider>
    );
    const view = render(page());
    expect(await status()).toBe("paired");
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
    // The router's replace lands: the link's params are gone from the URL.
    mocks.params = new URLSearchParams();
    view.rerender(page());
    expect(await status()).toBe("paired");
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("ignores a session draft that isn't a pair of addresses", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: "0x12", ethereum: VOTER })
    );
    renderPage();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(ALICE);
  });

  it("drops only its own query params from the link", async () => {
    mocks.params = new URLSearchParams({
      arbitrum: SAFE,
      ethereum: VOTER,
      ref: "vote-panel",
    });
    renderPage();
    await status();
    expect(mocks.replace).toHaveBeenCalledWith(
      "/delegates/l1-registration?ref=vote-panel",
      { scroll: false }
    );
  });

  it("doesn't restore a saved pair the connected wallet isn't in", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: OTHER, ethereum: OTHER })
    );
    connect(VOTER);
    renderPage();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    // Kept for when a wallet in it comes back.
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: OTHER, ethereum: OTHER });
  });

  it("opens an owner on its own pairing, and brings a saved Safe pair back when it picks the Safe", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: VOTER })
    );
    connect(BOB);
    renderPage();
    expect(await status()).toBe("same");
    expect(shown("l1-reg-delegate")).toBe(BOB);
    fireEvent.click(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    );
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(await status()).toBe("half");
  });

  it("a Safe owner picks whose voting to set up: its own or the Safe's", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(
      ALICE.toLowerCase(),
      BigInt(601) * BigInt(10) ** BigInt(24)
    );
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("same");
    const own = await screen.findByTestId(
      `l1-reg-whose-${ALICE.toLowerCase()}`
    );
    const safe = screen.getByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`);
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(safe.getAttribute("aria-checked")).toBe("false");
    expect(own.textContent).toBe("This wallet");
    expect(safe.textContent).toMatch(/^Safe 0x5afe/i);
    // The amounts are in the list it picks from.
    await waitFor(async () =>
      expect((await source(ALICE)).textContent).toMatch(/601M ARB$/)
    );
    expect((await source(SAFE)).textContent).toMatch(
      /You are 1 of 2 signers5M ARB$/
    );

    fireEvent.click(safe);
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(await status()).toBe("half");
    // The same button: the card switched without dropping to the loading skeleton.
    expect(safe.isConnected).toBe(true);
    expect(safe.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByTestId(`l1-reg-whose-${ALICE.toLowerCase()}`));
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(shown("l1-reg-delegate")).toBe(ALICE);
  });

  it('picks no one under "Set up voting for" for a pair whose Arbitrum One side is a third address', async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    mocks.params = new URLSearchParams({ arbitrum: OTHER, ethereum: ALICE });
    renderPage();
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(OTHER));
    const own = await screen.findByTestId(
      `l1-reg-whose-${ALICE.toLowerCase()}`
    );
    const safe = screen.getByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`);
    expect(own.getAttribute("aria-checked")).toBe("false");
    expect(safe.getAttribute("aria-checked")).toBe("false");
    // Voting with its Safe's voting power, the wallet is still the one set up.
    fireEvent.click(await source(SAFE));
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(
      screen
        .getByTestId(`l1-reg-whose-${ALICE.toLowerCase()}`)
        .getAttribute("aria-checked")
    ).toBe("true");
  });

  it("finds a Safe the owner hasn't signed in for through the Safe Transaction Service", async () => {
    mocks.fetch.mockImplementation(async (url: string) =>
      url === `${SERVICE}/api/v1/owners/${ALICE}/safes/`
        ? json(200, { safes: [SAFE] })
        : json(404)
    );
    renderPage();
    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
  });

  it("sends nothing to the Safe Transaction Service until asked to find this wallet's Safes", async () => {
    mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE] }));
    renderPage();
    expect(await status()).toBe("same");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("l1-reg-whose")).toBeNull();
    expect(screen.getByTestId("l1-reg-find-safes-note").textContent).toBe(
      "Looks for Safes that list this wallet as a signer. This sends this wallet's address to the Safe Transaction Service."
    );

    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0]![0]).toBe(
      `${SERVICE}/api/v1/owners/${ALICE}/safes/`
    );
    expect((await source(SAFE)).textContent).toMatch(/You are 1 of 2 signers/);
    // Found: the picker lists them, and the control goes.
    expect(screen.queryByTestId("l1-reg-find-safes")).toBeNull();
  });

  it("doesn't send another wallet's address until that wallet asks", async () => {
    mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE] }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const page = () => (
      <QueryClientProvider client={client}>
        <L1Registration />
      </QueryClientProvider>
    );
    const view = render(page());
    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();

    connect(BOB);
    view.rerender(page());
    expect(await screen.findByTestId("l1-reg-find-safes")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("l1-reg-whose")).toBeNull();
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      `${SERVICE}/api/v1/owners/${ALICE}/safes/`,
    ]);

    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
    expect(mocks.fetch).toHaveBeenLastCalledWith(
      `${SERVICE}/api/v1/owners/${BOB}/safes/`,
      expect.anything()
    );
  });

  it("says when the Safe lookup failed, and lets it run again", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    renderPage();
    await findSafes();
    expect(
      (await screen.findByTestId("l1-reg-find-safes-error")).textContent
    ).toMatch(/^Couldn't look for Safes: Safe Transaction Service 500/);

    mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE] }));
    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-find-safes-error")).toBeNull();
  });

  it("says when Arbitrum One didn't confirm the Safes the service lists, and lets it run again", async () => {
    mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE] }));
    mocks.failOwners = true;
    renderPage();
    await findSafes();
    expect(
      (await screen.findByTestId("l1-reg-find-safes-unconfirmed")).textContent
    ).toBe(
      "Couldn't confirm on Arbitrum One that this wallet signs for the Safes the service lists."
    );
    expect(screen.queryByTestId("l1-reg-find-safes-none")).toBeNull();

    mocks.failOwners = false;
    await findSafes();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-find-safes-unconfirmed")).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("says when the Safe lookup found none", async () => {
    mocks.fetch.mockImplementation(async () => json(200, { safes: [] }));
    renderPage();
    await findSafes();
    expect(
      (await screen.findByTestId("l1-reg-find-safes-none")).textContent
    ).toBe("Found no Safes that list this wallet as a signer.");
    expect(screen.queryByTestId("l1-reg-whose")).toBeNull();
  });

  it("checks the Safes the service lists a few at a time, and lists ten until asked for more", async () => {
    const listed = Array.from({ length: 12 }, (_, i) =>
      getAddress(`0x5afe${(i + 1).toString(16).padStart(36, "0")}`)
    );
    for (const safe of listed) {
      chain.code.set(safe.toLowerCase(), "0x6080");
      chain.owners.set(safe.toLowerCase(), [ALICE]);
    }
    mocks.fetch.mockImplementation(async (url: string) =>
      url === `${SERVICE}/api/v1/owners/${ALICE}/safes/`
        ? json(200, { safes: listed })
        : json(404)
    );
    let release = () => {};
    mocks.ownersGate = new Promise<void>((r) => (release = r));
    renderPage();
    expect(await status()).toBe("same");
    await findSafes();
    // Several owner reads run at once, not one after another, and not all of them at once.
    await waitFor(() => expect(mocks.ownersReads).toBeGreaterThan(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.ownersReads).toBeLessThan(listed.length);
    await act(async () => release());

    const whose = () =>
      within(screen.getByTestId("l1-reg-whose"))
        .getAllByRole("radio")
        .map((b) => b.getAttribute("data-testid"));
    await waitFor(() => expect(whose()).toHaveLength(11));
    expect(whose()).toEqual([
      `l1-reg-whose-${ALICE.toLowerCase()}`,
      ...listed.slice(0, 10).map((a) => `l1-reg-whose-${a.toLowerCase()}`),
    ]);
    expect(
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"))
    ).toEqual([ALICE, ...listed.slice(0, 10)]);
    const more = screen.getByTestId("l1-reg-safes-more");
    expect(more.textContent).toBe("Show more (2 not shown)");
    fireEvent.click(more);
    expect(whose()).toHaveLength(13);
    expect(screen.getAllByTestId("l1-reg-source")).toHaveLength(13);
    expect(screen.queryByTestId("l1-reg-safes-more")).toBeNull();
  });

  it("keeps the Safes already found while it checks a new list from the Safe Transaction Service", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    const SAFE2 = getAddress("0x5afe000000000000000000000000000000000002");
    chain.code.set(SAFE2.toLowerCase(), "0x6080");
    chain.owners.set(SAFE2.toLowerCase(), [ALICE]);
    mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE2] }));
    renderPage();
    expect(await status()).toBe("same");
    await waitFor(async () =>
      expect((await source(SAFE)).textContent).toMatch(/You are 1 of 2 signers/)
    );
    let release = () => {};
    mocks.ownersGate = new Promise<void>((r) => (release = r));
    const reads = mocks.ownersReads;
    await findSafes();
    // The new list's owner checks have started.
    await waitFor(() => expect(mocks.ownersReads).toBeGreaterThan(reads));
    expect(screen.getByTestId("l1-reg-find-safes-loading")).toBeTruthy();
    // While SAFE2's owners are read, SAFE stays listed and pickable.
    expect(screen.getByTestId("l1-reg-whose")).toBeTruthy();
    expect((await source(SAFE)).textContent).toMatch(/You are 1 of 2 signers/);
    await act(async () => release());
    await source(SAFE2);
    expect(
      screen.getByTestId(`l1-reg-whose-${SAFE2.toLowerCase()}`)
    ).toBeTruthy();
  });

  it("tags each Safe found with how many signers it has", async () => {
    const solo = getAddress("0x5afe00000000000000000000000000000000501e");
    chain.code.set(solo.toLowerCase(), "0x6080");
    chain.owners.set(solo.toLowerCase(), [ALICE]);
    chain.owners.set(SAFE.toLowerCase(), [BOB, ALICE, OTHER]);
    mocks.sessionSafes = [SAFE.toLowerCase(), solo.toLowerCase()];
    renderPage();
    expect(await status()).toBe("same");
    await waitFor(async () =>
      expect((await source(SAFE)).textContent).toMatch(
        /You are 1 of 3 signers5M ARB$/
      )
    );
    expect((await source(solo)).textContent).toMatch(
      /You are its only signer5M ARB$/
    );
    expect(screen.queryByText(/You own/)).toBeNull();
  });

  it("on the local chains, finds a Safe that has paired from the indexer's registrations", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
      { l2Delegate: BOB.toLowerCase(), l1Address: OTHER.toLowerCase() },
    ]);
    renderPage();
    expect(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    ).toBeTruthy();
    // An EOA that paired isn't a Safe, so it isn't offered.
    expect(
      screen.queryByTestId(`l1-reg-whose-${BOB.toLowerCase()}`)
    ).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("with a Safe service to ask, doesn't check every paired address for ownership", async () => {
    mocks.fetch.mockImplementation(async () => json(200, { safes: [] }));
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    expect(await status()).toBe("same");
    await findSafes();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("l1-reg-whose")).toBeNull();
  });

  it("offers no Safe the wallet doesn't own, and no picker without one", async () => {
    const notOwned = getAddress("0x5afe00000000000000000000000000000000cafe");
    chain.code.set(notOwned.toLowerCase(), "0x6080");
    chain.owners.set(notOwned.toLowerCase(), [BOB]);
    mocks.sessionSafes = [notOwned.toLowerCase()];
    renderPage();
    expect(await status()).toBe("same");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("l1-reg-whose")).toBeNull();
  });

  it("lets a wallet with voting power of its own pick another source, and shows what each uses", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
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
    expect(safe.textContent).toMatch(/You are 1 of 2 signers5M ARB$/);

    fireEvent.click(safe);
    expect(await status()).toBe("half");
    // Combining isn't possible: only the holders who delegated to it can move that.
    expect(
      (await screen.findByTestId("l1-reg-combine-unavailable")).textContent
    ).toMatch(
      /all 601M ARB of it was delegated to you by other holders, and only they can move it\./
    );
    expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    expect(screen.queryByTestId("l1-reg-delegate-to-arbitrum")).toBeNull();
    // Afterwards it votes with its own on Arbitrum One and the Safe's on Ethereum.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with601M ARB",
      "Ethereum · You vote with5M ARB",
    ]);
    expect(barParts().map(([part]) => part)).toEqual(["unused", "theirs"]);
    // The Safe already names it: only this wallet's step is left, to name the Safe on Ethereum.
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
    ).toBe("done");
    expect(
      screen
        .getByTestId("l1-reg-step-ethereum")
        .contains(screen.getByTestId("l1-reg-l1-submit"))
    ).toBe(true);
    expect(screen.getByTestId("l1-reg-tx-details").textContent).toMatch(
      /claim\(0x5afe.*\) on the delegate mapping on Ethereum$/i
    );

    // Back to its own: nothing to do.
    fireEvent.click(own);
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(screen.queryByTestId("l1-reg-l1-submit")).toBeNull();
    expect(screen.getByTestId("l1-reg-nothing")).toBeTruthy();
  });

  it("offers to combine the wallet's own ARB with the Safe's, and says what that moves", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    await waitFor(async () =>
      expect((await source(ALICE)).textContent).toMatch(
        /80M ARB you hold \+ 20M ARB delegated to you by others100M ARB$/
      )
    );
    fireEvent.click(await source(SAFE));
    // Not combined until ticked.
    const combine = await screen.findByTestId("l1-reg-combine");
    expect(screen.queryByTestId("l1-reg-step-delegate")).toBeNull();
    expect(combine.textContent).toMatch(
      /^Also delegate the 80M ARB you hold to 0x5afe.*Then you vote on Ethereum with both\. Delegation isn't per chain: 0x5afe.* votes with it on Arbitrum One too, and you don't\. The 20M ARB other holders delegated to you stays with you: only they can move it\.$/i
    );
    fireEvent.click(within(combine).getByRole("checkbox"));

    // The Safe's 5M plus the 80M it holds; what others delegated to it stays, unused on Ethereum.
    expect(afterTiles()).toEqual([
      "Arbitrum One · You vote with20M ARB",
      "Ethereum · You vote with85M ARB",
    ]);
    expect(barParts()).toEqual([
      ["yours", "The ARB you hold: 80M ARB"],
      ["theirs", expect.stringMatching(/^0x5afe.*'s voting power: 5M ARB$/i)],
      ["unused", "Delegated to you by others, not used: 20M ARB"],
    ]);
    // Combining adds a step first: delegate on Arbitrum One, then name the Safe on Ethereum.
    const step = screen.getByTestId("l1-reg-step-delegate");
    expect(step.getAttribute("data-state")).toBe("now");
    expect(step.textContent).toMatch(
      /^1On Arbitrum One, delegate the 80M ARB you hold to 0x5afe/i
    );
    const button = within(step).getByTestId("l1-reg-delegate-to-arbitrum");
    expect(button.textContent).toMatch(/^Delegate 80M ARB to 0x5afe/i);
    expect(
      screen.getByTestId("l1-reg-step-ethereum").getAttribute("data-state")
    ).toBe("later");
    expect(screen.getByTestId("l1-reg-tx-details").textContent).toMatch(
      /delegate\(0x5afe.*\) on the ARB token on Arbitrum Oneclaim\(0x5afe.*\) on the delegate mapping on Ethereum$/i
    );
    await act(async () => {
      fireEvent.click(button);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: TOKEN,
        functionName: "delegate",
        args: [SAFE],
        chainId: 42161,
      })
    );
    // Once mined, the step shows as done.
    await waitFor(() =>
      expect(
        screen.getByTestId("l1-reg-step-delegate").getAttribute("data-state")
      ).toBe("done")
    );
    expect(screen.getByTestId("l1-reg-combine-done")).toBeTruthy();
    expect(
      within(screen.getByTestId("l1-reg-step-delegate"))
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href")
    ).toBe(`https://arbiscan.io/tx/${SENT_HASH}`);
  });

  it("names in the power bar's legend only the parts it draws, each by what it is", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
    chain.votes.set(SAFE.toLowerCase(), BigInt(5) * M);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    const theirs = `${shortenAddress(SAFE)}'s voting power`;
    // Not ticked: the wallet's voting power goes unused, and nothing is drawn as held ARB.
    await waitFor(() => expect(barParts().length).toBe(2));
    expect(legend()).toEqual([
      ["unused", "Not used on Ethereum"],
      ["theirs", theirs],
    ]);
    fireEvent.click(
      within(await screen.findByTestId("l1-reg-combine")).getByRole("checkbox")
    );
    await waitFor(() => expect(barParts().length).toBe(3));
    expect(legend()).toEqual([
      ["yours", "The ARB you hold"],
      ["theirs", theirs],
      ["unused", "Not used on Ethereum"],
    ]);
  });

  describe("offers to delegate the ARB the wallet holds only to an address the user chose", () => {
    const HINT =
      'This Safe has other signers. To also delegate the ARB you hold to it, enter its address under "Another Arbitrum One address…".';
    const holdsArb = () => {
      const M = BigInt(10) ** BigInt(24);
      chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
      chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
      chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
      mocks.fetch.mockImplementation(async () => json(200, { safes: [SAFE] }));
    };

    it("not for a found Safe with other signers: it says how", async () => {
      holdsArb();
      renderPage();
      await status();
      await findSafes();
      fireEvent.click(await source(SAFE));
      expect(
        (await screen.findByTestId("l1-reg-combine-other-signers")).textContent
      ).toBe(HINT);
      expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
      expect(screen.queryByTestId("l1-reg-step-delegate")).toBeNull();
    });

    it("for a found Safe the wallet signs for alone", async () => {
      holdsArb();
      chain.owners.set(SAFE.toLowerCase(), [ALICE]);
      renderPage();
      await status();
      await findSafes();
      fireEvent.click(await source(SAFE));
      expect(await screen.findByTestId("l1-reg-combine")).toBeTruthy();
      expect(screen.queryByTestId("l1-reg-combine-other-signers")).toBeNull();
    });

    it("for a Safe with other signers whose address the user typed", async () => {
      holdsArb();
      renderPage();
      await status();
      await findSafes();
      await source(SAFE);
      await type("l1-reg-delegate", SAFE);
      await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
      expect(await screen.findByTestId("l1-reg-combine")).toBeTruthy();
      expect(screen.queryByTestId("l1-reg-combine-other-signers")).toBeNull();
    });

    it("not for a Safe this wallet is not a signer of: it says how", async () => {
      const M = BigInt(10) ** BigInt(24);
      connect(VOTER);
      chain.votes.set(VOTER.toLowerCase(), BigInt(100) * M);
      chain.balances.set(VOTER.toLowerCase(), BigInt(80) * M);
      chain.delegatesTo.set(VOTER.toLowerCase(), VOTER);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      mocks.registrations.mockResolvedValue([
        { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
      ]);
      renderPage();
      await status();
      fireEvent.click(await source(SAFE));
      expect(
        (await screen.findByTestId("l1-reg-combine-other-signers")).textContent
      ).toBe(
        'This wallet is not a signer of this Safe. To also delegate the ARB you hold to it, enter its address under "Another Arbitrum One address…".'
      );
      expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    });

    it("not for an address that only named the wallet: it says how", async () => {
      holdsArb();
      chain.l2.set(OTHER.toLowerCase(), ALICE);
      mocks.registrations.mockResolvedValue([
        { l2Delegate: OTHER.toLowerCase(), l1Address: ALICE.toLowerCase() },
      ]);
      renderPage();
      await status();
      fireEvent.click(await source(OTHER));
      expect(
        (await screen.findByTestId("l1-reg-combine-other-signers")).textContent
      ).toBe(
        'To also delegate the ARB you hold to it, enter its address under "Another Arbitrum One address…".'
      );
      expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    });

    it("for an address the user typed that isn't a Safe", async () => {
      holdsArb();
      renderPage();
      await status();
      await type("l1-reg-delegate", OTHER);
      await waitFor(() => expect(shown("l1-reg-delegate")).toBe(OTHER));
      expect(await screen.findByTestId("l1-reg-combine")).toBeTruthy();
      expect(screen.queryByTestId("l1-reg-combine-other-signers")).toBeNull();
    });

    it("for a Safe from the session", async () => {
      holdsArb();
      mocks.sessionSafes = [SAFE.toLowerCase()];
      renderPage();
      await status();
      fireEvent.click(await source(SAFE));
      expect(await screen.findByTestId("l1-reg-combine")).toBeTruthy();
    });

    it("for a Safe whose only signer is the wallet, without its threshold", async () => {
      holdsArb();
      chain.owners.set(SAFE.toLowerCase(), [ALICE]);
      mocks.failThreshold = true;
      renderPage();
      await status();
      await findSafes();
      fireEvent.click(await source(SAFE));
      expect(await screen.findByTestId("l1-reg-combine")).toBeTruthy();
    });

    it("not while the Safe's threshold can't be read", async () => {
      holdsArb();
      mocks.failThreshold = true;
      renderPage();
      await status();
      await findSafes();
      fireEvent.click(await source(SAFE));
      await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    });

    it("drops a tick made for a Safe once the page stops offering it", async () => {
      holdsArb();
      chain.owners.set(SAFE.toLowerCase(), [ALICE]);
      renderPage();
      await status();
      await findSafes();
      fireEvent.click(await source(SAFE));
      fireEvent.click(
        within(await screen.findByTestId("l1-reg-combine")).getByRole(
          "checkbox"
        )
      );
      expect(screen.getByTestId("l1-reg-step-delegate")).toBeTruthy();

      // Elsewhere the Safe adds a signer and needs both; the page refetches on focus.
      chain.owners.set(SAFE.toLowerCase(), [ALICE, BOB]);
      chain.thresholds.set(SAFE.toLowerCase(), 2);
      try {
        act(() => {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        });
        await screen.findByTestId("l1-reg-combine-other-signers");
      } finally {
        focusManager.setFocused(undefined);
      }
      expect(screen.queryByTestId("l1-reg-step-delegate")).toBeNull();
      expect(screen.queryByTestId("l1-reg-delegate-to-arbitrum")).toBeNull();
    });
  });

  it("drops the delegate step when the wallet's ARB goes elsewhere after it was ticked", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    fireEvent.click(
      within(await screen.findByTestId("l1-reg-combine")).getByRole("checkbox")
    );
    expect(screen.getByTestId("l1-reg-step-delegate")).toBeTruthy();

    // Elsewhere, the wallet delegates its ARB to a third address; the page refetches on focus.
    chain.delegatesTo.set(ALICE.toLowerCase(), BOB);
    chain.votes.set(ALICE.toLowerCase(), BigInt(20) * M);
    try {
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await screen.findByTestId("l1-reg-combine-unavailable");
    } finally {
      focusManager.setFocused(undefined);
    }
    expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    expect(screen.queryByTestId("l1-reg-step-delegate")).toBeNull();
    expect(screen.queryByTestId("l1-reg-delegate-to-arbitrum")).toBeNull();
  });

  it("doesn't count the delegation as done when the wallet cancelled it", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(100) * M);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), ALICE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // The cancel mines a transfer in its place, so the delegation never lands.
    mocks.replaced = "cancelled";
    mocks.writeContractAsync.mockResolvedValue(`0x${"cd".repeat(32)}`);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    fireEvent.click(
      within(await screen.findByTestId("l1-reg-combine")).getByRole("checkbox")
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("l1-reg-delegate-to-arbitrum"));
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The transaction was cancelled in your wallet.",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    const step = screen.getByTestId("l1-reg-step-delegate");
    expect(step.getAttribute("data-state")).not.toBe("done");
    expect(step.textContent).not.toMatch(/View transaction/);
    expect(
      (screen.getByTestId("l1-reg-delegate-to-arbitrum") as HTMLButtonElement)
        .disabled
    ).toBe(false);
    expect(screen.queryByTestId("l1-reg-combine-done")).toBeNull();
  });

  it("offers nothing to delegate when the wallet's ARB already goes to someone else", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.balances.set(ALICE.toLowerCase(), BigInt(10) ** BigInt(24));
    chain.delegatesTo.set(ALICE.toLowerCase(), BOB);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    expect(
      await screen.findByTestId("l1-reg-combine-unavailable")
    ).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    expect(screen.queryByTestId("l1-reg-delegate-to-arbitrum")).toBeNull();
  });

  it("keeps today's pairing as the current option when the wallet already votes with another address", async () => {
    const M = BigInt(10) ** BigInt(24);
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: ALICE })
    );
    chain.votes.set(ALICE.toLowerCase(), BigInt(601) * M);
    chain.votes.set(OTHER.toLowerCase(), BigInt(7) * M);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    // On Ethereum ALICE names OTHER, which names her back: she votes with OTHER's 7M today.
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), ALICE);
    renderPage();
    await waitFor(() =>
      expect(todayText()).toMatch(
        /^TodayThis wallet votes on Ethereum with 0x.*'s voting power: 7M ARB\.$/
      )
    );
    const today = await source(OTHER);
    expect(today.textContent).toMatch(/Current7M ARB$/);
    expect(today.getAttribute("aria-checked")).toBe("false");
    expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
    expect((await screen.findByTestId("l1-reg-replaces")).textContent).toMatch(
      /replaces your current pairing with 0x.* \(7M ARB now\)\. On new proposals voted on Ethereum, its votes use 0x5afe.*'s voting power \(5M ARB now\) instead\./i
    );
  });

  it("says the wallet's votes don't count today when what it names doesn't name it back", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: ALICE })
    );
    chain.votes.set(ALICE.toLowerCase(), BigInt(10) ** BigInt(24));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    chain.l1.set(ALICE.toLowerCase(), OTHER);
    chain.l2.set(OTHER.toLowerCase(), BOB);
    renderPage();
    await waitFor(() =>
      expect(todayText()).toMatch(
        /This wallet names 0x.* on Ethereum, but 0x.* doesn't name it back on Arbitrum One, so its votes on Ethereum don't count on new proposals\.$/
      )
    );
    expect((await source(OTHER)).textContent).toMatch(
      /CurrentDoesn't count today/
    );
  });

  describe("doesn't say what the wallet's votes count with until it's read", () => {
    beforeEach(() => {
      sessionStorage.setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify({ arbitrum: SAFE, ethereum: ALICE })
      );
      chain.l2.set(SAFE.toLowerCase(), ALICE);
      // ALICE names OTHER on Ethereum; OTHER names BOB, so her votes don't count.
      chain.l1.set(ALICE.toLowerCase(), OTHER);
      chain.l2.set(OTHER.toLowerCase(), BOB);
    });
    const checking =
      /^TodayThis wallet names 0x.* on Ethereum\. Checking whether 0x.* names it back on Arbitrum One…$/;

    it("while it's read", async () => {
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      mocks.claimedGate = (who) =>
        who.toLowerCase() === OTHER.toLowerCase() ? held : null;
      renderPage();
      await waitFor(() => expect(todayText()).toMatch(checking));
      expect((await source(OTHER)).textContent).not.toMatch(/Current/);
      await act(async () => release());
      await waitFor(() => expect(todayText()).toMatch(/doesn't name it back/));
      expect((await source(OTHER)).textContent).toMatch(
        /CurrentDoesn't count today/
      );
    });

    it("when the read failed, with a way to try again", async () => {
      mocks.failClaimed = (_n, who) =>
        who.toLowerCase() === OTHER.toLowerCase();
      renderPage();
      const error = await screen.findByTestId("l1-reg-today-error");
      expect(error.textContent).toMatch(
        /^Couldn't read whether 0x.* names this wallet back on Arbitrum One: RPC rate limited/
      );
      expect(todayText()).toMatch(
        /^TodayThis wallet names 0x.* on Ethereum\.$/
      );
      expect((await source(OTHER)).textContent).not.toMatch(/Current/);
      mocks.failClaimed = null;
      fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(todayText()).toMatch(/doesn't name it back/));
      expect(screen.queryByTestId("l1-reg-today-error")).toBeNull();
    });
  });

  it("picking its own voting power is the reset: it drops the saved pair", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: ALICE })
    );
    chain.votes.set(ALICE.toLowerCase(), BigInt(10) ** BigInt(24));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("half");
    fireEvent.click(await source(ALICE));
    await waitFor(async () => expect(await status()).toBe("same"));
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });

  it("marks combining half done once the wallet delegates to the Safe", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    // 80M of its own went to the Safe; 20M others delegated to it stays.
    chain.votes.set(ALICE.toLowerCase(), BigInt(20) * M);
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    expect(
      (await screen.findByTestId("l1-reg-combine-done")).textContent
    ).toMatch(
      /^You delegate the 80M ARB you hold to 0x5afe.*, so you vote on Ethereum with both\.$/i
    );
    expect(
      screen.getByTestId("l1-reg-step-delegate").getAttribute("data-state")
    ).toBe("done");
    expect(screen.queryByTestId("l1-reg-delegate-to-arbitrum")).toBeNull();
    const submit = await screen.findByTestId("l1-reg-l1-submit");
    expect(screen.getByTestId("l1-reg-step-ethereum").contains(submit)).toBe(
      true
    );
    expect(barParts().map(([part]) => part)).toEqual(["yours", "unused"]);
  });

  it("marks combining done when all the wallet's voting power went to the Safe", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    // It holds 80M and delegates all of it to the Safe; nobody delegates to it.
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.balances.set(ALICE.toLowerCase(), BigInt(80) * M);
    chain.delegatesTo.set(ALICE.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    fireEvent.click(await source(SAFE));
    expect(
      (await screen.findByTestId("l1-reg-combine-done")).textContent
    ).toMatch(
      /^You delegate the 80M ARB you hold to 0x5afe.*, so you vote on Ethereum with both\.$/i
    );
    expect(
      screen.getByTestId("l1-reg-step-delegate").getAttribute("data-state")
    ).toBe("done");
  });

  it("offers nothing to combine when the wallet has no voting power", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    await status();
    const own = await source(ALICE);
    expect(own.textContent).toMatch(/None on Arbitrum One0 ARB$/);
    fireEvent.click(await source(SAFE));
    await screen.findByTestId("l1-reg-l1-submit");
    expect(screen.queryByTestId("l1-reg-combine")).toBeNull();
    expect(screen.queryByTestId("l1-reg-combine-unavailable")).toBeNull();
  });

  it("says so when a Safe's claim can't be read, instead of saying it names nobody", async () => {
    mocks.actingAs = SAFE.toLowerCase();
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.failClaimed = (_, who) => who.toLowerCase() === SAFE.toLowerCase();
    renderPage();
    expect(
      (await screen.findByTestId("l1-reg-arbitrum-claim-error")).textContent
    ).toMatch(
      /^Couldn't read what 0x5afe.* names on Arbitrum One: RPC rate limited/i
    );
    expect(screen.queryByTestId("l1-reg-today")).toBeNull();
    expect(voters().some((v) => /Current/.test(v.text ?? ""))).toBe(false);

    mocks.failClaimed = null;
    fireEvent.click(
      within(screen.getByTestId("l1-reg-arbitrum-claim-error")).getByText(
        "Try again"
      )
    );
    await waitFor(() =>
      expect(todayText()).toMatch(
        /names 0x0000.*00e1 as its Ethereum wallet\./i
      )
    );
    expect(screen.queryByTestId("l1-reg-arbitrum-claim-error")).toBeNull();
  });

  it("connected as a Safe that names nobody, leaves the Ethereum side empty", async () => {
    connect(SAFE);
    renderPage();
    // The Safe's own side is fixed; it picks a voting wallet, none yet.
    await waitFor(() => expect(voters().map((v) => v.ethereum)).toEqual([""]));
    expect(voters()[0]).toMatchObject({ checked: true });
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(screen.getByTestId("l1-reg-l1-voter-change")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
  });

  for (const link of [
    { arbitrum: SAFE },
    { arbitrum: SAFE, ethereum: SAFE },
  ] as Record<string, string>[])
    it(`connected as a Safe, opens ?${new URLSearchParams(link)} with the Ethereum side to choose`, async () => {
      connect(SAFE);
      mocks.params = new URLSearchParams(link);
      renderPage();
      // A Safe has no key on Ethereum, so it can't vote there with its own voting power.
      await waitFor(() =>
        expect(voters().map((v) => v.ethereum)).toEqual([""])
      );
      expect(voters()[0]).toMatchObject({ checked: true });
      expect(voters()[0]!.text).toMatch(/^None yetCurrent/);
      expect(shown("l1-reg-delegate")).toBe(SAFE);
      expect(todayText()).toMatch(
        /names no Ethereum wallet, so its voting power isn't used on Ethereum\./
      );
      expect(screen.queryByTestId("l1-reg-status")).toBeNull();
      expect(screen.getByTestId("l1-reg-nothing").textContent).toBe(
        "Nothing to do yet. Pick a voting wallet above to use this voting power on Ethereum."
      );
    });

  it("connected as a Safe that names a wallet, a link with only the Safe leaves the choice open", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    connect(SAFE);
    mocks.params = new URLSearchParams({ arbitrum: SAFE });
    renderPage();
    await waitFor(() =>
      expect(todayText()).toMatch(
        /names 0x0000.*00e1 as its Ethereum wallet\./i
      )
    );
    expect(voters().map((v) => v.ethereum)).toEqual([VOTER]);
    expect(screen.queryByText(/this wallet names itself/)).toBeNull();
    expect(screen.queryByText(/This pairing is set up/)).toBeNull();
  });

  it("connected as a Safe that names an Ethereum address, shows that pair", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    connect(SAFE);
    renderPage();
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(screen.queryByTestId("l1-reg-l1-voter-input")).toBeNull();
    // Each address links to the explorer of the chain it's on.
    expect(
      [...screen.getByTestId("l1-reg-step-ethereum").querySelectorAll("a")].map(
        (link) => link.getAttribute("href")
      )
    ).toEqual([
      `https://etherscan.io/address/${VOTER}`,
      `https://arbiscan.io/address/${SAFE}`,
      // "Optional: the vote panel does this step for you when 0x…e1 first votes"
      `https://etherscan.io/address/${VOTER}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    expect(
      [...screen.getByTestId("l1-reg-step-arbitrum").querySelectorAll("a")].map(
        (link) => link.getAttribute("href")
      )
    ).toEqual([
      `https://arbiscan.io/address/${SAFE}`,
      `https://etherscan.io/address/${VOTER}`,
    ]);
    // Step 2 says which address does it, not "your Ethereum address".
    const step2 = screen.getByTestId("l1-reg-step-ethereum").textContent;
    expect(step2).toMatch(
      new RegExp(
        `On Ethereum, ${VOTER} names Connected wallet as its Arbitrum One address`,
        "i"
      )
    );
    // The pill still links to the connected wallet's explorer page.
    const pill = screen
      .getByTestId("l1-reg-step-ethereum")
      .querySelector("[data-connected-wallet]");
    expect(pill?.textContent).toBe("Connected wallet");
    expect(pill?.getAttribute("href")).toBe(
      `https://arbiscan.io/address/${SAFE}`
    );
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(screen.getByTestId("l1-reg-delegate").textContent).toBe(
      "Connected wallet"
    );
    expect(step2).toMatch(
      new RegExp(`Next: connect ${VOTER} on Ethereum\\.`, "i")
    );
    // This wallet is the Safe: its side is fixed, and the Ethereum side can change.
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(screen.getByTestId("l1-reg-l1-voter-change")).toBeTruthy();
  });

  it("step 1 says which Arbitrum One address names which Ethereum address", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(
      (await screen.findByTestId("l1-reg-step-arbitrum")).textContent
    ).toMatch(
      new RegExp(
        `On Arbitrum One, ${ALICE} names Connected wallet as its Ethereum address`,
        "i"
      )
    );
    expect(screen.getByTestId("l1-reg-switch-arbitrum").textContent).toMatch(
      /^Next: connect .* on Arbitrum One\./
    );
  });

  describe("Cancel after Change on the voting wallet puts the pair back", () => {
    it("for a source this wallet doesn't sign for", async () => {
      connect(VOTER);
      chain.l2.set(SAFE.toLowerCase(), VOTER);
      mocks.registrations.mockResolvedValue([
        { l2Delegate: SAFE, l1Address: VOTER },
      ]);
      renderPage();
      expect(await status()).toBe("same");
      fireEvent.click(await source(SAFE));
      await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
      fireEvent.click(screen.getByTestId("l1-reg-l1-voter-change"));
      await screen.findByTestId("l1-reg-l1-voter-input");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(shown("l1-reg-l1-voter")).toBe(VOTER));
      expect(shown("l1-reg-delegate")).toBe(SAFE);
      expect(screen.queryByTestId("l1-reg-l1-voter-input")).toBeNull();
      expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
      expect(screen.getByTestId("l1-reg-today")).toBeTruthy();
      expect(
        JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
      ).toEqual({ arbitrum: SAFE, ethereum: VOTER });
    });

    it("for the wallet's own voting power, with nothing saved", async () => {
      connect(VOTER);
      renderPage();
      expect(await status()).toBe("same");
      fireEvent.click(screen.getByTestId("l1-reg-l1-voter-change"));
      await screen.findByTestId("l1-reg-l1-voter-input");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(async () => expect(await status()).toBe("same"));
      expect(shown("l1-reg-l1-voter")).toBe(VOTER);
      expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
    });
  });

  it("a same-address wallet changes nothing until it lets another wallet vote with its voting power", async () => {
    connect(VOTER);
    renderPage();
    expect(await status()).toBe("same");
    expect(screen.queryByTestId("l1-reg-steps")).toBeNull();

    fireEvent.click(screen.getByTestId("l1-reg-l1-voter-change"));
    // This wallet stays the Arbitrum One side; only the Ethereum side is asked for.
    expect(shown("l1-reg-delegate")).toBe(VOTER);
    const input = screen.getByTestId("l1-reg-l1-voter-input");
    const next = screen.getByTestId(
      "l1-reg-l1-voter-continue"
    ) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "0x1234" } });
    expect(next.disabled).toBe(true);
    expect(screen.getByText("Enter a full address.")).toBeTruthy();
    // Typing reads nothing: the pair waits for Continue.
    fireEvent.change(input, { target: { value: OTHER } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByTestId("l1-reg-steps")).toBeNull();
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
    fireEvent.click(next);
    expect(await status()).toBe("half");
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
    ).toBe("now");
    expect(
      screen.getByTestId("l1-reg-step-ethereum").getAttribute("data-state")
    ).toBe("later");
    // The chosen side can change again (Cancel keeps it); this wallet's side can't.
    fireEvent.click(screen.getByTestId("l1-reg-l1-voter-change"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(shown("l1-reg-l1-voter")).toBe(OTHER);
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    // "This wallet itself" goes back to voting with its own.
    const itself = screen
      .getAllByTestId("l1-reg-voter")
      .find((row) => row.getAttribute("data-ethereum") === VOTER)!;
    expect(itself.textContent).toMatch(/^This wallet itself/);
    fireEvent.click(itself);
    await waitFor(async () => expect(await status()).toBe("same"));
  });

  it("explains how Ethereum reads step 1 behind an info icon", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-l1-voter", OTHER);
    const step1 = await screen.findByTestId("l1-reg-step-arbitrum");
    expect(
      screen.queryByTestId("l1-reg-how-ethereum-reads-content")
    ).toBeNull();
    fireEvent.click(
      step1.querySelector('[data-testid="l1-reg-how-ethereum-reads"]')!
    );
    const content = await screen.findByTestId(
      "l1-reg-how-ethereum-reads-content"
    );
    expect(content.textContent).toMatch(/assertion/);
    expect(content.textContent).toMatch(/Merkle proof/);
  });

  it("says step 1 takes about 7 days to count on Ethereum, until it's done", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-l1-voter", OTHER);
    const wait = await screen.findByTestId("l1-reg-step1-wait");
    expect(screen.getByTestId("l1-reg-step-arbitrum").contains(wait)).toBe(
      true
    );
    expect(wait.textContent).toMatch(
      /^Takes about 7 days to count on Ethereum/
    );
    expect(wait.textContent).toMatch(
      /about 7 days after the transaction on Arbitrum One \(up to 14 if confirmation is delayed\)\./
    );
    // This wallet signs with its own key, so until then it can sign for the Ethereum wallet on
    // each proposal.
    expect(wait.textContent).toMatch(
      /Until then, votes from 0x.* on Ethereum use Connected wallet's voting power only on proposals Connected wallet signs for, with the signing link from the vote panel\.$/
    );
    expect(wait.textContent).not.toMatch(/can't use|won't count/);
    expect(
      wait.querySelector('[data-testid="l1-reg-how-ethereum-reads"]')
    ).not.toBeNull();
    const send = await step1Control("l1-reg-l2-submit");
    await act(async () => {
      fireEvent.click(send);
    });
    await waitFor(() =>
      expect(
        screen
          .getByTestId("l1-reg-l2-claim")
          .querySelector("a")
          ?.getAttribute("href")
      ).toBe(`https://arbiscan.io/tx/${SENT_HASH}`)
    );
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").textContent!.match(/Done/g)
    ).toHaveLength(1);
    expect(screen.queryByTestId("l1-reg-step1-wait")).toBeNull();
  });

  it("says a Safe's step 1 must come before the votes it's for", async () => {
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
    renderPage();
    expect(
      (await screen.findByTestId("l1-reg-step1-wait")).textContent
    ).toMatch(
      /Until then, votes from 0x.* on Ethereum can't use 0x5afe.*'s voting power\. For a proposal voted on Ethereum that's already up, do this within 3 days of its creation, or it won't count for that proposal\.$/i
    );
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
    expect((await screen.findByTestId("l1-reg-provable")).textContent).toMatch(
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
    const provable = await screen.findByTestId("l1-reg-provable");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.registration).toHaveBeenCalled();
    expect(provable.textContent).toBe("Unknown");
  });

  it("links each done step's transaction from the indexer, on its own chain's explorer", async () => {
    const L2_TX = `0x${"a2".repeat(32)}`;
    const L1_TX = `0x${"a1".repeat(32)}`;
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registration.mockResolvedValue({
      l2Claim: {
        l1Address: VOTER.toLowerCase(),
        timestamp: 1_700_000_000,
        txHash: L2_TX,
      },
      l2ClaimProvable: true,
      l1Claimers: [
        { l1Address: OTHER.toLowerCase(), txHash: `0x${"0f".repeat(32)}` },
        { l1Address: VOTER.toLowerCase(), txHash: L1_TX },
      ],
    });
    renderPage();
    expect(await status()).toBe("paired");
    const href = (testId: string) =>
      within(screen.getByTestId(testId))
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href");
    await waitFor(() =>
      expect(href("l1-reg-step-arbitrum")).toBe(
        `https://arbiscan.io/tx/${L2_TX}`
      )
    );
    expect(href("l1-reg-step-ethereum")).toBe(
      `https://etherscan.io/tx/${L1_TX}`
    );
    for (const step of ["arbitrum", "ethereum"])
      expect(
        screen.getByTestId(`l1-reg-step-${step}`).textContent!.match(/Done/g)
      ).toHaveLength(1);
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
    expect(screen.getByTestId("l1-reg-l2-claim").hidden).toBe(true);
    expect(
      screen.getByTestId("l1-reg-l2-claim").getAttribute("data-names")
    ).toBe(VOTER);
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

  it("lists three addresses that named this wallet at a time, most voting power first", async () => {
    const M = BigInt(10) ** BigInt(24);
    mocks.sessionSafes = [SAFE.toLowerCase()];
    const namers = Array.from({ length: 30 }, (_, i) => addr(0x10000 + i));
    mocks.registrations.mockResolvedValue(
      namers.map((n) => ({ l2Delegate: n, l1Address: ALICE }))
    );
    chain.votes.set(namers[29]!.toLowerCase(), BigInt(9) * M);
    chain.votes.set(namers[5]!.toLowerCase(), BigInt(7) * M);
    // One of them can't be read: it goes last, and only its row goes without an amount.
    mocks.failVotes = (who) => who.toLowerCase() === namers[0]!.toLowerCase();
    renderPage();
    expect(await status()).toBe("same");
    const rows = () =>
      screen
        .getAllByTestId("l1-reg-source")
        .map((row) => row.getAttribute("data-arbitrum"));
    await waitFor(() =>
      expect(rows()).toEqual([ALICE, namers[29], namers[5], namers[1], SAFE])
    );
    await waitFor(async () =>
      expect((await source(namers[29]!)).textContent).toMatch(/9M ARB$/)
    );
    expect((await source(SAFE)).textContent).toMatch(/5M ARB$/);
    expect(screen.getByTestId("l1-reg-named-by-note").textContent).toBe(
      '"Named this wallet" proves nothing: any Arbitrum One address can name any Ethereum address. Pick one only if you know who runs it.'
    );
    const more = screen.getByTestId("l1-reg-named-by-more");
    expect(more.textContent).toBe("Show more (27 not shown)");
    fireEvent.click(more);
    await waitFor(() => expect(rows()).toHaveLength(8));
    while (screen.queryByTestId("l1-reg-named-by-more"))
      fireEvent.click(screen.getByTestId("l1-reg-named-by-more"));
    await waitFor(() => expect(rows()).toHaveLength(32));
    expect(rows()[30]).toBe(namers[0]);
    await waitFor(async () =>
      expect((await source(namers[1]!)).textContent).toMatch(/5M ARB$/)
    );
    expect((await source(namers[0]!)).textContent).not.toMatch(/ARB/);
  });

  it("keeps the indexer's order of the addresses that named this wallet when their voting power can't be read", async () => {
    const M = BigInt(10) ** BigInt(24);
    const namers = Array.from({ length: 4 }, (_, i) => addr(0x10000 + i));
    mocks.registrations.mockResolvedValue(
      namers.map((n) => ({ l2Delegate: n, l1Address: ALICE }))
    );
    chain.votes.set(namers[3]!.toLowerCase(), BigInt(9) * M);
    mocks.failMulticall = true;
    renderPage();
    expect(await status()).toBe("same");
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("l1-reg-source")
          .map((row) => row.getAttribute("data-arbitrum"))
      ).toEqual([ALICE, ...namers.slice(0, 3)])
    );
  });

  it("says step 2 is optional, and why, until it's done", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    fireEvent.click(await source(SAFE));
    expect(
      (await screen.findByTestId("l1-reg-step2-optional")).textContent
    ).toMatch(
      /Optional: the vote panel does this step for you when Connected wallet first votes on Ethereum/
    );
    expect(screen.getByTestId("l1-reg-step-ethereum").textContent).toMatch(
      /Optional/
    );
    fireEvent.click(screen.getByTestId("l1-reg-step2-optional-why"));
    expect(
      (await screen.findByTestId("l1-reg-step2-optional-why-content"))
        .textContent
    ).toMatch(/no 7-day wait and no snapshot deadline/);
    await act(async () => {
      fireEvent.click(screen.getByTestId("l1-reg-l1-submit"));
    });
    await waitFor(async () => expect(await status()).toBe("paired"));
    expect(screen.queryByTestId("l1-reg-step2-optional")).toBeNull();
  });

  it("says a step's button switches the wallet's network first", async () => {
    // On Arbitrum One, about to do step 2 on Ethereum.
    mocks.walletChainId = 42161;
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    fireEvent.click(await source(SAFE));
    expect(
      (await screen.findByTestId("l1-reg-l1-submit")).parentElement?.textContent
    ).toMatch(
      /Ethereum transaction\. Your wallet switches to Ethereum first\./
    );
  });

  it("an Ethereum wallet picks the Arbitrum One side from a list; its own side is one line", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(screen.getByTestId("l1-reg-delegate").getAttribute("role")).toBe(
      "radiogroup"
    );
    expect(
      screen.getByTestId("l1-reg-l1-voter").getAttribute("role")
    ).toBeNull();
    // The typed address joins the list, picked.
    expect((await source(SAFE)).getAttribute("aria-checked")).toBe("true");
  });

  it("an owner acts for its Safe once another wallet votes with it: the Safe's side is fixed", async () => {
    connect(ALICE);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    // ALICE votes with the Safe's voting power: the list of sources stays.
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(screen.getByTestId("l1-reg-delegate-change")).toBeTruthy();
    // Another wallet votes with it: ALICE sets it up as the Safe's owner.
    await type("l1-reg-l1-voter", VOTER);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    await waitFor(() =>
      expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull()
    );
    expect(screen.getByText("You are 1 of 2 signers")).toBeTruthy();
    expect(await step1Control("l1-reg-safe-prepare")).toBeTruthy();
  });

  it("restores the pair being set up after a wallet switch", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify({ arbitrum: SAFE, ethereum: VOTER })
    );
    connect(VOTER);
    renderPage();
    await status();
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    fireEvent.click(await source(VOTER));
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });
});

describe("Safe approvals", () => {
  async function renderPrepared() {
    const view = renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await type("l1-reg-l1-voter", VOTER);
    const prepare = await step1Control("l1-reg-safe-prepare");
    await act(async () => {
      fireEvent.click(prepare);
    });
    await waitFor(() =>
      expect(screen.getByTestId("safe-tx-hash").textContent).toBe(SAFE_TX_HASH)
    );
    return view;
  }

  const ownerStatus = (owner: Address) =>
    document
      .querySelector(`[data-testid="safe-owner"][data-owner="${owner}"]`)
      ?.getAttribute("data-status");

  it("says it is checking a Safe's owners while they load, not that it can't drive it", async () => {
    let release = () => {};
    mocks.ownersGate = new Promise<void>((r) => (release = r));
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
    renderPage();
    expect(
      await screen.findByTestId("l1-reg-safe-owners-loading")
    ).toBeTruthy();
    expect(screen.queryByText(/can.t drive/)).toBeNull();
    await act(async () => release());
    expect(await step1Control("l1-reg-safe-prepare")).toBeTruthy();
  });

  it("says so when a Safe's owners can't be read, instead of calling it a contract it can't drive", async () => {
    mocks.failOwners = true;
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: VOTER });
    renderPage();
    const error = await screen.findByTestId("l1-reg-safe-owners-error");
    expect(error.textContent).toMatch(
      /^Couldn't read who owns 0x5afe.*: RPC rate limited/i
    );
    expect(screen.queryByText(/can't drive/)).toBeNull();

    mocks.failOwners = false;
    fireEvent.click(within(error).getByText("Try again"));
    expect(await step1Control("l1-reg-safe-prepare")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-safe-owners-error")).toBeNull();
  });

  it("tells a non-owner to connect an owner", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    expect(
      (await screen.findByTestId("l1-reg-switch-arbitrum")).textContent
    ).toMatch(/is a Safe, so connect one of its owners/);
  });

  it("keeps the on-chain approval path alone on the local chains", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    await renderPrepared();
    expect(screen.getByTestId("safe-approvals").textContent).toBe(
      "0 of 2 owners approved"
    );
    expect(screen.getByTestId("safe-approve")).toBeTruthy();
    expect(screen.queryByTestId("safe-service-propose")).toBeNull();
    expect(screen.queryByTestId("safe-service-status")).toBeNull();
    expect(
      (screen.getByTestId("safe-execute") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("shares with the owners using an EIP-712 signature on the L2's domain", async () => {
    let proposed = false;
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        proposed = true;
        return json(201);
      }
      return proposed
        ? json(200, {
            confirmations: [
              { owner: ALICE, signature: ALICE_SIG, signatureType: "EOA" },
            ],
          })
        : json(404, { detail: "Not found." });
    });
    await renderPrepared();

    await waitFor(() =>
      expect(
        screen.getByTestId("safe-service-status").getAttribute("data-proposed")
      ).toBe("false")
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("safe-service-propose"));
    });

    expect(mocks.signTypedDataAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        account: ALICE,
        primaryType: "SafeTx",
        domain: { chainId: 42161, verifyingContract: SAFE },
      })
    );
    const post = mocks.fetch.mock.calls.find(
      ([, init]) => init?.method === "POST"
    )!;
    expect(post[0]).toBe(
      `${SERVICE}/api/v1/safes/${SAFE}/multisig-transactions/`
    );
    expect(JSON.parse(post[1].body)).toMatchObject({
      contractTransactionHash: SAFE_TX_HASH,
      sender: ALICE,
      signature: ALICE_SIG,
      nonce: "3",
    });
    await waitFor(() => expect(ownerStatus(ALICE)).toBe("signed"));
    expect(ownerStatus(BOB)).toBe("pending");
    // Shared and signed by this owner: nothing left for it to sign.
    expect(screen.queryByTestId("safe-service-propose")).toBeNull();
    expect(screen.queryByTestId("safe-service-confirm")).toBeNull();
  });

  it("doesn't count a Safe service confirmation that its owner didn't sign", async () => {
    // Listed as Bob's, signed by Alice.
    mocks.fetch.mockImplementation(async () =>
      json(200, {
        confirmations: [
          { owner: BOB, signature: ALICE_SIG, signatureType: "EOA" },
        ],
      })
    );
    await renderPrepared();
    await waitFor(() =>
      expect(
        screen.getByTestId("safe-service-status").getAttribute("data-proposed")
      ).toBe("true")
    );
    expect(ownerStatus(BOB)).toBe("pending");
    expect(screen.getByTestId("safe-approvals").textContent).toBe(
      "0 of 2 owners approved"
    );
    expect(
      (screen.getByTestId("safe-execute") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("refuses to execute when the Safe's nonce moved after the approvals", async () => {
    mocks.fetch.mockImplementation(async () =>
      json(200, {
        confirmations: [
          { owner: BOB, signature: BOB_SIG, signatureType: "EOA" },
        ],
      })
    );
    await renderPrepared();
    const execute = await waitFor(() => {
      const button = screen.getByTestId("safe-execute") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    // Another transaction executed: same call, next nonce, new hash, no approvals.
    mocks.readSafeTx.mockResolvedValue({
      ...safeState,
      nonce: BigInt(4),
      safeTxHash: `0x${"6b".repeat(32)}`,
    });
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        expect.stringMatching(/nonce changed/),
        expect.anything()
      )
    );
    expect(
      mocks.writeContractAsync.mock.calls.some(
        ([args]) => args.functionName === "execTransaction"
      )
    ).toBe(false);
  });

  it("lets a failed Safe read be tried again", async () => {
    mocks.readSafeTx.mockRejectedValueOnce(new Error("RPC down"));
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await type("l1-reg-l1-voter", VOTER);
    await act(async () => {
      fireEvent.click(await step1Control("l1-reg-safe-prepare"));
    });
    const retry = await waitFor(() => {
      const button = screen.getByTestId(
        "l1-reg-safe-prepare"
      ) as HTMLButtonElement;
      expect(button.textContent).toBe("Try again");
      expect(button.disabled).toBe(false);
      return button;
    });
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() =>
      expect(screen.getByTestId("safe-tx-hash").textContent).toBe(SAFE_TX_HASH)
    );
  });

  it("offers no Share while the Safe service hasn't answered, and falls back to on-chain approval if it fails", async () => {
    let answer: (r: Response) => void = () => {};
    mocks.fetch.mockImplementation(
      () => new Promise<Response>((r) => (answer = r))
    );
    await renderPrepared();
    expect(await screen.findByTestId("safe-service-loading")).toBeTruthy();
    expect(screen.queryByTestId("safe-service-propose")).toBeNull();
    expect(screen.queryByTestId("safe-approve")).toBeNull();

    await act(async () => answer(json(500, { detail: "down" })));
    expect(await screen.findByTestId("safe-service-error")).toBeTruthy();
    expect(screen.queryByTestId("safe-service-propose")).toBeNull();
    expect(screen.getByTestId("safe-approve")).toBeTruthy();
  });

  it("lets another owner confirm, then executes with the merged signatures", async () => {
    const bobOnly = json(200, {
      confirmations: [{ owner: BOB, signature: BOB_SIG, signatureType: "EOA" }],
    });
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? json(201) : bobOnly.clone()
    );
    await renderPrepared();

    // Bob signed off chain and Alice executes: 2 of 2, so Execute is the next step.
    const execute = await waitFor(() => {
      const button = screen.getByTestId("safe-execute") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    expect(ownerStatus(BOB)).toBe("signed");
    await act(async () => {
      fireEvent.click(execute);
    });

    const exec = mocks.writeContractAsync.mock.calls.find(
      ([args]) => args.functionName === "execTransaction"
    )![0];
    expect(exec.args.at(-1)).toBe(
      mergedSignatures(
        safeState,
        [{ owner: BOB, signature: BOB_SIG, kind: "EIP712" }],
        ALICE
      )
    );
  });

  it("executes with the on-chain approvals while the Safe service is down", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    mocks.readSafeTx.mockResolvedValue({ ...safeState, approvedBy: [BOB] });
    await renderPrepared();
    expect(await screen.findByTestId("safe-service-error")).toBeTruthy();
    const execute = screen.getByTestId("safe-execute") as HTMLButtonElement;
    expect(execute.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(execute);
    });

    const exec = mocks.writeContractAsync.mock.calls.find(
      ([args]) => args.functionName === "execTransaction"
    )?.[0];
    expect(exec?.args.at(-1)).toBe(prevalidatedSignatures([BOB], ALICE));
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("links the mined approval after the wallet sped it up", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    await renderPrepared();
    mocks.replaced = "repriced";
    mocks.writeContractAsync.mockResolvedValue(SENT_HASH);
    await act(async () => {
      fireEvent.click(await screen.findByTestId("safe-approve"));
    });
    const href = await waitFor(() =>
      screen
        .getByText(/View transaction/)
        .closest("a")!
        .getAttribute("href")
    );
    expect(href).toContain(REPRICED_HASH);
    expect(href).not.toContain(SENT_HASH);
  });

  it("says the Safe service couldn't be reached when Execute needs signatures only it holds", async () => {
    let up = true;
    mocks.fetch.mockImplementation(async () =>
      up
        ? json(200, {
            confirmations: [
              { owner: BOB, signature: BOB_SIG, signatureType: "EOA" },
            ],
          })
        : json(502, { detail: "Bad gateway" })
    );
    await renderPrepared();
    const execute = await waitFor(() => {
      const button = screen.getByTestId("safe-execute") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    expect(ownerStatus(BOB)).toBe("signed");
    up = false;
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't reach the Safe service to collect the owners' signatures. Try again, or have them approve on chain.",
        expect.anything()
      )
    );
    expect(
      mocks.writeContractAsync.mock.calls.some(
        ([args]) => args.functionName === "execTransaction"
      )
    ).toBe(false);
  });

  it("says the Safe removed its Ethereum address once a removal executes", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    mocks.readSafeTx.mockResolvedValue({ ...safeState, approvedBy: [BOB] });
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.params = new URLSearchParams({
      arbitrum: SAFE,
      ethereum: zeroAddress,
    });
    renderPage();
    fireEvent.click(
      await screen.findByTestId("l1-reg-arbitrum-replace-confirm")
    );
    await act(async () => {
      fireEvent.click(await step1Control("l1-reg-safe-prepare"));
    });
    const execute = await waitFor(() => {
      const button = screen.getByTestId("safe-execute") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "The Safe removed its Ethereum address on Arbitrum One"
      )
    );
  });

  it("doesn't show an approval sent for an earlier Safe transaction under Approve for the new one", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    await renderPrepared();
    const approve = await screen.findByTestId("safe-approve");
    // The Safe's nonce moves while Alice approves: the panel re-reads a new hash.
    const nextHash = `0x${"6b".repeat(32)}` as Hex;
    mocks.readSafeTx.mockResolvedValue({
      ...safeState,
      nonce: BigInt(4),
      safeTxHash: nextHash,
    });
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() =>
      expect(screen.getByTestId("safe-tx-hash").textContent).toBe(nextHash)
    );
    expect(await screen.findByTestId("safe-approve")).toBeTruthy();
    expect(screen.queryByText(/View transaction/)).toBeNull();
  });

  it("keeps the Safe transaction open when the wallet replaced the execution with a different one", async () => {
    mocks.fetch.mockImplementation(async () => json(500, { detail: "down" }));
    mocks.readSafeTx.mockResolvedValue({ ...safeState, approvedBy: [BOB] });
    mocks.replaced = "replaced";
    await renderPrepared();
    const execute = await waitFor(() => {
      const button = screen.getByTestId("safe-execute") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The transaction was replaced in your wallet by a different one.",
        expect.anything()
      )
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByTestId("l1-reg-safe")).toBeTruthy();
    expect(
      (screen.getByTestId("safe-execute") as HTMLButtonElement).disabled
    ).toBe(false);
  });
});
