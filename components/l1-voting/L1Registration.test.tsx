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
import { type Address, getAddress, type Hex, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";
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
}));

vi.mock("@/env", () => ({ env: {} }));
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
  useEnsureChain: () => ({ ensure: async () => {}, isWrongNetwork: false }),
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
          if (mocks.failClaimed?.(args![0]!))
            throw new Error("RPC rate limited");
          const map =
            address.toLowerCase() === L1_MAPPING.toLowerCase()
              ? chain.l1
              : chain.l2;
          return map.get(args![0]!.toLowerCase()) ?? zeroAddress;
        }
        if (functionName === "getOwners") {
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
  chain.l1.clear();
  chain.l2.clear();
  chain.code.clear();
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queryRegElement("whose")).toBeNull();
    expect(queryRegElement("find-safes")).toBeNull();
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
      expect(safe.textContent).toMatch(/Named this wallet.*5M ARB$/)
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
      new RegExp(`Next: connect ${VOTER} on Ethereum\\.`, "i")
    );
    // The pair is kept for the switch to the Ethereum wallet.
    expect(
      JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!)
    ).toEqual({ arbitrum: ALICE, ethereum: VOTER });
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
});
