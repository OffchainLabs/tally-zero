// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
  /** Voting power on Arbitrum One; 5M ARB for any address not set. */
  votes: new Map<string, bigint>(),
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
  /** DelegateMapping.claimed reads so far; failClaimed(n) makes the nth one (from 0) reject. */
  claimedReads: 0,
  failClaimed: null as ((n: number) => boolean) | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  /** While set, Safe.getOwners waits for it. */
  ownersGate: null as Promise<void> | null,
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
vi.mock("@/lib/delegate-cache", () => ({
  useAddressDisplayRecord: () => undefined,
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
  usePublicClient: () => ({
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
        if (mocks.failClaimed?.(mocks.claimedReads++))
          throw new Error("RPC rate limited");
        const map =
          address.toLowerCase() === L1_MAPPING.toLowerCase()
            ? chain.l1
            : chain.l2;
        return map.get(args![0]!.toLowerCase()) ?? zeroAddress;
      }
      if (functionName === "getOwners") {
        if (mocks.ownersGate) await mocks.ownersGate;
        return chain.owners.get(address.toLowerCase()) ?? [];
      }
      if (functionName === "l2TokenAddress") return TOKEN;
      if (functionName === "getVotes")
        return (
          chain.votes.get(args![0]!.toLowerCase()) ??
          BigInt(5) * BigInt(10) ** BigInt(24)
        );
      throw new Error(`unexpected read ${functionName}`);
    },
    waitForTransactionReceipt: async ({
      onReplaced,
    }: {
      onReplaced?: (r: { reason: string; transactionReceipt: object }) => void;
    }) => {
      const receipt = { status: "success" };
      if (mocks.replaced)
        onReplaced?.({ reason: mocks.replaced, transactionReceipt: receipt });
      return receipt;
    },
  }),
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
 * Choose a side's address the way a user does: open its input (Change, or one of the two
 * "voting with other addresses" choices on a same-address wallet), type, Continue.
 */
