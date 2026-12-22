// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import {
  toHex,
  TransactionReceiptNotFoundError,
  zeroAddress as voter,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTxActions } from "../registration/tx";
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
const args = [zeroHash, []];
const root = { functionName: "proveDelegateMappingStorageRoot", args };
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
const ids = { address: undefined, forDelegate: other, voter: other };
const changes = Object.entries({ ...ids, l1: client(), proposalId: "8" });
changes.push(["l1", undefined], ["l2", client()]);
it.each(changes)("stops on %s", async (field, value) => {
  const p = panel();
  const finish = await p.pause(read);
  p.change({ [field]: value });
  expect(p.state().running).toBe(false);
  p.change({});
  await finish();
  expect(vote).not.toHaveBeenCalled();
});
it("keeps the head of a read that finishes after a client switch", async () => {
  vi.useFakeTimers();
  const p = panel({ voterIsContract: true });
  read.mockResolvedValue(changed);
  const finish = await p.pause(read);
  p.change({ l1: client() });
  await finish();
  expect(refreshClaim).not.toHaveBeenCalled();
  read.mockResolvedValue(claim);
  await act(async () => {
    await Promise.all([p.click(), vi.runAllTimersAsync()]);
  });
  expect(send).not.toHaveBeenCalled();
  read.mockResolvedValue(changed);
  await p.run();
  expect(refreshClaim).toHaveBeenCalledOnce();
});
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
it("rechecks proofs mined during consent before asking for a signature", async () => {
  const opts = { address: first, authorizing: true };
  read.mockResolvedValue(signing);
  const finish = await panel(opts).pause(consent);
  await panel({ ...opts, proposalId: "8" }).run();
  await finish();
  expect(sign).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});
