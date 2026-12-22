// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { toHex, zeroAddress as voter, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimReceipt } from "./claim-receipt";
import { claimKey } from "./pending-step";
import { useVoteRunner } from "./use-vote-runner";

vi.mock("sonner");
vi.mock("wagmi", () => ({
  useAccount: () => ({ connector, isConnected }),
  useSendTransaction: () => ({ sendTransactionAsync: send }),
  useWriteContract: () => ({ writeContractAsync: vote }),
  useConfig: () => ({}),
}));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ connector, chainId, address: first, isConnected }),
  getWalletClient: () => walletClient(),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({ ensure: vi.fn() }),
}));

type Options = Parameters<typeof useVoteRunner>[0];
const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
const first = signer.address;
const other = toHex(2, { size: 20 });
const hash = toHex(1, { size: 32 });
const head = BigInt(1);
const newer = BigInt(2);
const receipt = { transactionHash: hash, status: "success", blockNumber: head };
const assertionHash = zeroHash;
const ready = { status: "ready", head, assertionHash, proofCalls: [] };
const address = { functionName: "proveL1Address", args: [zeroHash, first, []] };
const proof = { ...ready, proofCalls: [address] };
const claim = { ...ready, l1Claim: { replaces: null } };
const changed = { ...ready, head: newer, l1Claim: { replaces: other } };
const blocker = { code: "ALREADY_VOTED" } as const;
const counted = { status: "blocked", head: newer, blocker } as const;
const send = vi.fn(async () => hash);
const vote = vi.fn(async () => hash);
const sign = vi.fn(signer.signTypedData);
const walletClient = vi.fn(async () => ({ signTypedData: sign }));
const consent = vi.fn(async () => true);
const [lookup, refreshClaim, read, wait] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
const rpc = { waitForTransactionReceipt: wait, getTransactionReceipt: lookup };
const client = () => ({ ...rpc }) as unknown as Options["l1"];
const offline = Error("offline");
let chainId = 0;
let isConnected = true;
let connector: { uid: string; getChainId: () => Promise<number> };
beforeEach(() => {
  chainId++;
  isConnected = true;
  connector = { uid: "initial", getChainId: async () => chainId };
  read.mockResolvedValue(ready);
  wait.mockResolvedValue(receipt);
  lookup.mockRejectedValue(offline);
});
afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function panel(props: Partial<Options> = {}) {
  const pins = { governor: first, stateMirror: first, multicall3: first };
  const mock = { ...pins, l1ChainId: chainId, l1DelegateMapping: other };
  const identity = { address: voter, voter, forDelegate: first };
  const target = { chainId, l1: client(), l2: client(), proposalId: "7" };
  const mode = { authorizing: false, voterIsContract: false };
  const deps = { read, refreshClaim, verifyConsent: consent };
  const base = { ...target, deployment: mock as Options["deployment"] };
  const initialProps = { ...base, ...identity, ...mode, ...deps, ...props };
  const hook = renderHook(useVoteRunner, { initialProps });
  const state = () => hook.result.current;
  const click = (resend = false) => state().runVote(vi.fn(), resend);
  return {
    ...hook,
    click,
    state,
    change: (p: Partial<Options>) => hook.rerender({ ...initialProps, ...p }),
    against: () => act(() => state().setSupport(0)),
    run: (resend = false) => act(() => click(resend)),
    async pause(method: typeof read) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const fn = method.getMockImplementation()!;
      method.mockImplementationOnce((...args) =>
        promise.then(() => fn(...args))
      );
      let done!: Promise<void>;
      await act(async () => void (done = click()));
      return (cancel = false) =>
        act(() => {
          if (cancel) reject(offline);
          else resolve();
          return done;
        });
    },
  };
}
const signing = { ...ready, signer: first };
it.each(["connector", "chain", "connection status", "consent"])(
  "stops signing when %s changes while resolving the wallet",
  async (field) => {
    read.mockResolvedValue(signing);
    const p = panel({ authorizing: true, address: first, consent: {} });
    const finish = await p.pause(walletClient);
    expect(walletClient).toHaveBeenCalledOnce();
    if (field === "connector") connector = { ...connector, uid: "new" };
    else if (field === "connection status") isConnected = false;
    else if (field === "chain") connector.getChainId = async () => chainId + 1;
    // Wagmi can publish a new connector before React commits the change.
    if (field !== "connector")
      p.change(field === "consent" ? { consent: {} } : {});
    await finish();
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  }
);
it.each(["consent", "sign"])("rechecks after %s", async (step) => {
  read.mockResolvedValue(signing);
  const p = panel({ authorizing: true, address: first });
  const finish = await p.pause(step === "consent" ? consent : sign);
  read.mockResolvedValue(counted);
  await panel().run();
  await finish();
  expect(sign).toHaveBeenCalledTimes(step === "consent" ? 0 : 1);
  expect(send).not.toHaveBeenCalled();
});

