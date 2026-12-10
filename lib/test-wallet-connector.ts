import {
  custom,
  http,
  numberToHex,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia } from "viem/chains";
import { createConnector } from "wagmi";

import { isLocalChainsEnabled, localArbitrum, localL1 } from "@/config/chains";

type TestAccount = ReturnType<typeof privateKeyToAccount>;

export type RpcRequest = (
  chain: Chain,
  method: string,
  params?: unknown[]
) => Promise<unknown>;

export interface TestContractWallet {
  address: Address;
  signMessage?: (chainId: number, message: Hex) => Promise<Hex>;
  sendTransaction: (
    chainId: number,
    tx: { from: Address; to: Address; data?: Hex; value?: Hex }
  ) => Promise<Hex>;
}

/** Chains the signing test wallet can sign and send on */
export const TEST_WALLET_CHAINS: readonly [Chain, ...Chain[]] = [
  arbitrumSepolia,
  localArbitrum,
  localL1,
];

/** The chain the signing test wallet connects on */
export function defaultTestWalletChain(local = isLocalChainsEnabled()): Chain {
  return local ? localArbitrum : arbitrumSepolia;
}

export function findTestWalletChain(chainId: number): Chain {
  const chain = TEST_WALLET_CHAINS.find((c) => c.id === chainId);
  if (!chain) {
    // EIP-1193 "unrecognized chain", which wagmi maps to SwitchChainError.
    throw Object.assign(new Error(`Chain ${chainId} not supported`), {
      code: 4902,
    });
  }
  return chain;
}

const defaultRpcRequest: RpcRequest = (chain, method, params) => {
  const transport = http(chain.rpcUrls.default.http[0])({ chain });
  return transport.request({ method, params } as Parameters<
    typeof transport.request
  >[0]);
};

/** Requests a real wallet would ask the user to approve. */
const USER_ACTIONS = new Set([
  "personal_sign",
  "eth_signTypedData_v4",
  "eth_sendTransaction",
]);

/**
 * e2e hook: while `window.__TEST_WALLET_REJECT__` is a positive count, the next that many user
 * actions are refused the way a wallet reports a user clicking Reject (EIP-1193 code 4001).
 */
function takeRejection(): boolean {
  const scope = globalThis as { __TEST_WALLET_REJECT__?: number };
  const left = scope.__TEST_WALLET_REJECT__ ?? 0;
  if (left <= 0) return false;
  scope.__TEST_WALLET_REJECT__ = left - 1;
  return true;
}

/**
 * The EIP-1193 provider behind the signing test wallet.
 *
 * Holds the selected chain: signing and RPC passthrough follow it, and
 * `wallet_switchEthereumChain` moves it (reported through `onChainChanged`).
 */
