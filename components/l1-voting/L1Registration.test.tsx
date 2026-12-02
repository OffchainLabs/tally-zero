// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { encodeFunctionData, getAddress, type Hex, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { l2ChainId } from "@/config/chains";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import {
  execArgs,
  prevalidatedSignatures,
  SAFE_ABI,
  type SafeTxState,
} from "@/lib/l1-voting/safe";

import { L1Registration } from "./L1Registration";

const SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
const ALICE = getAddress("0x00000000000000000000000000000000000a11ce");
const BOB = getAddress("0x00000000000000000000000000000000000000b0");
const CAROL = getAddress("0x00000000000000000000000000000000000000c0");
const VOTER = getAddress("0x00000000000000000000000000000000000000e1");
const L1_MAPPING = getAddress("0x00000000000000000000000000000000000d0e11");
const L2_MAPPING = getAddress("0x00000000000000000000000000000000000d0e12");
const SAFE_TX_HASH = `0x${"5a".repeat(32)}` as Hex;

const safeState: SafeTxState = {
  safe: SAFE,
  call: { to: L2_MAPPING, data: "0x1234" },
  nonce: BigInt(3),
  safeTxHash: SAFE_TX_HASH,
  threshold: 2,
  owners: [ALICE, BOB],
  approvedBy: [],
};

const mocks = vi.hoisted(() => ({
  deploymentUnavailable: false,
  env: {} as Record<string, string | undefined>,
  fetch: vi.fn(),
  readSafeTx: vi.fn(),
  writeContractAsync: vi.fn(),
  account: "",
  siwe: null as string | null,
  code: "0x6080",
  registration: vi.fn(),
  readContract: vi.fn(),
  ensure: vi.fn(),
  toastError: vi.fn(),
  /** Network switches, signatures and sends, in order */
  events: [] as string[],
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: mocks.toastError },
}));
vi.mock("@reown/appkit/react", () => ({
  useAppKit: () => ({ open: vi.fn() }),
}));
vi.mock("@/hooks/use-siwe", () => ({
  useSiwe: () => ({ effectiveAddress: mocks.siwe }),
}));
vi.mock("@/hooks/use-ensure-chain", () => ({
  useEnsureChain: (chainId: number) => ({
    ensure: () => mocks.ensure(chainId),
    isWrongNetwork: false,
    isSwitching: false,
  }),
}));
vi.mock("@/lib/l1-voting/api", () => ({
  l1VotingApi: {
    deployment: async () => {
      if (mocks.deploymentUnavailable) throw new Error("not configured");
      return {
        l2DelegateMapping: L2_MAPPING,
        l1DelegateMapping: L1_MAPPING,
      };
    },
    registration: mocks.registration,
  },
}));
vi.mock("@/lib/l1-voting/safe", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/l1-voting/safe")>()),
  readSafeTx: mocks.readSafeTx,
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: mocks.account, isConnected: true }),
  usePublicClient: () => ({
    getCode: async () => mocks.code,
    readContract: mocks.readContract,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  }),
  useWriteContract: () => ({ writeContractAsync: mocks.writeContractAsync }),
}));

function byTestId(container: HTMLElement, id: string) {
  return container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <L1Registration />
    </QueryClientProvider>
  );
}

function enabledButton(container: HTMLElement, id: string) {
  return waitFor(() => {
    const button = byTestId(container, id) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(false);
    return button!;
  });
}

function buttonByText(container: HTMLElement, text: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === text
  ) as HTMLButtonElement;
}

function type(container: HTMLElement, id: string, value: string) {
  fireEvent.change(byTestId(container, id)!, { target: { value } });
}

async function renderPrepared() {
  const view = mount();
  const prepare = await enabledButton(view.container, "l1-reg-safe-prepare");
  await act(async () => {
    fireEvent.click(prepare);
  });
  await waitFor(() =>
    expect(byTestId(view.container, "safe-tx-hash")?.textContent).toBe(
      SAFE_TX_HASH
    )
  );
  return view;
}