it.each([true, false])("locks signing until rejection=%s", async (reject) => {
  const self = { address: first, voter: first };
  read.mockResolvedValue(signing);
  const a = panel(self);
  const finish = await a.pause(sign);
  a.unmount();
  const b = panel(self);
  await b.run();
  await finish(reject);
  expect(sign).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
  read.mockResolvedValueOnce(signing).mockResolvedValue(ready);
  await b.run();
  expect(sign).toHaveBeenCalledTimes(2);
  expect(vote).toHaveBeenCalledOnce();
});
const wallets = it.each([false, true]);
wallets(
  "shares proof prompts and hashes for one assertion (Safe=%s)",
  async (safe) => {
    const a = panel({ voterIsContract: safe });
    a.against();
    read.mockResolvedValue(proof);
    wait.mockRejectedValue(offline);
    const finish = await a.pause(send);
    const b = panel({ voterIsContract: safe, proposalId: "8" });
    await b.run();
    expect(send).toHaveBeenCalledOnce();
    await finish();
    await b.run();
    expect(send).toHaveBeenCalledOnce();
    expect(b.state().support).toBe(1);
    expect(b.state().queuedStep ?? b.state().pending).toMatchObject({
      kind: "proofs",
    });
    read.mockResolvedValue(ready);
    await b.run();
    expect(b.state().queuedStep ?? b.state().pending).toBeNull();
    expect(panel({ voterIsContract: safe }).state()).toMatchObject({
      pending: null,
      queued: false,
    });
    expect(sessionStorage.length).toBe(0);
  }
);
it("allows a separate proof on another assertion", async () => {
  read.mockResolvedValueOnce(proof).mockResolvedValue({
    ...proof,
    assertionHash: hash,
    proofCalls: [{ ...address, args: [hash, first, []] }],
  });
  await panel({ voterIsContract: true }).run();
  await panel({ voterIsContract: true, proposalId: "8" }).run();
  expect(send).toHaveBeenCalledTimes(2);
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
wallets("locks equivalent ballots (Safe=%s)", async (safe) => {
  const p = panel({ voterIsContract: safe });
  wait.mockRejectedValue(offline);
  for (const proposalId of ["", "bad", "-1", "0x1" + "0".repeat(64)])
    await panel({ proposalId }).run();
  expect(read).not.toHaveBeenCalled();
  await act(async () => void (await Promise.all([p.click(), p.click()])));
  expect(read).toHaveBeenCalledOnce();
  for (const proposalId of ["0x7", "007"]) {
    p.change({ proposalId });
    p.against();
    await p.run();
  }
  expect(vote).toHaveBeenCalledOnce();
  p.change({ proposalId: "8" });
  await p.run();
  expect(vote).toHaveBeenCalledTimes(2);
  read.mockResolvedValue(counted);
  await p.run();
  expect(p.state().queued).toBe(false);
});

async function recover(early: boolean) {
  const a = panel();
  const answer = await a.pause(vote);
  a.unmount();
  const b = panel();
  b.against();
  const resume = await b.pause(read);
  for (const finish of early ? [answer, resume] : [resume, answer])
    await finish();
  expect(b.state().pending?.hash).toBe(hash);
  expect(wait).not.toHaveBeenCalled();
  wait.mockRejectedValueOnce(offline);
  lookup.mockResolvedValueOnce({ ...receipt, transactionHash: zeroHash });
  await b.run();
  expect(b.state().pending).toMatchObject({ hash, support: 1 });
  expect(vote).toHaveBeenCalledOnce();
  return b;
}
wallets("locks claims across delegates (Safe=%s)", async (safe) => {
  const p = panel({ voterIsContract: safe });
  p.against();
  read.mockResolvedValue(claim);
  const finish = await p.pause(send);
  p.change({ forDelegate: other });
  await p.run();
  await finish();
  p.change({ proposalId: "8" });
  expect(p.state().support).toBe(1);
  p.change({ forDelegate: other });
  expect(p.state().queuedStep).toBeNull();
  if (safe) {
    await p.run(true);
    expect(refreshClaim).not.toHaveBeenCalled();
    read.mockResolvedValue({ ...changed, l1Claim: { replaces: first } });
  }
  await p.run();
  expect(refreshClaim).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(vote).not.toHaveBeenCalled();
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
  if (seen === completed) await p.run();
  p.change({ l1: client() });
  await act(async () => {
    await Promise.all([p.click(), vi.runAllTimersAsync()]);
  });
  expect(send).toHaveBeenCalledTimes(step ? 1 : 0);
  expect(vote).not.toHaveBeenCalled();
  expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain("behind");
});
const outcomes = ["cancelled", "repriced", "stuck", "offline"];
it.each(outcomes)("handles %s proofs", async (reason) => {
  const p = panel();
  const offlineProof = reason === "offline";
  const proofCalls = offlineProof ? [root, address] : [address];
  read.mockResolvedValueOnce({ ...proof, proofCalls });
  if (reason === "stuck" || offlineProof) read.mockResolvedValue(proof);
  else replace(reason);
  if (offlineProof) wait.mockRejectedValue(offline);
  await p.run();
  if (offlineProof) {
    lookup.mockResolvedValueOnce(receipt);
    await p.run();
    expect(wait).toHaveBeenCalledTimes(2);
    expect(p.state().pending).toBeNull();
  }
  expect(send).toHaveBeenCalledOnce();
  expect(vote).toHaveBeenCalledTimes(reason === "repriced" ? 1 : 0);
});
it.each(["7", "8"])(
  "shares a recovered proof with proposal %s",
  async (proposalId) => {
    read.mockResolvedValue(proof);
    wait.mockRejectedValueOnce(offline);
    const a = panel();
    const b = panel({ proposalId });
    await a.run();
    await a.run();
    expect(a.state().rows.at(-1)).toMatchObject({ status: "done", tx: hash });
    expect(sessionStorage.length).toBe(0);
    await b.run();
    expect(send).toHaveBeenCalledOnce();
    expect(vote).not.toHaveBeenCalled();
  }
);
it("protects a recovered claim until a newer block shows the pairing changed", async () => {
  read.mockResolvedValue(claim);
  wait.mockRejectedValueOnce(offline);
  const p = panel();
  await p.run();
  await p.run();
  expect(p.state().rows.at(-1)).toMatchObject({ status: "done", tx: hash });
  await p.run();
  await panel({ proposalId: "8" }).run();
  expect(send).toHaveBeenCalledOnce();
  expect(vote).not.toHaveBeenCalled();
  read.mockResolvedValueOnce(changed);
  await p.run();
  expect(refreshClaim).toHaveBeenCalledOnce();
  const later = newer + BigInt(1);
  read
    .mockResolvedValueOnce({ ...claim, head: later })
    .mockResolvedValue({ ...ready, head: later });
  wait.mockResolvedValue({ ...receipt, blockNumber: later });
  await p.run();
  expect(send).toHaveBeenCalledTimes(2);
  expect(vote).toHaveBeenCalledOnce();
});
it("remembers only the exact proof call after recovering a receipt", async () => {
  read.mockResolvedValue({ ...proof, proofCalls: [root, address] });
  wait.mockRejectedValueOnce(offline);
  const a = panel();
  await a.run();
  a.unmount();
  const b = panel();
  await b.run();
  expect(b.state().rows.at(-1)).toMatchObject({ status: "done", tx: hash });
  await b.run();
  expect(send).toHaveBeenCalledOnce();
  expect(vote).not.toHaveBeenCalled();
  read.mockResolvedValueOnce(proof).mockResolvedValue(ready);
  await b.run();
  expect(send).toHaveBeenCalledTimes(2);
  expect(vote).toHaveBeenCalledOnce();
});
it("does not apply a late preview receipt to the next proposal", async () => {
  wait.mockRejectedValueOnce(offline);
  const p = panel();
  await p.run();
  const deferred = Promise.withResolvers<typeof receipt>();
  lookup.mockReturnValueOnce(deferred.promise);
  const check = p.state().reconcileVote(counted);
  p.change({ proposalId: "8" });
  await act(async () => {
    deferred.resolve(receipt);
    await check;
  });
  expect(p.state()).toMatchObject({ pending: null, voteTx: null });
  p.change({});
  expect(p.state().pending?.hash).toBe(hash);
  expect(vote).toHaveBeenCalledOnce();
});
it.each([false, true])("checks governor first (own=%s)", async (own) => {
  const p = await recover(own);
  read.mockResolvedValue(counted);
  if (own) lookup.mockResolvedValueOnce(receipt);
  else
    lookup.mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash }));
  await p.run();
  expect(wait).toHaveBeenCalledOnce();
  expect(p.state().rows.at(-1)?.tx).toBe(own ? hash : undefined);
  expect(p.state()).toMatchObject({
    support: own ? 1 : 0,
    voteTx: own ? hash : null,
    pending: null,
  });
});
it.each([true, false])(
  "recovers a counted vote after a receipt outage (automatic retry succeeds=%s)",
  async (automatic) => {
    vi.useFakeTimers();
    const p = panel();
    wait.mockRejectedValueOnce(offline);
    await p.run();
    read.mockResolvedValue(counted);
    if (automatic)
      lookup.mockRejectedValueOnce(offline).mockResolvedValueOnce(receipt);
    await act(async () => {
      await Promise.all([p.click(), vi.runAllTimersAsync()]);
    });
    expect(lookup).toHaveBeenCalledTimes(3);
    if (!automatic) {
      expect(p.state().pending?.hash).toBe(hash);
      expect(p.state().voteTx).toBeNull();
      lookup.mockResolvedValueOnce(receipt);
      await p.run();
    }
    expect(p.state()).toMatchObject({ voteTx: hash, pending: null });
    expect(wait).toHaveBeenCalledOnce();
    expect(vote).toHaveBeenCalledOnce();
  }
);
const failed = ["replaced", "reverted", "cancelled"];
it.each(failed)("unlocks a %s vote", async (reason) => {
  const p = await recover(true);
  replace(reason);
  await p.run();
  expect(p.state().pending).toBeNull();
  await p.run();
  expect(vote).toHaveBeenCalledTimes(2);
});
const storage = Object.getPrototypeOf(sessionStorage);
it.each(["late", "original", "repriced"])("keeps %s vote", async (kind) => {
  const p = kind === "late" ? panel() : await recover(true);
  if (kind === "late") {
    const finish = await p.pause(wait);
    p.change({ l1: client() });
    await finish();
    read.mockRejectedValueOnce(offline);
  }
  if (kind === "repriced") {
    replace(kind);
    vi.spyOn(storage, "setItem").mockImplementationOnce(() => {
      throw offline;
    });
  }
  await p.run();
  await p.run();
  expect(toast.success).not.toHaveBeenCalled();
  p.unmount();
  const next = panel();
  await next.run();
  read.mockResolvedValue(counted);
  await next.run();
  const voteTx = kind === "repriced" ? zeroHash : hash;
  expect(next.state()).toMatchObject({ voteTx, support: 1, pending: null });
  expect(wait).toHaveBeenCalledTimes(kind === "late" ? 1 : 2);
  expect(vote).toHaveBeenCalledOnce();
});

