// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type Address,
  toHex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";
import { afterEach, expect, it, vi } from "vitest";

import { claimReceipt, saveClaimReceipt } from "../vote/claim-receipt";
import { claimKey, readPending, savePending } from "../vote/pending-step";
import { TxButton, useTxActions } from "./tx";

const account = toHex(1, { size: 20 });
const mapping = toHex(2, { size: 20 });
const old = toHex(3, { size: 20 });
const target = toHex(4, { size: 20 });
const other = toHex(5, { size: 20 });
const hash = toHex(6, { size: 32 });
const replacement = toHex(7, { size: 32 });
const slot = claimKey(1, mapping, account);
const claim = {
  kind: "claim",
  queued: false,
  hash,
  delegate: target,
  replaced: old,
  support: 1,
} as const;
const receipt = {
  transactionHash: hash,
  blockNumber: BigInt(90),
  status: "success",
};
function rpc() {
  return {
    waitForTransactionReceipt: vi.fn().mockResolvedValue(receipt),
    getTransaction: vi
      .fn()
      .mockResolvedValue({ hash, from: account, to: mapping, nonce: 0 }),
    getTransactionReceipt: vi
      .fn()
      .mockRejectedValue(new TransactionReceiptNotFoundError({ hash })),
    getBlockNumber: vi.fn().mockResolvedValue(BigInt(91)),
    getTransactionCount: vi.fn().mockResolvedValue(1),
    readContract: vi.fn().mockResolvedValue(old),
  };
}
const initial = { mapping, account, read: old, names: target };
function flow(client: ReturnType<typeof rpc>, props = initial) {
  return renderHook(
    ({ account, mapping, read, names }) =>
      useTxActions(vi.fn(), `${names}-${account}`, account, {
        ethereum: { chainId: 1, mapping, read, client },
        arbitrum: { chainId: 42161, mapping, read: null },
      }),
    { initialProps: props }
  );
}
afterEach(() => sessionStorage.clear());

it("retires a queued removal only after a read confirms the claim is gone", async () => {
  const voter = "0x2222222222222222222222222222222222222222";
  const client = rpc();
  client.readContract.mockResolvedValue(zeroAddress);
  const { result, rerender } = renderHook(
    (arbitrum: Address | null | undefined) =>
      useTxActions(vi.fn(), `${account}-${zeroAddress}`, account, {
        arbitrum: {
          chainId: 42161,
          mapping: account,
          read: arbitrum,
          client,
        },
        ethereum: { chainId: 1, mapping: account, read: null },
      }),
    { initialProps: voter as Address | null | undefined }
  );
  await act(() =>
    result.current.run("arbitrum", "remove", zeroAddress, async () => ({
      hash: `0x${"ab".repeat(32)}`,
      queued: true,
    }))
  );
  rerender(undefined);
  expect(result.current.states.arbitrum?.phase).toBe("queued");
  rerender(null);
  await waitFor(() => expect(result.current.states.arbitrum).toBeUndefined());
  rerender(voter);
  expect(result.current.states.arbitrum).toBeUndefined();
});

it("keeps a broadcast when a cached read matches before the receipt", async () => {
  savePending(slot, claim);
  const client = rpc();
  client.getTransaction.mockRejectedValue(
    new TransactionNotFoundError({ hash })
  );
  client.waitForTransactionReceipt.mockRejectedValue(new Error("offline"));
  const { result, rerender } = flow(client, { ...initial, read: target });
  await waitFor(() =>
    expect(client.waitForTransactionReceipt).toHaveBeenCalledOnce()
  );
  expect(readPending(slot)?.hash).toBe(hash);
  rerender({ ...initial, names: other });
  const submit = vi.fn();
  await act(() => result.current.run("ethereum", "claim", other, submit));
  expect(submit).not.toHaveBeenCalled();
  expect(result.current.states.ethereum?.phase).toBe("check");
});

it("verifies the mapping independently before retiring a queue entry", async () => {
  savePending(slot, { ...claim, queued: true });
  const client = rpc();
  const { rerender } = flow(client, { ...initial, read: target });
  await waitFor(() => expect(client.readContract).toHaveBeenCalledOnce());
  expect(readPending(slot)?.hash).toBe(hash);
  expect(client.waitForTransactionReceipt).not.toHaveBeenCalled();
  rerender(initial);
  client.readContract.mockResolvedValue(target);
  rerender({ ...initial, read: target });
  await waitFor(() => expect(readPending(slot)).toBeNull());
});

it("checks the original receipt after an RPC failure without a second send", async () => {
  const client = rpc();
  client.waitForTransactionReceipt.mockRejectedValueOnce(new Error("offline"));
  client.getTransactionReceipt.mockResolvedValue(receipt);
  const submit = vi.fn(async () => ({ hash, queued: false }));
  const first = flow(client);
  await act(() =>
    first.result.current.run("ethereum", "claim", target, submit)
  );
  expect(readPending(slot)).toMatchObject({ hash, nonce: 0 });
  first.unmount();
  const { result } = flow(client);
  await act(() => result.current.run("ethereum", "claim", target, submit));
  expect(submit).toHaveBeenCalledOnce();
  expect(readPending(slot)).toBeNull();
  expect(claimReceipt(slot)).toMatchObject({
    hash,
    replaced: old,
    names: target,
  });
});