describe("L1Registration Safe paths", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deploymentUnavailable = false;
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.account = ALICE;
    mocks.siwe = SAFE;
    mocks.code = "0x6080";
    mocks.events.length = 0;
    mocks.readContract.mockImplementation(async () => zeroAddress);
    mocks.registration.mockResolvedValue({
      l2Claim: null,
      l2ClaimProvable: false,
      l1Claimers: [],
    });
    mocks.ensure.mockImplementation(async (chainId: number) => {
      mocks.events.push(`ensure:${chainId}`);
    });
    mocks.readSafeTx.mockResolvedValue(safeState);
    mocks.writeContractAsync.mockImplementation(
      async ({ functionName }: { functionName: string }) => {
        mocks.events.push(`write:${functionName}`);
        return `0x${"cd".repeat(32)}`;
      }
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says L1 voting is not available while the indexer serves no deployment", async () => {
    mocks.deploymentUnavailable = true;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <L1Registration />
      </QueryClientProvider>
    );
    await waitFor(() =>
      expect(
        byTestId(view.container, "l1-registration-unavailable")
      ).not.toBeNull()
    );
  });

  it("offers an owner the on-chain approval and keeps Execute below the threshold", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    const { container } = await renderPrepared();

    expect(byTestId(container, "safe-approvals")?.textContent).toContain(
      "0 of 2"
    );
    expect(byTestId(container, "safe-approve")).not.toBeNull();
    // 1 of 2 counting the connected owner's own approval: not enough
    expect(
      (byTestId(container, "safe-execute") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("executes with the on-chain approvals and the executor's own entry", async () => {
    mocks.readSafeTx.mockResolvedValue({ ...safeState, approvedBy: [BOB] });
    const { container } = await renderPrepared();
    // Bob approved on chain and Alice executes: 2 of 2
    expect(byTestId(container, "safe-approvals")?.textContent).toBe(
      "1 of 2 (2 counting yours when you execute)"
    );
    const execute = await enabledButton(container, "safe-execute");
    await act(async () => {
      fireEvent.click(execute);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith({
      address: SAFE,
      abi: SAFE_ABI,
      functionName: "execTransaction",
      args: [
        ...execArgs(safeState.call),
        prevalidatedSignatures(
          { owners: [ALICE, BOB], approvedBy: [BOB] },
          ALICE
        ),
      ],
      chainId: 42161,
    });
    expect(mocks.events).toEqual(["ensure:42161", "write:execTransaction"]);
  });

  it("sends no request to a Safe service while a Safe transaction is prepared and approved", async () => {
    const { container } = await renderPrepared();
    await act(async () => {
      fireEvent.click(byTestId(container, "safe-approve")!);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "approveHash", chainId: 42161 })
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("stops Execute when another transaction used the Safe's nonce", async () => {
    const moved = `0x${"6b".repeat(32)}` as Hex;
    mocks.readSafeTx
      .mockResolvedValueOnce({ ...safeState, approvedBy: [BOB] })
      .mockResolvedValue({
        ...safeState,
        nonce: BigInt(4),
        safeTxHash: moved,
        approvedBy: [],
      });
    const { container } = await renderPrepared();
    const execute = await enabledButton(container, "safe-execute");
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(byTestId(container, "safe-tx-hash")?.textContent).toBe(moved)
    );
    expect(byTestId(container, "safe-approvals")?.textContent).toBe(
      "0 of 2 (1 counting yours when you execute)"
    );
    expect(mocks.toastError.mock.calls[0][0]).toMatch(
      /approvals have to be collected again/
    );
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(execute.disabled).toBe(true);
  });

  it("stops Execute on a moved nonce even when the executor alone meets the threshold", async () => {
    const moved = `0x${"6b".repeat(32)}` as Hex;
    mocks.readSafeTx
      .mockResolvedValueOnce({ ...safeState, threshold: 1 })
      .mockResolvedValue({
        ...safeState,
        threshold: 1,
        nonce: BigInt(4),
        safeTxHash: moved,
      });
    const { container } = await renderPrepared();
    const execute = await enabledButton(container, "safe-execute");
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(byTestId(container, "safe-tx-hash")?.textContent).toBe(moved)
    );
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("stops Execute when the fresh approvals are below the fresh threshold", async () => {
    mocks.readSafeTx
      .mockResolvedValueOnce({ ...safeState, approvedBy: [BOB] })
      .mockResolvedValue({ ...safeState, threshold: 3, approvedBy: [BOB] });
    const { container } = await renderPrepared();
    const execute = await enabledButton(container, "safe-execute");
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() =>
      expect(byTestId(container, "safe-approvals")?.textContent).toBe(
        "1 of 3 (2 counting yours when you execute)"
      )
    );
    expect(mocks.toastError.mock.calls[0][0]).toMatch(
      /approvals have to be collected again/
    );
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("refuses a Safe transaction whose hash the page cannot reproduce", async () => {
    const actual = await vi.importActual<typeof import("@/lib/l1-voting/safe")>(
      "@/lib/l1-voting/safe"
    );
    mocks.readSafeTx.mockImplementation(actual.readSafeTx);
    // An RPC that answers getTransactionHash with a hash of something else
    mocks.readContract.mockImplementation(
      async ({ functionName }: { functionName: string }) => {
        if (functionName === "nonce") return BigInt(3);
        if (functionName === "getThreshold") return BigInt(1);
        if (functionName === "getOwners") return [ALICE];
        if (functionName === "getTransactionHash") return SAFE_TX_HASH;
        if (functionName === "approvedHashes") return BigInt(0);
        return zeroAddress;
      }
    );
    const { container } = mount();
    const prepare = await enabledButton(container, "l1-reg-safe-prepare");
    await act(async () => {
      fireEvent.click(prepare);
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError.mock.calls[0][0]).toMatch(
      /does not match the transaction/
    );
    expect(byTestId(container, "safe-tx-hash")).toBeNull();
    expect(byTestId(container, "safe-approve")).toBeNull();
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
  });

  it("builds the Safe transaction as the L2 claim of the voting address", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    await renderPrepared();
    const [, safe, call] = mocks.readSafeTx.mock.calls[0];
    expect(safe).toBe(SAFE);
    expect(call).toEqual({
      to: L2_MAPPING,
      data: encodeFunctionData({
        abi: DelegateMappingAbi,
        functionName: "claim",
        args: [ALICE],
      }),
    });
  });

  it("approves the Safe transaction's hash on chain after switching to the L2", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    const { container } = await renderPrepared();
    await act(async () => {
      fireEvent.click(byTestId(container, "safe-approve")!);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith({
      address: SAFE,
      abi: SAFE_ABI,
      functionName: "approveHash",
      args: [SAFE_TX_HASH],
      chainId: l2ChainId(),
    });
    expect(mocks.events).toEqual([
      `ensure:${l2ChainId()}`,
      "write:approveHash",
    ]);
  });

  it("offers no Safe action to a connected account that is not an owner", async () => {
    mocks.account = CAROL;
    mocks.readSafeTx.mockResolvedValue({
      ...safeState,
      threshold: 1,
      approvedBy: [BOB],
    });
    const { container } = await renderPrepared();
    expect(byTestId(container, "safe-approve")).toBeNull();
    expect(
      (byTestId(container, "safe-execute") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(container.textContent).toContain(
      "Connect an owner of this Safe to approve or execute."
    );
  });

  it("disables Refresh approvals while an action is running", async () => {
    mocks.env.NEXT_PUBLIC_LOCAL_CHAINS = "1";
    mocks.readSafeTx.mockResolvedValue({ ...safeState, threshold: 1 });
    mocks.writeContractAsync.mockImplementation(() => new Promise(() => {}));
    const { container } = await renderPrepared();
    const execute = await enabledButton(container, "safe-execute");
    await act(async () => {
      fireEvent.click(execute);
    });
    await waitFor(() => expect(execute.disabled).toBe(true));
    expect(buttonByText(container, "Refresh approvals").disabled).toBe(true);
  });
});

describe("L1Registration claims", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deploymentUnavailable = false;
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
    mocks.account = ALICE;
    mocks.siwe = null;
    mocks.code = "0x";
    mocks.events.length = 0;
    mocks.readContract.mockImplementation(async () => zeroAddress);
    mocks.registration.mockResolvedValue({
      l2Claim: null,
      l2ClaimProvable: false,
      l1Claimers: [],
    });
    mocks.ensure.mockImplementation(async (chainId: number) => {
      mocks.events.push(`ensure:${chainId}`);
    });
    mocks.writeContractAsync.mockImplementation(
      async ({ functionName }: { functionName: string }) => {
        mocks.events.push(`write:${functionName}`);
        return `0x${"cd".repeat(32)}`;
      }
    );
  });
  afterEach(() => cleanup());

  const claimRecord = (l1Address: string, revoked: boolean) => ({
    l1Address,
    revoked,
    l2Delegate: ALICE,
    source: "L2_DELEGATE_MAPPING",
  });

  it("claims the voting address on Arbitrum One from an EOA delegate", async () => {
    const { container } = mount();
    await waitFor(() =>
      expect(
        (byTestId(container, "l1-reg-delegate") as HTMLInputElement).value
      ).toBe(ALICE)
    );
    type(container, "l1-reg-l1-voter", VOTER);
    const claim = await enabledButton(container, "l1-reg-l2-submit");
    await act(async () => {
      fireEvent.click(claim);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith({
      address: L2_MAPPING,
      abi: DelegateMappingAbi,
      functionName: "claim",
      args: [VOTER],
      chainId: 42161,
    });
    expect(mocks.events).toEqual(["ensure:42161", "write:claim"]);
  });

  it("accepts the delegate on Ethereum from the connected address", async () => {
    const { container } = mount();
    await waitFor(() =>
      expect(
        (byTestId(container, "l1-reg-delegate") as HTMLInputElement).value
      ).toBe(ALICE)
    );
    type(container, "l1-reg-delegate", BOB);
    const accept = await enabledButton(container, "l1-reg-l1-submit");
    await act(async () => {
      fireEvent.click(accept);
    });
    expect(mocks.writeContractAsync).toHaveBeenCalledWith({
      address: L1_MAPPING,
      abi: DelegateMappingAbi,
      functionName: "claim",
      args: [BOB],
      chainId: 1,
    });
    expect(mocks.events).toEqual(["ensure:1", "write:claim"]);
  });

  it("asks for the named voting address before accepting on Ethereum", async () => {
    mocks.registration.mockResolvedValue({
      l2Claim: claimRecord(VOTER, false),
      l2ClaimProvable: true,
      l1Claimers: [],
    });
    const { container } = mount();
    await waitFor(() =>
      expect(byTestId(container, "l1-reg-l2-claim")?.textContent).toBe(VOTER)
    );
    expect(
      (byTestId(container, "l1-reg-l1-submit") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(container.textContent).toContain(`Connect ${VOTER}`);
    expect(container.textContent).toContain(
      `From the connected address (${ALICE}): name the delegate`
    );
    expect(container.textContent).not.toContain("From the voting address");
    cleanup();

    // The connected address is the one the delegate named
    mocks.registration.mockResolvedValue({
      l2Claim: claimRecord(ALICE, false),
      l2ClaimProvable: true,
      l1Claimers: [],
    });
    const named = mount();
    await waitFor(() =>
      expect(byTestId(named.container, "l1-reg-l2-claim")?.textContent).toBe(
        ALICE
      )
    );
    expect(
      (byTestId(named.container, "l1-reg-l1-submit") as HTMLButtonElement)
        .disabled
    ).toBe(false);
    expect(named.container.textContent).toContain(
      `From the voting address (${ALICE}): name the delegate`
    );
    expect(named.container.textContent).not.toContain("Connect ");
  });

  it("ignores a named voting address that is not an address", async () => {
    mocks.registration.mockResolvedValue({
      l2Claim: claimRecord("visit example.test to continue", false),
      l2ClaimProvable: true,
      l1Claimers: [],
    });
    const { container } = mount();
    await waitFor(() =>
      expect(byTestId(container, "l1-reg-provable")?.textContent).toBe("yes")
    );
    expect(
      (byTestId(container, "l1-reg-l1-submit") as HTMLButtonElement).disabled
    ).toBe(false);
    expect(container.textContent).not.toContain("Connect visit");
    expect(container.textContent).toContain(
      `From the voting address (${ALICE}): name the delegate`
    );
  });

  it("shows a revoked claim as revoked", async () => {
    mocks.registration.mockResolvedValue({
      l2Claim: claimRecord(VOTER, true),
      l2ClaimProvable: true,
      l1Claimers: [],
    });
    const { container } = mount();
    await waitFor(() =>
      expect(byTestId(container, "l1-reg-l2-claim")?.textContent).toBe(
        "revoked"
      )
    );
  });

  it("says unknown when the indexer cannot tell whether the claim is provable", async () => {
    mocks.registration.mockResolvedValue({
      l2Claim: claimRecord(VOTER, false),
      l2ClaimProvable: null,
      l1Claimers: [],
    });
    const { container } = mount();
    await waitFor(() =>
      expect(byTestId(container, "l1-reg-provable")?.textContent).toBe(
        "unknown"
      )
    );
  });

  it("says so when the status could not be refreshed", async () => {
    mocks.registration
      .mockResolvedValueOnce({
        l2Claim: null,
        l2ClaimProvable: null,
        l1Claimers: [],
      })
      .mockRejectedValue(new Error("Indexer request failed: 502"));
    const { container } = mount();
    const claim = await enabledButton(container, "l1-reg-l2-submit");
    expect(byTestId(container, "l1-reg-status-error")).toBeNull();
    await act(async () => {
      fireEvent.click(claim);
    });
    await waitFor(() =>
      expect(byTestId(container, "l1-reg-status-error")).not.toBeNull()
    );
    expect(byTestId(container, "l1-reg-status")).not.toBeNull();
  });

  it("does not toast a failed network switch a second time", async () => {
    mocks.ensure.mockRejectedValue(new Error("Chain not configured"));
    const { container } = mount();
    const claim = await enabledButton(container, "l1-reg-l2-submit");
    await act(async () => {
      fireEvent.click(claim);
    });
    await enabledButton(container, "l1-reg-l2-submit");
    expect(mocks.writeContractAsync).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
