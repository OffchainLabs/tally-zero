// @vitest-environment jsdom
import type { PinnedDeployment } from "@/lib/l1-voting/deployment";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type Address, getAddress, zeroAddress } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import { useVotePanel } from "./vote/use-vote-panel";

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VOTER = addr(0xa1);
const PROPOSAL_ID = "7";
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
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({
    ensure: mocks.ensure,
    isWrongNetwork: mocks.wrongNetwork,
  }),
}));
vi.mock("@/hooks/use-rpc-settings", () => ({
  useRpcSettings: () => ({ l2Rpc: mocks.l2Rpc, isHydrated: true }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/l1-voting/later-vote", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/later-vote")>()),
  readLaterVote: mocks.readLaterVote,
  readCurrentVotes: mocks.readCurrentVotes,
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
afterEach(cleanup);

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