it("keeps the starting plan and records each transaction through the final vote", async () => {
  const start = { ...proof, l1Claim: claim.l1Claim };
  const proofHash = toHex(2, { size: 32 });
  const claimHash = toHex(3, { size: 32 });
  read.mockResolvedValueOnce(start).mockResolvedValueOnce(claim);
  send.mockResolvedValueOnce(proofHash).mockResolvedValueOnce(claimHash);
  wait.mockImplementation(async ({ hash }) => ({
    ...receipt,
    transactionHash: hash,
  }));
  const p = panel();
  await p.run();

  expect(send).toHaveBeenCalledTimes(2);
  expect(vote).toHaveBeenCalledOnce();
  expect(p.state()).toMatchObject({
    plan: start,
    rows: [
      { kind: "proofs", status: "done", tx: proofHash },
      { kind: "claim", status: "done", tx: claimHash },
      { kind: "vote", status: "done", tx: hash },
    ],
    voteTx: hash,
    running: false,
    pending: null,
  });
});

it("stops after the proofs when authorizing another voter", async () => {
  read.mockResolvedValueOnce(proof).mockResolvedValue(claim);
  const p = panel({ authorizing: true, address: first });
  await p.run();

  expect(p.state().authorized).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(vote).not.toHaveBeenCalled();
});

it("rechecks proofs mined during consent before asking for a signature", async () => {
  const opts = { address: first, authorizing: true };
  read.mockResolvedValue(signing);
  const finish = await panel(opts).pause(consent);
  await panel({ ...opts, proposalId: "8" }).run();
  await finish();
  expect(sign).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});
it("does not sign a shared proof again while pending or after recovery", async () => {
  const self = { address: first, voter: first };
  read.mockResolvedValue(signing);
  wait.mockRejectedValueOnce(offline);
  const a = panel(self);
  await a.run();
  await panel({ ...self, proposalId: "8" }).run();
  await a.run();
  expect(a.state().pending).toBeNull();
  await panel({ ...self, proposalId: "8" }).run();
  expect(send).toHaveBeenCalledOnce();
  expect(sign).toHaveBeenCalledOnce();
});
function replace(reason: string) {
  wait.mockImplementationOnce(async ({ onReplaced }) => {
    if (reason === "reverted") return { ...receipt, status: reason };
    onReplaced({ reason });
    return { ...receipt, transactionHash: zeroHash };
  });
}
const completed = { ...ready, head: newer };
const cases = [
  [false, null, changed],
  [true, null, changed],
  [false, null, counted],
  [true, null, counted],
  [true, claim, completed],
  [false, claim, completed],
  [false, claim, changed, "replaced"],
  [false, proof, changed, "reverted"],
  [false, proof, counted, "reverted"],
  [false, proof, changed],
] as const;
it.each(cases)("stale block %#", async (...[safe, step, seen, reason]) => {
  vi.useFakeTimers();
  const p = panel({ voterIsContract: safe });
  if (step) read.mockResolvedValueOnce(step);
  if (reason) replace(reason);
  if (seen === completed) wait.mockRejectedValueOnce(offline);
  read.mockResolvedValueOnce(seen).mockResolvedValue(claim);
  await p.run();
  if (seen === completed) {
    await p.run();
    expect(claimReceipt(claimKey(chainId, other, voter))).toMatchObject({
      names: first,
      block: newer,
      hash: null,
    });
  }
  p.change({ l1: client() });
  await act(async () => {
    await Promise.all([p.click(), vi.runAllTimersAsync()]);
  });
  expect(send).toHaveBeenCalledTimes(step ? 1 : 0);
  expect(vote).not.toHaveBeenCalled();
  expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain("behind");
});