export function createTestWalletProvider({
  account,
  contractWallet,
  initialChainId,
  onChainChanged,
  rpcRequest = defaultRpcRequest,
}: {
  account: TestAccount;
  contractWallet?: TestContractWallet;
  initialChainId: number;
  onChainChanged?: (chainId: number) => void;
  rpcRequest?: RpcRequest;
}) {
  let chain = findTestWalletChain(initialChainId);
  const address = contractWallet?.address ?? account.address;

  const rpc = (method: string, params?: unknown[]) =>
    rpcRequest(chain, method, params);

  const switchChain = (chainId: number): Chain => {
    const next = findTestWalletChain(chainId);
    if (next.id !== chain.id) {
      chain = next;
      onChainChanged?.(next.id);
    }
    return next;
  };

  const request = async ({
    method,
    params,
  }: {
    method: string;
    params?: unknown[];
  }): Promise<unknown> => {
    if (USER_ACTIONS.has(method) && takeRejection()) {
      throw Object.assign(new Error("User rejected the request."), {
        code: 4001,
      });
    }
    switch (method) {
      case "eth_chainId":
        return numberToHex(chain.id);
      case "eth_requestAccounts":
      case "eth_accounts":
        return [address];
      case "wallet_switchEthereumChain": {
        const [{ chainId }] = params as [{ chainId: Hex }];
        switchChain(Number(chainId));
        return null;
      }
      case "eth_signTypedData_v4": {
        if (contractWallet)
          throw new Error("Test contract wallet cannot sign as an EOA");
        const [, dataString] = params as [string, string];
        const typedData = JSON.parse(dataString);
        return account.signTypedData({
          domain: typedData.domain,
          types: typedData.types,
          primaryType: typedData.primaryType,
          message: typedData.message,
        });
      }
      case "personal_sign": {
        const [data] = params as [Hex];
        if (contractWallet) {
          if (!contractWallet.signMessage)
            throw new Error("Test contract wallet cannot sign messages");
          return contractWallet.signMessage(chain.id, data);
        }
        return account.signMessage({ message: { raw: data } });
      }
      case "eth_sendTransaction": {
        if (contractWallet) {
          const [tx] = params as [
            Parameters<TestContractWallet["sendTransaction"]>[1],
          ];
          return contractWallet.sendTransaction(chain.id, tx);
        }
        const [txParams] = params as [Record<string, unknown>];
        const nonce = (await rpc("eth_getTransactionCount", [
          account.address,
          "pending",
        ])) as Hex;
        const gasPrice = (await rpc("eth_gasPrice")) as Hex;
        const gas =
          (txParams.gas as Hex | undefined) ??
          ((await rpc("eth_estimateGas", [
            { ...txParams, from: account.address },
          ])) as Hex);

        const signedTx = await account.signTransaction({
          to: txParams.to as `0x${string}`,
          data: txParams.data as `0x${string}` | undefined,
          value: txParams.value ? BigInt(txParams.value as string) : BigInt(0),
          nonce: Number(nonce),
          gasPrice: BigInt(gasPrice),
          gas: BigInt(gas),
          chainId: chain.id,
          type: "legacy",
        });

        return rpc("eth_sendRawTransaction", [signedTx]);
      }
      default:
        return rpc(method, params);
    }
  };

  return {
    request,
    switchChain,
    getChainId: () => chain.id,
  };
}

/** wagmi connector for the signing test wallet (e2e only) */
export function testWalletConnector(
  account: TestAccount,
  {
    initialChainId = defaultTestWalletChain().id,
    rpcRequest,
    contractWallet,
  } = {} as {
    initialChainId?: number;
    rpcRequest?: RpcRequest;
    contractWallet?: TestContractWallet;
  }
) {
  // @ts-expect-error -- wagmi withCapabilities conditional type not satisfiable from plain objects
  return createConnector((config) => {
    const wallet = createTestWalletProvider({
      account,
      contractWallet,
      initialChainId,
      rpcRequest,
      onChainChanged: (chainId) => config.emitter.emit("change", { chainId }),
    });

    const provider = custom({ request: wallet.request } as Parameters<
      typeof custom
    >[0])({ retryCount: 0 });
    const address = contractWallet?.address ?? account.address;

    return {
      id: "test-wallet",
      name: "Test Wallet",
      type: "mock" as const,
      async connect() {
        const chainId = wallet.getChainId();
        const accounts = [address] as const;
        config.emitter.emit("connect", { accounts, chainId });
        return { accounts, chainId };
      },
      async disconnect() {
        config.emitter.emit("disconnect");
      },
      async getAccounts() {
        return [address];
      },
      async getChainId() {
        return wallet.getChainId();
      },
      async isAuthorized() {
        return true;
      },
      async switchChain({ chainId }: { chainId: number }) {
        const chain = config.chains.find((c) => c.id === chainId);
        if (!chain) throw new Error(`Chain ${chainId} not configured`);
        wallet.switchChain(chainId);
        return chain;
      },
      onAccountsChanged() {},
      onChainChanged() {},
      onConnect() {},
      onDisconnect() {},
      async getProvider() {
        return provider;
      },
    };
  });
}
