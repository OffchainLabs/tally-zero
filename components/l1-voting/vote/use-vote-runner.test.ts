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
import { claimReceipt } from "./claim-receipt";
import { claimKey } from "./pending-step";
import { useVoteRunner } from "./use-vote-runner";

import type { Config } from "wagmi";
import { sendTransaction, writeContract } from "wagmi/actions";

vi.mock("sonner");
vi.mock("wagmi", () => ({
  useAccount: () => ({ connector, isConnected }),
  useSendTransaction: () => ({ sendTransactionAsync: send }),
  useWriteContract: () => ({ writeContractAsync: vote }),
  useConfig: () => config,
}));
vi.mock("wagmi/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi/actions")>()),
  getAccount: () => ({
    connector,
    chainId,
    address: activeAddress,
    isConnected,
  }),
  getWalletClient: () => walletClient(),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: () => ({ ensure }),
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
const send = vi.fn<
  (tx: Parameters<typeof sendTransaction>[1]) => Promise<typeof hash>
>(async () => hash);
const vote = vi.fn<
  (args: Parameters<typeof writeContract>[1]) => Promise<typeof hash>
>(async () => hash);
const sign = vi.fn(signer.signTypedData);
const walletClient = vi.fn(async () => ({ signTypedData: sign }));
const consent = vi.fn(async () => true);
const ensure = vi.fn();
const [lookup, refreshClaim, read, wait] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
const rpc = { waitForTransactionReceipt: wait, getTransactionReceipt: lookup };
const client = () => ({ ...rpc }) as unknown as Options["l1"];
const offline = Error("offline");
let chainId = 0;
let config: Config;
let isConnected = true;
let activeAddress: Options["address"];
let connector: { uid: string; getChainId: () => Promise<number> };
beforeEach(() => {
  chainId++;
  config = {
    state: { status: "connected" },
    chains: [{ id: chainId }],
  } as unknown as Config;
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
  activeAddress = initialProps.address;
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
  // The same account, so only the newer block can stop the first run.
  await panel({ address: first }).run();
  await finish();
  expect(sign).toHaveBeenCalledTimes(step === "consent" ? 0 : 1);
  expect(send).not.toHaveBeenCalled();
  expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain("newer");
});

it.each(["vote", "proofs", "claim"])(
  "stops %s when the connector changes before React renders",
  async (kind) => {
    const p = panel();
    read.mockResolvedValueOnce(
      kind === "vote" ? ready : kind === "claim" ? claim : proof
    );
    connector.getChainId = async () => {
      connector = { ...connector, uid: "new" };
      return chainId;
    };
    await p.run();
    expect(send).not.toHaveBeenCalled();
    expect(vote).not.toHaveBeenCalled();
    expect(p.state().pending).toBeNull();
  }
);

it.each(["account change", "disconnect"])(
  "stops on %s before sending",
  async (change) => {
    const p = panel();
    const finish = await p.pause(read);
    if (change === "account change") activeAddress = other;
    else isConnected = false;
    await finish();
    expect(vote).not.toHaveBeenCalled();
  }
);

it.each([
  ["vote", "provider"],
  ["vote", "chain check"],
  ["proofs", "chain check"],
  ["claim", "chain check"],
  ["vote", "unchanged"],
  ["proofs", "unchanged"],
])("checks the wallet at %s RPC dispatch (%s)", async (kind, when) => {
  // Exercise the real Wagmi and Viem calls after the React mutation starts.
  const switchWallet = () => {
    connector = { ...connector, uid: "new" };
  };
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_chainId") {
      if (when === "chain check") switchWallet();
      return toHex(chainId);
    }
    return hash;
  });
  Object.assign(connector, {
    getAccounts: async () => [voter],
    getProvider: async () => {
      if (when === "provider") switchWallet();
      return { request };
    },
  });
  if (kind === "vote")
    vote.mockImplementationOnce((args) => writeContract(config, args));
  else {
    read.mockResolvedValueOnce(kind === "proofs" ? proof : claim);
    send.mockImplementationOnce((args) => sendTransaction(config, args));
  }
  const p = panel();
  await p.run();
  expect(kind === "vote" ? vote : send).toHaveBeenCalledOnce();
  if (kind !== "vote" && when !== "unchanged") {
    expect(read).toHaveBeenCalledOnce();
    expect(vote).not.toHaveBeenCalled();
  }
  const sent = request.mock.calls.filter(([{ method }]) =>
    method.endsWith("_sendTransaction")
  );
  expect(sent).toHaveLength(when === "unchanged" ? 1 : 0);
  expect(p.state().voteTx).toBe(when === "unchanged" ? hash : null);
});

it("stops a Safe retry when another panel clears the queue during the network check", async () => {
  const safe = { voterIsContract: true };
  read.mockResolvedValue(proof);
  const original = panel(safe);
  await original.run();
  const retry = panel(safe);
  connector.getChainId = async () => {
    original.state().forgetPending();
    return chainId;
  };
  await retry.run(true);
  expect(send).toHaveBeenCalledOnce();
  expect(retry.state().queued).toBe(false);
});

it.each(["changed", "legacy", "same"])(
  "checks the queued proof before a Safe retry (%s)",
  async (mode) => {
    const root = {
      functionName: "proveDelegateMappingStorageRoot",
      args: [zeroHash, []],
    };
    const bundle = { ...proof, proofCalls: [root, address] };
    const p = panel({ voterIsContract: true });
    read.mockResolvedValue(bundle);
    await p.run();
    expect(p.state().queuedStep?.from).toEqual(bundle);
    if (mode === "legacy") {
      for (const key of Object.keys(sessionStorage)) {
        const entry = JSON.parse(sessionStorage.getItem(key)!);
        delete entry.callId;
        sessionStorage.setItem(key, JSON.stringify(entry));
      }
    }
    if (mode === "changed") read.mockResolvedValue(proof);
    await p.run(true);
    expect(p.state().queuedStep?.kind).toBe("proofs");
    expect(vote).not.toHaveBeenCalled();
    if (mode === "same") {
      expect(send).toHaveBeenCalledTimes(2);
      const { to, data } = send.mock.calls[0][0];
      expect(send.mock.calls[1][0]).toMatchObject({ to, data });
    } else {
      expect(send).toHaveBeenCalledOnce();
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/queued proof/i),
        expect.anything()
      );
      act(() => p.state().forgetPending());
      await p.run();
      expect(send).toHaveBeenCalledTimes(2);
      expect(p.state().queuedStep?.from).toEqual(
        mode === "changed" ? proof : bundle
      );
    }
  }
);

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
const wallets = it.each([false, true]);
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

it.each(["registration", "voting", "paired"])(
  "holds a replacement while registration lags after recovery via %s",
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
    const observed = via === "paired";
    if (via !== "registration") {
      const p = panel({ forDelegate: via === "paired" ? next : first });
      await p.run();
      p.unmount();
    } else {
      const retry = open(next);
      await act(() =>
        retry.result.current.run("ethereum", "name", next, register)
      );
      retry.unmount();
    }
    expect(wait).toHaveBeenCalledTimes(observed ? 1 : 2);
    const edited = open(other);
    await act(() =>
      edited.result.current.run("ethereum", "name", other, register)
    );
    expect(register).toHaveBeenCalledOnce();
    expect(edited.result.current.states.ethereum?.phase).toBe("held");
    edited.unmount();
  }
);
