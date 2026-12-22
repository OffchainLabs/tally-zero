// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import type { LaterVote } from "@/lib/l1-voting/later-vote";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type Address,
  getAddress,
  type Hex,
  keccak256,
  toHex,
  zeroAddress,
} from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVotePanel } from "./vote/use-vote-panel";

import { L1VotePanel } from "./L1VotePanel";
import { voteHistory } from "./vote/use-vote-runner";
const voteElement = (id: string) => screen.getByTestId(`l1-vote-${id}`);
const findVoteElement = (id: string) => screen.findByTestId(`l1-vote-${id}`);
const queryVoteElement = (id: string) => screen.queryByTestId(`l1-vote-${id}`);
const voteText = (id: string) => voteElement(id).textContent;
const findVoteText = async (id: string) =>
  (await findVoteElement(id)).textContent;

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
const ASSERTION = keccak256(toHex("assertion")) as Hex;
const PROPOSAL_ID = "7";
const POWER = BigInt(1000) * BigInt(10) ** BigInt(18);

const deployment = {
  governor: addr(1),
  stateMirror: addr(3),
  l1DelegateMapping: addr(4),
  l2DelegateMapping: addr(8),
  multicall3: addr(5),
  excludeAddress: addr(6),
  l1ChainId: 1,
  l2ChainId: 42161,
  l2Token: addr(7),
} as PinnedDeployment;

const mocks = vi.hoisted(() => ({
  account: { address: undefined as string | undefined, isConnected: false },
  sendTransactionAsync: vi.fn(),
  signTypedDataAsync: vi.fn(),
  recover: vi.fn(),
  wrongNetwork: false,
  writeContractAsync: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
  getTransactionReceipt: vi.fn(),
  readContract: vi.fn(),
  readLaterVote: vi.fn(),
  readCurrentVotes: vi.fn(),
  registrations: vi.fn(),
  l2Claimed: vi.fn(),
  l2Code: vi.fn(),
  l1Code: vi.fn(),
  l2Multicall: vi.fn(),
  openSettings: vi.fn(),
  ensure: vi.fn(async () => {}),
  l2Rpc: "https://arb.example",
  l2ChainId: 42161 as number | Promise<number>,
  env: {} as Record<string, string | undefined>,
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({
    ensure: mocks.ensure,
    isWrongNetwork: mocks.wrongNetwork,
  }),
}));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => ({ l2Rpc: mocks.l2Rpc, isHydrated: true }),
}));
vi.mock("@/context/SettingsSheetContext", () => ({
  useSettingsSheet: () => ({ openSettings: mocks.openSettings }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/l1-voting/later-vote", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/later-vote")>()),
  readLaterVote: mocks.readLaterVote,
  readCurrentVotes: mocks.readCurrentVotes,
}));
vi.mock("@/hooks/use-profile-name", () => ({
  useProfileName: () => null,
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: { registrations: mocks.registrations },
}));
vi.mock("viem", async (importActual) => ({
  ...(await importActual<typeof import("viem")>()),
  recoverTypedDataAddress: mocks.recover,
  createPublicClient: () => ({
    uid: mocks.l2Rpc,
    getChainId: async () => mocks.l2ChainId,
    getBlock: async () => ({ timestamp: BigInt(1_764_000_000) }),
    readContract: ({ args }: { args: [string] }) => mocks.l2Claimed(args[0]),
    getCode: ({ address }: { address: Address }) => mocks.l2Code(address),
    multicall: (args: unknown) => mocks.l2Multicall(args),
  }),
}));
// Wagmi keeps the public client stable across ordinary renders.
const l1Client = {
  waitForTransactionReceipt: mocks.waitForTransactionReceipt,
  getTransactionReceipt: mocks.getTransactionReceipt,
  readContract: mocks.readContract,
  getCode: mocks.l1Code,
};
vi.mock("wagmi", () => ({
  useAccount: () => mocks.account,
  usePublicClient: () => l1Client,
  useSendTransaction: () => ({
    sendTransactionAsync: mocks.sendTransactionAsync,
  }),
  useConfig: () => ({}),
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
}));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ ...mocks.account, chainId: 1 }),
  getWalletClient: async () => ({ signTypedData: mocks.signTypedDataAsync }),
}));
function renderPanel(props: Partial<Parameters<typeof L1VotePanel>[0]> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const element = () => (
    <L1VotePanel
      proposalId={PROPOSAL_ID}
      governorAddress={deployment.governor}
      deployment={deployment}
      blockedReason={null}
      {...props}
    />
  );
  const view = render(element(), { wrapper });
  return { ...view, rerenderPanel: () => view.rerender(element()) };
}

function connect(address: Address | undefined) {
  mocks.account = { address, isConnected: !!address };
}