it.each(["registration", "voting"])(
  "holds a replacement while reads lag after %s recovers its receipt",
  async (via) => {
    const next = toHex(123, { size: 20 });
    const open = (target: string) =>
      renderHook(() =>
        useTxActions(vi.fn(), target + "-" + voter, voter, {
          arbitrum: { chainId: 42161, mapping: other, read: null },
          ethereum: { chainId, mapping: other, read: first, client: client() },
        })
      );
    const register = vi.fn(async () => ({ hash, queued: false }));
    const form = open(next);
    wait.mockRejectedValueOnce(offline);
    await act(() =>
      form.result.current.run("ethereum", "name", next, register)
    );
    expect(form.result.current.states.ethereum?.phase).toBe("check");
    form.unmount();
    if (via === "voting") {
      const p = panel();
      await p.run();
      p.unmount();
    } else {
      const retry = open(next);
      await act(() =>
        retry.result.current.run("ethereum", "name", next, register)
      );
      retry.unmount();
    }
    expect(wait).toHaveBeenCalledTimes(2);
    const edited = open(other);
    await act(() =>
      edited.result.current.run("ethereum", "name", other, register)
    );
    expect(register).toHaveBeenCalledOnce();
    expect(edited.result.current.states.ethereum?.phase).toBe("held");
    edited.unmount();
  }
);
