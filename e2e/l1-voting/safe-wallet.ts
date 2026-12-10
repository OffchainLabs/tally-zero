/* eslint-disable no-process-env */
import type { Page } from "@playwright/test";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  hashMessage,
  http,
  isAddressEqual,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { localhost } from "viem/chains";

import {
  execArgs,
  mergedSignatures,
  readSafeTx,
  SAFE_ABI,
  safeTxTypedData,
} from "../../lib/l1-voting/safe";
import type { TestContractWallet } from "../../lib/test-wallet-connector";
import { DEV_WALLETS } from "../fixtures/wallets";

export async function useSafeWallet(
  page: Page,
  address: Address,
  layer: "l1" | "l2",
  onQueued?: (execute: () => Promise<void>) => void
) {
  const chain =
    layer === "l1" ? localhost : defineChain({ ...localhost, id: 412346 });
  const rpcUrl =
    layer === "l1"
      ? process.env.ARBITRUM_TESTNODE_L1_RPC_URL
      : process.env.ARBITRUM_TESTNODE_L2_RPC_URL;
  if (!rpcUrl) throw new Error(`Missing the ${layer} testnode RPC`);
  const transport = http(rpcUrl);
  const client = createPublicClient({ chain, transport });
  const owners = [DEV_WALLETS.profile, DEV_WALLETS.second].map(({ key }) =>
    privateKeyToAccount(key)
  );
  const executor = createWalletClient({ account: owners[0], chain, transport });

  const send: TestContractWallet["sendTransaction"] = async (chainId, tx) => {
    if (chainId !== chain.id || !isAddressEqual(tx.from, address))
      throw new Error("Unexpected test Safe sender or chain");
    if (tx.value && BigInt(tx.value) !== BigInt(0))
      throw new Error("The test Safe only handles zero-value calls");

    const call = { to: tx.to, data: tx.data ?? "0x" } as const;
    const state = await readSafeTx(client, address, call);
    if (state.threshold !== owners.length)
      throw new Error("Expected a 2-of-2 Safe");
    const execute = async () => {
      const typedData = safeTxTypedData(state, chainId);
      const signed = await Promise.all(
        owners.map(async (owner) => ({
          owner: owner.address,
          signature: await owner.signTypedData(typedData),
          kind: "EIP712" as const,
        }))
      );
      const { request, result } = await client.simulateContract({
        address,
        abi: SAFE_ABI,
        functionName: "execTransaction",
        args: [...execArgs(call), mergedSignatures(state, signed)],
        account: executor.account,
      });
      if (!result) throw new Error("The Safe call failed in simulation");
      const hash = await executor.writeContract(request);
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success")
        throw new Error("Safe execution reverted");
      return hash;
    };
    if (!onQueued) return execute();
    onQueued(async () => {
      await execute();
    });
    return state.safeTxHash;
  };

  const sign: NonNullable<TestContractWallet["signMessage"]> = async (
    chainId,
    raw
  ) => {
    if (chainId !== chain.id) throw new Error("Unexpected Safe message chain");
    const signatures = await Promise.all(
      owners.map(async (owner) => ({
        owner: owner.address,
        kind: "EIP712" as const,
        signature: await owner.signTypedData({
          domain: { chainId, verifyingContract: address },
          types: { SafeMessage: [{ name: "message", type: "bytes" }] },
          primaryType: "SafeMessage",
          message: {
            message: encodeAbiParameters(
              [{ type: "bytes32" }],
              [hashMessage({ raw })]
            ),
          },
        }),
      }))
    );
    return mergedSignatures(
      { owners: owners.map((owner) => owner.address), approvedBy: [] },
      signatures
    );
  };

  await page.exposeFunction("__testSendSafeTransaction", send);
  await page.exposeFunction("__testSignSafeMessage", sign);
  await page.addInitScript(
    ({ safe, key }) => {
      const testWindow = window as typeof window & {
        __testSendSafeTransaction?: TestContractWallet["sendTransaction"];
        __testSignSafeMessage?: TestContractWallet["signMessage"];
      };
      testWindow.__TEST_WALLET_KEY__ = key;
      testWindow.__TEST_CONTRACT_WALLET__ = {
        address: safe,
        sendTransaction: (chainId, tx) => {
          if (!testWindow.__testSendSafeTransaction)
            throw new Error("Safe transaction handler is missing");
          return testWindow.__testSendSafeTransaction(chainId, tx);
        },
        signMessage: (chainId, message) => {
          if (!testWindow.__testSignSafeMessage)
            throw new Error("Safe message handler is missing");
          return testWindow.__testSignSafeMessage(chainId, message);
        },
      };
    },
    { safe: address, key: DEV_WALLETS.profile.key }
  );
}