it("keeps a missing hash until a mined nonce and a fresh mapping read resolve it", async () => {
  savePending(slot, { ...claim, nonce: 0 });
  const client = rpc();
  client.getTransactionCount.mockResolvedValueOnce(0);
  client.waitForTransactionReceipt.mockRejectedValue(
    new WaitForTransactionReceiptTimeoutError({ hash })
  );
  const submit = vi.fn();
  const { result } = flow(client);
  const check = () =>
    act(() => result.current.run("ethereum", "claim", other, submit));
  await check();
  expect(readPending(slot)?.hash).toBe(hash);
  client.readContract.mockRejectedValueOnce(new Error("unavailable"));
  await check();
  expect(readPending(slot)?.hash).toBe(hash);
  await check();
  expect(client.getTransactionCount).toHaveBeenCalledWith({
    address: account,
    blockNumber: BigInt(91),
  });
  expect(client.readContract).toHaveBeenCalledWith(
    expect.objectContaining({
      address: mapping,
      args: [account],
      blockNumber: BigInt(91),
    })
  );
  expect(readPending(slot)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(claimReceipt(slot)).toBeNull();
});

it("verifies a wallet replacement when the original disappeared before its nonce was saved", async () => {
  savePending(slot, claim);
  const client = rpc();
  client.getTransaction.mockImplementation(async ({ hash: requested }) => {
    if (requested === hash) throw new TransactionNotFoundError({ hash });
    return {
      hash: replacement,
      nonce: 2,
      from: account,
      blockNumber: BigInt(90),
    };
  });
  client.getTransactionCount.mockResolvedValue(3);
  const { result } = flow(client);
  const check = result.current.states.ethereum!.checkReplacement!;
  await act(() => check(1, replacement));
  expect(readPending(slot)?.hash).toBe(hash);
  render(<TxButton idle="Claim" state={result.current.states.ethereum} />);
  fireEvent.change(screen.getByLabelText("Original transaction nonce"), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText("Replacement transaction hash"), {
    target: { value: replacement },
  });
  fireEvent.click(screen.getByRole("button", { name: "Check replacement" }));
  await waitFor(() => expect(readPending(slot)).toBeNull());
  expect(client.waitForTransactionReceipt).not.toHaveBeenCalled();
});

it("isolates held receipts by mapping and account", () => {
  saveClaimReceipt(slot, {
    hash,
    block: BigInt(90),
    at: Date.now(),
    names: target,
    replaced: old,
  });
  const { result, rerender } = flow(rpc());
  expect(result.current.states.ethereum?.phase).toBe("done");
  rerender({ ...initial, mapping: other });
  expect(result.current.states.ethereum).toBeUndefined();
  rerender({ ...initial, account: other });
  expect(result.current.states.ethereum).toBeUndefined();
});

it("a late wallet response stays with its original mapping", async () => {
  const gate = Promise.withResolvers<{ hash: typeof hash; queued: boolean }>();
  const { result, rerender } = flow(rpc());
  let run!: Promise<void>;
  act(() => {
    run = result.current.run("ethereum", "claim", target, () => gate.promise);
  });
  rerender({ ...initial, mapping: other });
  expect(result.current.busy).toBe(false);
  await act(async () => {
    gate.resolve({ hash, queued: false });
    await run;
  });
  expect(result.current.states.ethereum).toBeUndefined();
  expect(claimReceipt(slot)?.hash).toBe(hash);
});

it("does not retire a newer claim when an earlier receipt check finishes", async () => {
  const gate = Promise.withResolvers<typeof receipt>();
  const client = rpc();
  client.waitForTransactionReceipt.mockReturnValue(gate.promise);
  savePending(slot, { ...claim, nonce: 0 });
  const { result } = flow(client);
  const submit = vi.fn();
  client.getTransactionCount.mockResolvedValue(0);
  let run!: Promise<void>;
  await act(async () => {
    run = result.current.run("ethereum", "claim", target, submit);
  });
  expect(client.waitForTransactionReceipt).toHaveBeenCalledOnce();
  await act(async () => {
    savePending(slot, {
      ...claim,
      hash: replacement,
      delegate: other,
      nonce: 1,
    });
    gate.resolve(receipt);
    await run;
  });
  expect(result.current.states.ethereum).toMatchObject({
    phase: "check",
    hash: replacement,
  });
  expect(claimReceipt(slot)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  { from: other, blockNumber: BigInt(90) },
  { from: account, blockNumber: null },
  { from: account, blockNumber: BigInt(92) },
])(
  "rejects a replacement from another sender or outside the mined head %o",
  async (tx) => {
    savePending(slot, claim);
    const client = rpc();
    client.getTransaction.mockImplementation(async ({ hash: requested }) => {
      if (requested === hash) throw new TransactionNotFoundError({ hash });
      return { ...tx, nonce: 0, hash: replacement };
    });
    const { result } = flow(client);
    await act(() =>
      result.current.states.ethereum!.checkReplacement!(0, replacement)
    );
    expect(readPending(slot)?.hash).toBe(hash);
    expect(client.readContract).not.toHaveBeenCalled();
  }
);
