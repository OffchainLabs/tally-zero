// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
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

vi.mock("sonner");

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
afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
  vi.clearAllMocks();
});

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
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenLastCalledWith(
    "The earlier transaction did not go through. Check the pairing below and send it again if you still need it.",
    { id: "l1-registration" }
  );
});

it("cannot use an unrelated transfer to clear a claim without its original nonce", async () => {
  savePending(slot, claim);
  const client = rpc();
  client.getTransaction.mockImplementation(async ({ hash: requested }) => {
    if (requested === hash) throw new TransactionNotFoundError({ hash });
    return {
      hash: replacement,
      from: account,
      nonce: 2,
      blockNumber: BigInt(30),
    };
  });
  client.waitForTransactionReceipt.mockRejectedValue(new Error("unknown hash"));
  const { result } = flow(client);
  render(<TxButton idle="Claim" state={result.current.states.ethereum} />);
  expect(screen.queryByLabelText("Original transaction nonce")).toBeNull();
  expect(screen.queryByLabelText("Replacement transaction hash")).toBeNull();
  expect(screen.getByText(/Checking only reads the chain\.$/)).toBeTruthy();
  const submit = vi.fn();
  await act(() => result.current.run("ethereum", "claim", other, submit));
  expect(readPending(slot)).toMatchObject(claim);
  expect(client.getTransactionCount).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("ignores conflicting nonce evidence that arrives during a replacement check", async () => {
  savePending(slot, { ...claim, nonce: 2 });
  const gate = Promise.withResolvers<bigint>();
  const client = rpc();
  client.getBlockNumber.mockReturnValue(gate.promise);
  client.getTransactionCount.mockResolvedValue(7);
  const { result } = flow(client);
  let run!: Promise<void>;
  await act(async () => {
    run = result.current.run("ethereum", "claim", target, vi.fn());
  });
  expect(client.getBlockNumber).toHaveBeenCalledOnce();
  await act(async () => {
    savePending(slot, { ...claim, nonce: 7 });
    gate.resolve(BigInt(91));
    await run;
  });
  expect(readPending(slot)).toMatchObject({ hash, nonce: 7 });
  expect(claimReceipt(slot)).toBeNull();
});

it("holds the target of a speed-up without linking to the unmined hash", async () => {
  savePending(slot, { ...claim, nonce: 0 });
  const client = rpc();
  client.readContract.mockResolvedValue(target);
  const submit = vi.fn();
  const check = flow(client);
  await act(() =>
    check.result.current.run("ethereum", "claim", target, submit)
  );
  expect(readPending(slot)).toBeNull();
  expect(claimReceipt(slot)).toMatchObject({
    hash: null,
    names: target,
    block: BigInt(91),
  });
  expect(check.result.current.states.ethereum?.hash).toBeUndefined();
  expect(check.result.current.states.ethereum?.phase).toBe("done");
  check.unmount();
  const next = flow(client, { ...initial, names: other });
  expect(next.result.current.states.ethereum?.phase).toBe("held");
  await act(() => next.result.current.run("ethereum", "claim", other, submit));
  expect(submit).not.toHaveBeenCalled();
  next.rerender({ ...initial, read: target, names: other });
  await act(() => next.result.current.run("ethereum", "claim", other, submit));
  expect(submit).toHaveBeenCalledOnce();
});

it("shares an automatically confirmed receipt with a stale second observer", async () => {
  savePending(slot, { ...claim, nonce: 0 });
  const client = rpc();
  client.waitForTransactionReceipt.mockResolvedValue({
    ...receipt,
    transactionHash: replacement,
  });
  const stale = flow(client, { ...initial, names: other });
  const current = flow(client, { ...initial, read: target, names: other });
  await waitFor(() => expect(readPending(slot)).toBeNull());
  expect(claimReceipt(slot)?.hash).toBe(replacement);
  expect(current.result.current.states.ethereum).toBeUndefined();
  expect(stale.result.current.states.ethereum?.phase).toBe("held");
  const submit = vi.fn();
  await act(() => stale.result.current.run("ethereum", "claim", other, submit));
  expect(submit).not.toHaveBeenCalled();
  stale.rerender({ ...initial, names: other, read: target });
  expect(stale.result.current.states.ethereum).toBeUndefined();
});

it("uses the mined receipt without depending on a nonce lookup", async () => {
  savePending(slot, { ...claim, nonce: 0 });
  const client = rpc();
  client.getTransactionCount.mockRejectedValue(new Error("method unavailable"));
  client.getTransactionReceipt.mockResolvedValue(receipt);
  const { result } = flow(client);
  await act(() => result.current.run("ethereum", "claim", target, vi.fn()));
  expect(client.getTransactionCount).not.toHaveBeenCalled();
  expect(client.waitForTransactionReceipt).not.toHaveBeenCalled();
  expect(claimReceipt(slot)?.hash).toBe(hash);
});

it("still waits for a receipt when the nonce RPC fails after a miss", async () => {
  savePending(slot, { ...claim, nonce: 0 });
  const client = rpc();
  client.getTransactionCount.mockRejectedValue(new Error("method unavailable"));
  const { result } = flow(client);
  await act(() => result.current.run("ethereum", "claim", target, vi.fn()));
  expect(client.getTransactionCount).toHaveBeenCalledOnce();
  expect(client.waitForTransactionReceipt).toHaveBeenCalledOnce();
  expect(claimReceipt(slot)?.hash).toBe(hash);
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
  { hash: replacement, from: account, to: mapping, nonce: 2 },
  { hash, from: other, to: mapping, nonce: 2 },
  { hash, from: account, to: other, nonce: 2 },
])("does not capture a nonce from an unrelated transaction %o", async (tx) => {
  savePending(slot, claim);
  const client = rpc();
  client.getTransaction.mockResolvedValue(tx);
  client.waitForTransactionReceipt.mockRejectedValue(new Error("unavailable"));
  const { result } = flow(client);
  await act(() => result.current.run("ethereum", "claim", target, vi.fn()));
  expect(client.getTransactionCount).not.toHaveBeenCalled();
  expect(readPending(slot)).not.toHaveProperty("nonce");
  expect(readPending(slot)?.hash).toBe(hash);
});

it("captures the nonce of a broadcast that a node hears of late", async () => {
  vi.useFakeTimers();
  savePending(slot, claim);
  const client = rpc();
  for (let miss = 0; miss < 4; miss++)
    client.getTransaction.mockRejectedValueOnce(
      new TransactionNotFoundError({ hash })
    );
  flow(client);
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(readPending(slot)).not.toHaveProperty("nonce");
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(readPending(slot)).toMatchObject({ hash, nonce: 0 });
});

const letGo = "I verified it was cancelled or dropped";
const timedOut = new WaitForTransactionReceiptTimeoutError({ hash });

it("sends a claim again only after the user lets go of the one that never landed", async () => {
  savePending(slot, claim);
  const client = rpc();
  client.getTransaction.mockRejectedValue(
    new TransactionNotFoundError({ hash })
  );
  const gate = Promise.withResolvers<never>();
  client.waitForTransactionReceipt.mockReturnValue(gate.promise);
  const submit = vi.fn(async () => ({ hash: replacement, queued: true }));
  function Step() {
    const { states, run } = useTxActions(vi.fn(), "", account, {
      ethereum: { chainId: 1, mapping, read: old, client },
      arbitrum: { chainId: 42161, mapping, read: null },
    });
    return (
      <TxButton
        idle="Claim"
        state={states.ethereum}
        onClick={() => void run("ethereum", "claim", target, submit)}
      />
    );
  }
  render(<Step />);
  const step = screen.getAllByRole("button")[0]!;
  await act(async () => fireEvent.click(step));
  // A run clears its own state when it ends, so nothing newer may start before that.
  expect(step.textContent).toBe("Confirming on Ethereum…");
  expect(screen.queryByText(letGo)).toBeNull();
  await act(async () => gate.reject(timedOut));
  expect(step.textContent).toBe("Check transaction");
  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText(letGo));
  expect(readPending(slot)).toBeNull();
  expect(step.textContent).toBe("Claim");
  expect(submit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(step));
  expect(submit).toHaveBeenCalledOnce();
});

it("does not let go of a claim stored after the one on screen", () => {
  savePending(slot, claim);
  const { result } = flow(rpc());
  const { forget } = result.current.states.ethereum!;
  act(() => savePending(slot, { ...claim, hash: replacement }));
  act(() => forget!());
  expect(readPending(slot)?.hash).toBe(replacement);
});

/** A client whose waits for `hash` all end this way, once `finish` is called. */
function lateEnd(end: string) {
  const { promise, resolve: finish } = Promise.withResolvers<void>();
  const client = rpc();
  client.waitForTransactionReceipt.mockImplementation(
    async ({ hash: waited, onReplaced }) => {
      if (waited !== hash) return new Promise(() => {});
      await promise;
      if (end === "times out") throw timedOut;
      if (end === "is cancelled") onReplaced({ reason: "cancelled" });
      return receipt;
    }
  );
  return { client, finish };
}

it.each(["lands", "is cancelled", "times out"])(
  "keeps a newer claim when one the user let go of %s",
  async (end) => {
    const { client, finish } = lateEnd(end);
    const send = (page: ReturnType<typeof flow>, sent: typeof hash) => {
      let run!: Promise<void>;
      const names = sent === hash ? target : other;
      act(() => {
        run = page.result.current.run("ethereum", "claim", names, async () => ({
          hash: sent,
          queued: false,
        }));
      });
      return run;
    };
    const left = flow(client);
    const earlier = send(left, hash);
    await waitFor(() => expect(readPending(slot)?.hash).toBe(hash));
    left.unmount();
    const page = flow(client, { ...initial, names: other });
    act(() => page.result.current.states.ethereum!.forget!());
    void send(page, replacement);
    await waitFor(() => expect(readPending(slot)?.hash).toBe(replacement));

    await act(async () => {
      finish();
      await earlier;
    });
    expect(readPending(slot)).toMatchObject({
      hash: replacement,
      delegate: other,
    });
    expect(page.result.current.states.ethereum).toMatchObject({
      phase: "confirming",
      hash: replacement,
    });
    expect(claimReceipt(slot)).toBeNull();
    // It would read as if it were about the newer claim.
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  }
);

// The user let go of it on a newer page, or voting saw its receipt first.
it.each([
  ["times out", 0],
  ["is cancelled", 1],
])(
  "a claim cleared elsewhere that %s ends with %i messages",
  async (end, n) => {
    savePending(slot, claim);
    const { client, finish } = lateEnd(end);
    const { result } = flow(client);
    let check!: Promise<void>;
    act(() => {
      check = result.current.run("ethereum", "claim", target, vi.fn());
    });
    act(() => savePending(slot, null));
    await act(async () => {
      finish();
      await check;
    });
    expect(result.current.states.ethereum).toBeUndefined();
    expect(toast.error).toHaveBeenCalledTimes(n);
  }
);

it("says why a click sends nothing while an earlier wallet request is open", async () => {
  const gate = Promise.withResolvers<void>();
  const submit = vi.fn(() => gate.promise);
  const first = flow(rpc());
  await act(async () => {
    void first.result.current.run("ethereum", "claim", target, submit);
  });
  first.unmount();
  const { result } = flow(rpc());
  await act(() => result.current.run("ethereum", "claim", target, submit));
  expect(submit).toHaveBeenCalledOnce();
  expect(result.current.states.ethereum).toBeUndefined();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    "Another wallet request is in progress. Check it before continuing.",
    { id: "l1-registration" }
  );
  // A request the page itself gave up on ends without a message here.
  await act(async () => gate.resolve());
  await act(() => result.current.run("ethereum", "claim", target, submit));
  expect(submit).toHaveBeenCalledTimes(2);
  expect(toast.error).toHaveBeenCalledOnce();
});