async function voteWhenReady() {
  const button = (await findVoteElement("submit")) as HTMLButtonElement;
  // A signing link waits for the delegate to tick that the voter is theirs.
  const check = queryVoteElement(
    "authorize-confirm"
  ) as HTMLInputElement | null;
  if (check && !check.checked) fireEvent.click(check);
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  voteHistory.clear();
  mocks.registrations.mockResolvedValue([]);
  mocks.l2Claimed.mockResolvedValue(
    "0x0000000000000000000000000000000000000000"
  );
  mocks.l2Code.mockResolvedValue("0x");
  mocks.l1Code.mockResolvedValue("0x");
  connect(VOTER);
  mocks.l2Rpc = "https://arb.example";
  mocks.l2ChainId = deployment.l2ChainId;
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.readLaterVote.mockResolvedValue({
    status: "ready",
    assertionHash: ASSERTION,
    snapshotBlock: BigInt(0),
    head: BigInt(1),
    proofCalls: [],
    signer: null,
    l1Claim: null,
    votesProven: true,
    addressProven: true,
    l2Block: BigInt(50),
    votingPower: BigInt(100),
  } satisfies LaterVote);
  mocks.writeContractAsync.mockResolvedValue(ASSERTION);
  mocks.waitForTransactionReceipt.mockResolvedValue({
    transactionHash: ASSERTION,
    status: "success",
    blockNumber: BigInt(2),
  });
});
afterEach(cleanup);

it("only asks for the vote once everything else is on chain", async () => {
  renderPanel();
  await waitFor(() => expect(voteText("count")).toBe("1 transaction"));
  await voteWhenReady();
  await findVoteElement("done");
  expect(mocks.sendTransactionAsync).not.toHaveBeenCalled();
  expect(mocks.signTypedDataAsync).not.toHaveBeenCalled();
  expect(mocks.writeContractAsync).toHaveBeenCalledTimes(1);
});

it("waits for a verified Arbitrum chain before reading the vote", async () => {
  const check = Promise.withResolvers<number>();
  mocks.l2ChainId = check.promise;
  renderPanel();
  await findVoteElement("loading");
  check.reject(new Error("offline"));
  const error = await findVoteElement("chain-error");
  expect(mocks.readLaterVote).not.toHaveBeenCalled();
  mocks.l2ChainId = deployment.l2ChainId;
  fireEvent.click(within(error).getByRole("button"));
  await findVoteElement("submit");
});

it("disables voting when the Arbitrum RPC serves another chain", async () => {
  mocks.l2ChainId = 421614;
  renderPanel();
  expect(await findVoteText("stopped")).toBe(
    "The Arbitrum RPC this site reads from serves chain 421614, not Arbitrum One (chain 42161), so voting is disabled."
  );
  expect(queryVoteElement("blocked")).toBeNull();
  expect(queryVoteElement("submit")).toBeNull();
});
it("recovers a wallet hash returned after the remount saw the vote", async () => {
  const wallet = Promise.withResolvers<Hex>();
  mocks.writeContractAsync.mockReturnValueOnce(wallet.promise);
  const view = renderPanel();
  fireEvent.click(await findVoteElement("support-against"));
  await voteWhenReady();
  await waitFor(() => expect(mocks.writeContractAsync).toHaveBeenCalledOnce());
  view.unmount();

  const hash = ASSERTION;
  mocks.readLaterVote.mockResolvedValue({
    status: "blocked",
    blocker: { code: "ALREADY_VOTED" },
    head: BigInt(2),
  });
  mocks.getTransactionReceipt.mockResolvedValueOnce({
    status: "success",
    transactionHash: hash,
    blockNumber: BigInt(2),
  });
  renderPanel();
  await findVoteElement("blocked");
  wallet.resolve(hash);
  expect(await findVoteText("done")).toContain("Your Against vote is recorded");
  expect(mocks.writeContractAsync).toHaveBeenCalledOnce();
});

it("keeps wallet requests disabled while a new RPC is unverified", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const check = Promise.withResolvers<number>();
  mocks.account = { address: VOTER, isConnected: true };
  mocks.l1Code.mockResolvedValue("0x");
  mocks.readContract.mockResolvedValue(zeroAddress);
  mocks.registrations.mockResolvedValue([]);
  mocks.l2ChainId = check.promise;
  const { result } = renderHook(
    () =>
      useVotePanel({
        proposalId: PROPOSAL_ID,
        governorAddress: deployment.governor,
        deployment,
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  await waitFor(() => expect(result.current.code.isSuccess).toBe(true));
  await act(() => result.current.runner.runVote(vi.fn()));
  check.resolve(421614);
  await waitFor(() => expect(result.current.stopReason).toContain("421614"));
  expect(mocks.readLaterVote).not.toHaveBeenCalled();
  expect(mocks.ensure).not.toHaveBeenCalled();
});