async function type(testId: string, value: string) {
  const input = () => screen.queryByTestId(`${testId}-input`);
  const opener = () =>
    screen.queryByTestId(`${testId}-change`) ??
    screen.queryByTestId(
      testId === "l1-reg-delegate"
        ? "l1-reg-votes-elsewhere"
        : "l1-reg-vote-elsewhere"
    );
  // The page works out which side this wallet is on (a Safe's owners load first).
  await waitFor(() => expect(input() ?? opener()).toBeTruthy());
  if (!input()) fireEvent.click(opener()!);
  fireEvent.change(input()!, { target: { value } });
  fireEvent.click(screen.getByTestId(`${testId}-continue`));
}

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
  mocks.ownersGate = null;
  mocks.walletChainId = null;
  mocks.replaced = null;
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  chain.l1.clear();
  chain.l2.clear();
  chain.code.clear();
  chain.owners.clear();
  chain.votes.clear();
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

  it("tells an EOA voting from its own address there's nothing to do", async () => {
    renderPage();
    expect(await status()).toBe("same");
    expect(screen.getByTestId("l1-reg-status-detail").textContent).toMatch(
      /nothing to set up/
    );
    expect(screen.queryByTestId("l1-reg-step-arbitrum")).toBeNull();
    expect(screen.queryByTestId("l1-reg-step-ethereum")).toBeNull();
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
    expect(await screen.findByTestId("l1-reg-l1-voter-input")).toBeTruthy();
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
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

  it("offers the Safe that named this Ethereum wallet, then finishes the pairing on Ethereum", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    const pick = await screen.findByTestId("l1-reg-use-suggested");
    expect(pick.getAttribute("data-arbitrum")).toBe(SAFE);
    fireEvent.click(pick);

    expect(await status()).toBe("half");
    // The Safe's side is done; only this wallet's side is left.
    expect(
      screen.getByTestId("l1-reg-step-arbitrum").getAttribute("data-state")
    ).toBe("done");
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
      })
    );
    await waitFor(async () => expect(await status()).toBe("paired"));
    expect(screen.getByTestId("l1-reg-l1-done")).toBeTruthy();
  });

  it("walks an EOA through naming a separate Ethereum address, then says which wallet does step 2", async () => {
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    const submit = await screen.findByTestId("l1-reg-l2-submit");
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
      fireEvent.click(await screen.findByTestId("l1-reg-l2-submit"));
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

  it("doesn't count step 1 as done when the wallet cancelled the transaction", async () => {
    // The cancel mines a transfer in its place, so the claim never lands.
    mocks.replaced = "cancelled";
    mocks.writeContractAsync.mockResolvedValue(`0x${"cd".repeat(32)}`);
    renderPage();
    await status();
    await type("l1-reg-l1-voter", VOTER);
    await act(async () => {
      fireEvent.click(await screen.findByTestId("l1-reg-l2-submit"));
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
    expect(screen.getByTestId("l1-reg-status-detail").textContent).toMatch(
      new RegExp(`on Arbitrum One 0x\\S+ names ${OTHER}`, "i")
    );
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
    const detail = screen.getByTestId("l1-reg-status-detail").textContent;
    // The connected wallet reads as a pill, not its address.
    expect(detail).toMatch(/signs for Connected wallet on each proposal/);
    expect(detail).toMatch(/Do step 1 on Arbitrum One to stop needing that/);
    expect(detail).not.toMatch(/won't count/);
    expect(screen.getByTestId("l1-reg-step-arbitrum")).toBeTruthy();
  });

  it("keeps a working pairing read-only until the owner confirms a change", async () => {
    connect(VOTER);
    chain.l1.set(VOTER.toLowerCase(), SAFE);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    renderPage();
    expect(await status()).toBe("paired");
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(
      screen.getByTestId("l1-reg-step-ethereum").getAttribute("data-state")
    ).toBe("done");

    fireEvent.click(screen.getByTestId("l1-reg-change"));
    expect(screen.getByTestId("l1-reg-change-warning").textContent).toMatch(
      /Proposals already open keep the old one/
    );
    fireEvent.click(screen.getByTestId("l1-reg-change-confirm"));
    // Only the other side can change: this wallet is the Ethereum side.
    expect(screen.getByTestId("l1-reg-delegate-change")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-l1-voter-change")).toBeNull();
  });

  it("goes back to read-only and drops the draft once a change finished by step 1 is paired", async () => {
    // ALICE is paired with VOTER; OTHER already names ALICE on Ethereum.
    chain.l2.set(ALICE.toLowerCase(), VOTER);
    chain.l1.set(VOTER.toLowerCase(), ALICE);
    chain.l1.set(OTHER.toLowerCase(), ALICE);
    renderPage();
    expect(await status()).toBe("paired");
    fireEvent.click(screen.getByTestId("l1-reg-change"));
    fireEvent.click(screen.getByTestId("l1-reg-change-confirm"));
    await type("l1-reg-l1-voter", OTHER);
    expect(await status()).toBe("broken");
    expect(
      sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)
    ).not.toBeNull();
    fireEvent.click(
      await screen.findByTestId("l1-reg-arbitrum-replace-confirm")
    );
    fireEvent.click(await screen.findByTestId("l1-reg-l2-submit"));
    await waitFor(async () => expect(await status()).toBe("paired"));
    expect(screen.getByTestId("l1-reg-delegate").tagName).not.toBe("INPUT");
    expect(screen.getByTestId("l1-reg-change")).toBeTruthy();
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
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
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(chain.l2.get(ALICE.toLowerCase())).toBe(OTHER));
  });

  it("holds a Safe's step 1 behind the same confirm when it replaces the Safe's claim", async () => {
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.params = new URLSearchParams({ arbitrum: SAFE, ethereum: OTHER });
    renderPage();
    await screen.findByTestId("l1-reg-arbitrum-replaces");
    expect(screen.queryByTestId("l1-reg-safe-prepare")).toBeNull();
    fireEvent.click(screen.getByTestId("l1-reg-arbitrum-replace-confirm"));
    expect(await screen.findByTestId("l1-reg-safe-prepare")).toBeTruthy();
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

  it("says the Ethereum address was removed once the removal mines", async () => {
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
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Removed on Arbitrum One")
    );
    expect(chain.l2.get(ALICE.toLowerCase())).toBe(zeroAddress);
  });

  it("starts on Arbitrum One: step 2 has no button until step 1 is done", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", ALICE);
    expect(
      (await screen.findByTestId("l1-reg-step2-waits")).textContent
    ).toMatch(/Available after step 1/);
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
    ).toEqual({ arbitrum: SAFE, ethereum: VOTER });
    expect(mocks.replace).toHaveBeenCalledWith("/delegates/l1-registration", {
      scroll: false,
    });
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
    expect(screen.queryByTestId("l1-reg-start-over")).toBeNull();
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
    expect(screen.queryByTestId("l1-reg-start-over")).toBeNull();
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
    expect(screen.queryByTestId("l1-reg-start-over")).toBeNull();
    fireEvent.click(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    );
    await waitFor(() => expect(shown("l1-reg-delegate")).toBe(SAFE));
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(await status()).toBe("half");
  });

  it("a Safe owner picks whose votes to pair: its own or the Safe's", async () => {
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
    await waitFor(() => expect(own.textContent).toMatch(/601M ARB/));
    expect(own.textContent).toMatch(/Connected wallet/);
    expect(safe.textContent).toMatch(/Safe · you own it.*5M ARB/);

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

  it("warns a wallet with votes of its own that naming a Safe on Ethereum swaps them for the Safe's", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(
      ALICE.toLowerCase(),
      BigInt(601) * BigInt(10) ** BigInt(24)
    );
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    fireEvent.click(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    );
    const note = await screen.findByTestId("l1-reg-own-votes");
    expect(screen.getByTestId("l1-reg-step-ethereum").contains(note)).toBe(
      true
    );
    expect(note.textContent).toMatch(
      /Connected wallet has 601M ARB of voting power of its own on Arbitrum One\. On Ethereum an address votes with one Arbitrum One address's votes, so once it names 0x5afe.*there, it votes with 0x5afe.*'s votes instead of its own\./i
    );
  });

  it("doesn't warn about own votes when the wallet has none", async () => {
    mocks.sessionSafes = [SAFE.toLowerCase()];
    chain.votes.set(ALICE.toLowerCase(), BigInt(0));
    chain.l2.set(SAFE.toLowerCase(), ALICE);
    renderPage();
    fireEvent.click(
      await screen.findByTestId(`l1-reg-whose-${SAFE.toLowerCase()}`)
    );
    await screen.findByTestId("l1-reg-l1-submit");
    expect(screen.queryByTestId("l1-reg-own-votes")).toBeNull();
  });

  it("connected as a Safe that names nobody, leaves the Ethereum side empty", async () => {
    connect(SAFE);
    renderPage();
    // The Ethereum side opens for choosing; the Safe's own side is fixed.
    await screen.findByTestId("l1-reg-l1-voter-input");
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(screen.queryByTestId("l1-reg-status")).toBeNull();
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

  it("a same-address wallet changes nothing until it picks a way to vote with other addresses", async () => {
    connect(VOTER);
    renderPage();
    expect(await status()).toBe("same");
    // Nothing to type into, and both sides are this wallet.
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(screen.queryByTestId("l1-reg-l1-voter-change")).toBeNull();
    expect(screen.queryByTestId("l1-reg-steps")).toBeNull();

    fireEvent.click(screen.getByTestId("l1-reg-vote-elsewhere"));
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
    expect(wait.textContent).toMatch(
      /For a proposal that's already up, do this within 3 days of its creation, or it won't count for that proposal\./
    );
    expect(
      wait.querySelector('[data-testid="l1-reg-how-ethereum-reads"]')
    ).not.toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId("l1-reg-l2-submit"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("l1-reg-l2-claim").textContent).toBe("Done.")
    );
    expect(screen.queryByTestId("l1-reg-step1-wait")).toBeNull();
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

  it("says step 2 is optional, and why, until it's done", async () => {
    connect(VOTER);
    chain.l2.set(SAFE.toLowerCase(), VOTER);
    mocks.registrations.mockResolvedValue([
      { l2Delegate: SAFE.toLowerCase(), l1Address: VOTER.toLowerCase() },
    ]);
    renderPage();
    fireEvent.click(await screen.findByTestId("l1-reg-use-suggested"));
    expect(
      (await screen.findByTestId("l1-reg-step2-optional")).textContent
    ).toMatch(
      /Optional: the vote panel does this step for you when Connected wallet first votes/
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
    fireEvent.click(await screen.findByTestId("l1-reg-use-suggested"));
    expect(
      (await screen.findByTestId("l1-reg-l1-submit")).parentElement?.textContent
    ).toMatch(
      /Ethereum transaction\. Your wallet switches to Ethereum first\./
    );
  });

  it("an Ethereum wallet's own side is fixed; it chooses the Arbitrum One side", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    expect(shown("l1-reg-delegate")).toBe(SAFE);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(screen.getByTestId("l1-reg-delegate-change")).toBeTruthy();
    expect(screen.queryByTestId("l1-reg-l1-voter-change")).toBeNull();
  });

  it("an owner acts for its Safe: the Safe's side is fixed, the Ethereum side can change", async () => {
    connect(ALICE);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await screen.findByTestId("l1-reg-l1-voter-change");
    expect(screen.queryByTestId("l1-reg-delegate-change")).toBeNull();
    expect(screen.getByText(/You own this Safe/)).toBeTruthy();
    await type("l1-reg-l1-voter", VOTER);
    expect(shown("l1-reg-l1-voter")).toBe(VOTER);
    expect(await screen.findByTestId("l1-reg-safe-prepare")).toBeTruthy();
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
    fireEvent.click(screen.getByTestId("l1-reg-start-over"));
    expect(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)).toBeNull();
  });
});

describe("Safe approvals", () => {
  async function renderPrepared() {
    const view = renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    await type("l1-reg-l1-voter", VOTER);
    const prepare = await screen.findByTestId("l1-reg-safe-prepare");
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
    expect(await screen.findByTestId("l1-reg-safe-prepare")).toBeTruthy();
  });

  it("offers a non-owner the Safe itself or an owner wallet", async () => {
    connect(VOTER);
    renderPage();
    await status();
    await type("l1-reg-delegate", SAFE);
    expect(
      (await screen.findByTestId("l1-reg-switch-arbitrum")).textContent
    ).toMatch(/as your wallet or use one of its owners/);
  });

  it("sends a pairing from the connected Safe", async () => {
    connect(SAFE);
    renderPage();
    await type("l1-reg-l1-voter", VOTER);
    await act(async () => {
      fireEvent.click(await screen.findByTestId("l1-reg-l2-submit"));
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L2_MAPPING,
        functionName: "claim",
        args: [VOTER],
      })
    );
    expect(screen.queryByTestId("l1-reg-safe-prepare")).toBeNull();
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
      fireEvent.click(await screen.findByTestId("l1-reg-safe-prepare"));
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
      fireEvent.click(await screen.findByTestId("l1-reg-safe-prepare"));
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