it.each([
  ["comes from a node that is behind", async () => old],
  ["fails", async () => Promise.reject(new Error("rate limited"))],
])(
  "reads a queued claim again when the read that confirms it %s",
  async (_, answer) => {
    vi.useFakeTimers();
    savePending(slot, { ...claim, queued: true });
    const client = rpc();
    client.readContract
      .mockImplementationOnce(answer)
      .mockResolvedValue(target);
    flow(client, { ...initial, read: target });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(readPending(slot)?.hash).toBe(hash);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(readPending(slot)).toBeNull();
    expect(client.readContract).toHaveBeenCalledTimes(2);
  }
);

it("stops reading a queued claim when the pairing changes or the page closes", async () => {
  vi.useFakeTimers();
  savePending(slot, { ...claim, queued: true });
  const client = rpc();
  const page = flow(client, { ...initial, read: target });
  await act(() => vi.advanceTimersByTimeAsync(16_000));
  expect(client.readContract).toHaveBeenCalledTimes(2);
  page.rerender(initial);
  expect(vi.getTimerCount()).toBe(0);
  // This read is still on its way when the page closes.
  const gate = Promise.withResolvers<Address>();
  client.readContract.mockReturnValue(gate.promise);
  page.rerender({ ...initial, read: target });
  expect(client.readContract).toHaveBeenCalledTimes(3);
  page.unmount();
  await act(async () => gate.resolve(old));
  expect(vi.getTimerCount()).toBe(0);
  expect(readPending(slot)?.hash).toBe(hash);
});

