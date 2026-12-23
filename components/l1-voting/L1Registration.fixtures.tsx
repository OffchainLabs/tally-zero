import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
import { afterEach, beforeEach, expect, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";
import { SAFE_ABI } from "@/lib/l1-voting/safe";

import { L1Registration } from "./L1Registration";

/**
 * The page runs against mocked wagmi hooks over a small fake of both chains: who each address
 * names in the two DelegateMappings, account code, and Safe owners. A mined claim updates the fake,
 * so the next read shows it.
 */

export const regElement = (id: string) => screen.getByTestId(`l1-reg-${id}`);
export const findRegElement = (id: string) =>
  screen.findByTestId(`l1-reg-${id}`);
export const queryRegElement = (id: string) =>
  screen.queryByTestId(`l1-reg-${id}`);
export const regText = (id: string) => regElement(id).textContent;
export const findRegText = async (id: string) =>
  (await findRegElement(id)).textContent;

export const stepState = (chain: "arbitrum" | "ethereum") =>
  regElement(`step-${chain}`).getAttribute("data-state");

export const addr = (n: number) =>
  getAddress(`0x${n.toString(16).padStart(40, "0")}`);
export const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
// The Safe's owners.
export const ALICE = addr(0xa1);
export const BOB = addr(0xb0);
export const VOTER = addr(0xe1);
export const OTHER = addr(0xe2);
export const L1_MAPPING = addr(0xd0e11);
export const L2_MAPPING = addr(0xd0e12);
const TOKEN = addr(0x70);
/** What Safe{Wallet} answers a transaction with: its queue's hash, not a transaction. */
export const SAFE_TX_HASH = `0x${"5a".repeat(32)}` as Hex;
/** The hash the wallet sends, and the hash mined after a speed-up. */
export const SENT_HASH = `0x${"cd".repeat(32)}` as Hex;
export const REPRICED_HASH = `0x${"ef".repeat(32)}` as Hex;

export const chain = {
  /** Arbitrum One DelegateMapping: Arbitrum address -> Ethereum address. */
  l2: new Map<string, Address | Promise<Address>>(),
  /** Ethereum DelegateMapping: Ethereum address -> Arbitrum address. */
  l1: new Map<string, Address | Promise<Address>>(),
  code: new Map<string, Hex>(),
  /** Account code on Ethereum, for an address whose code there isn't its code on Arbitrum One. */
  ethereumCode: new Map<string, Hex>(),
  owners: new Map<string, Address[]>(),
  /** A Safe's owners on Ethereum, for a Safe whose owners there aren't its owners on Arbitrum One. */
  ethereumOwners: new Map<string, Address[]>(),
  /** Voting power on Arbitrum One; 5M ARB for any address not set. */
  votes: new Map<string, bigint>(),
  /** ARB balances on Arbitrum One; none for any address not set. */
  balances: new Map<string, bigint>(),
  /** ARB delegate of each holder; nobody for any address not set. */
  delegatesTo: new Map<string, Address>(),
};

type EthCall = { params?: { data?: Hex }[] };

const mocks = vi.hoisted(() => ({
  ethereumDown: false,
  ensure: vi.fn(),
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
   * While set, a Safe's reads on an address with no owners entry go through a real viem client,
   * whose eth_call answers with this, so the page sees viem's own errors.
   */
  ownersCall: null as null | ((request: EthCall) => Promise<unknown>),
  /** The chain the connected wallet is on. Unset, it's on whichever chain a step needs. */
  walletChainId: null as number | null,
}));

export { mocks };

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
  useL1VotingDeployment: () => ({
    data: {
      l1DelegateMapping: L1_MAPPING,
      l2DelegateMapping: L2_MAPPING,
      l2Token: TOKEN,
    },
    isPending: false,
  }),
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
        if (functionName === "getOwners" || functionName === "getThreshold") {
          const call = mocks.ownersCall;
          const owners =
            (chainId === 1
              ? chain.ethereumOwners.get(address.toLowerCase())
              : undefined) ?? chain.owners.get(address.toLowerCase());
          if (call && !owners)
            return createPublicClient({
              transport: custom({ request: call }, { retryCount: 0 }),
            }).readContract({
              address: address as Address,
              abi: SAFE_ABI,
              functionName,
            });
          return functionName === "getOwners" ? (owners ?? []) : BigInt(1);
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
          blockNumber: BigInt(2),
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

export function connect(address: Address) {
  mocks.account.address = address;
}

export const MILLION_ARB = BigInt(10) ** BigInt(24);

export const savedPair = () =>
  JSON.parse(sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT)!);

export function suggestSources(voter: Address, ...sources: Address[]) {
  mocks.registrations.mockResolvedValue(
    sources.map((source) => ({
      l2Delegate: source.toLowerCase(),
      l1Address: voter.toLowerCase(),
    }))
  );
}

export function savePair(arbitrum: Address, ethereum: Address) {
  sessionStorage.setItem(
    STORAGE_KEYS.L1_PAIRING_DRAFT,
    JSON.stringify({ arbitrum, ethereum })
  );
}

export function expectClaim(
  address: Address,
  target: Address,
  chainId: number
) {
  expect(mocks.writeContractAsync).toHaveBeenCalledWith(
    expect.objectContaining({
      address,
      functionName: "claim",
      args: [target],
      chainId,
    })
  );
}

export async function clickAction(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

export function renderPage(link?: Record<string, string>) {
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

/** The page again in the same tab, without a link: after a reload, or with another wallet. */
export function reopen(address?: Address) {
  cleanup();
  mocks.params = new URLSearchParams();
  if (address) connect(address);
  return renderPage();
}

/**
 * A step 1 control (the send button or the Safe panel's first button), once step 1's check that
 * the Ethereum address is the user's is ticked, where step 1 asks for it.
 */
export async function step1Control(testId: string) {
  await waitFor(() =>
    expect(
      queryRegElement("handover-confirm") ?? screen.queryByTestId(testId)
    ).toBeTruthy()
  );
  const check = queryRegElement("handover-confirm") as HTMLInputElement | null;
  if (check && !check.checked) fireEvent.click(check);
  return screen.findByTestId(testId);
}

export async function submitArbitrumClaim() {
  renderPage();
  await status();
  await type("l1-reg-l1-voter", VOTER);
  await clickAction(await step1Control("l1-reg-l2-submit"));
}

export async function status() {
  return (await findRegElement("status")).getAttribute("data-status");
}

/** The address a side shows (not while it's being chosen). */
export function shown(testId: string) {
  return screen.getByTestId(testId).getAttribute("data-value");
}

export function expectPair(arbitrum: string, ethereum: string) {
  expect(shown("l1-reg-delegate")).toBe(arbitrum);
  expect(shown("l1-reg-l1-voter")).toBe(ethereum);
}

export function expectSteps(arbitrum: string, ethereum: string) {
  expect(stepState("arbitrum")).toBe(arbitrum);
  expect(stepState("ethereum")).toBe(ethereum);
}

export async function openAdvanced() {
  const button = await findRegElement("advanced");
  if (button.getAttribute("aria-expanded") === "false") fireEvent.click(button);
}

/**
 * Choose a side's address the way a user does: open its input ("Change", or "Another … address"
 * in a list), type, Continue.
 */
export async function type(testId: string, value: string) {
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
export async function source(arbitrum: Address) {
  await openAdvanced();
  return waitFor(() => {
    const row = document.querySelector<HTMLElement>(
      `[data-testid="l1-reg-source"][data-arbitrum="${arbitrum}"]`
    );
    expect(row).toBeTruthy();
    return row!;
  });
}

/** The rows of the "Voting wallet" list, by the Ethereum address each picks ("" for none). */
export function voters() {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-testid="l1-reg-voter"]'),
  ].map((row) => ({
    ethereum: row.getAttribute("data-ethereum"),
    checked: row.getAttribute("aria-checked") === "true",
    text: row.textContent,
  }));
}

export const todayText = () => regText("today");
export const afterTiles = () =>
  [regText("after-arbitrum"), regText("after-ethereum")] as const;
export const barParts = () =>
  [...regElement("power-bar").querySelectorAll<HTMLElement>("[data-part]")].map(
    (p) => [p.dataset.part, p.title]
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ethereumDown = false;
  mocks.ensure.mockReset().mockResolvedValue(undefined);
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
  chain.ethereumOwners.clear();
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