it.each([1, 2])(
  "finds a mined claim when wait %i for its receipt times out",
  async (waits) => {
    savePending(slot, claim);
    const client = rpc();
    client.waitForTransactionReceipt.mockRejectedValue(timedOut);
    if (waits === 2)
      client.getTransactionReceipt.mockRejectedValueOnce(
        new TransactionReceiptNotFoundError({ hash })
      );
    client.getTransactionReceipt.mockResolvedValueOnce(receipt);
    const { result } = flow(client);
    await act(() => result.current.run("ethereum", "claim", target, vi.fn()));
    expect(client.waitForTransactionReceipt).toHaveBeenCalledTimes(waits);
    expect(readPending(slot)).toBeNull();
    expect(claimReceipt(slot)).toMatchObject({ hash, names: target });
    expect(toast.error).not.toHaveBeenCalled();
  }
);

it("keeps a late nonce answer for a claim let go of off the claim sent after it", async () => {
  vi.useFakeTimers();
  savePending(slot, claim);
  const client = rpc();
  for (let miss = 0; miss < 3; miss++)
    client.getTransaction.mockRejectedValueOnce(
      new TransactionNotFoundError({ hash })
    );
  client.getTransaction.mockImplementation(
    async ({ hash: asked }: { hash: string }) => {
      if (asked === hash) return { hash, from: account, to: mapping, nonce: 7 };
      throw new TransactionNotFoundError({ hash: replacement });
    }
  );
  client.waitForTransactionReceipt.mockReturnValue(new Promise(() => {}));
  const page = flow(client, { ...initial, names: other });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  act(() => page.result.current.states.ethereum!.forget!());
  act(() => {
    void page.result.current.run("ethereum", "claim", other, async () => ({
      hash: replacement,
      queued: false,
    }));
  });
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(readPending(slot)).toMatchObject({
    hash: replacement,
    delegate: other,
  });
  expect(readPending(slot)).not.toHaveProperty("nonce");
});
