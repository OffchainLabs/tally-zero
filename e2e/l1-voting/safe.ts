/* eslint-disable no-process-env */
/**
 * The test Safe's signers, played by the specs. The page signs nothing for a Safe: it hands the
 * step to Safe{Wallet}, where the signers check the call and sign it. Here owner #2 approves on
 * chain (the scenario's safe-approve step) and owner #1 executes, from Node.
 */
import { expect, type Page } from "@playwright/test";
import {
  type Address,
  concatHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  type Hex,
  http,
  pad,
  parseAbi,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { Wallet } from "./recording";
import { scenario } from "./scenario";

const L2_RPC = process.env.NEXT_PUBLIC_LOCAL_L2_RPC ?? "http://127.0.0.1:8547";
const l2Chain = defineChain({
  id: 412346,
  name: "Local Arbitrum",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [L2_RPC] } },
});

const SAFE_ABI = parseAbi([
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function approvedHashes(address owner, bytes32 hash) view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures) payable returns (bool)",
]);
const CLAIM_ABI = parseAbi(["function claim(address)"]);

/**
 * On a signer's page, the Safe's step 1 is handed to Safe{Wallet} with the call spelled out. The
 * page asks first: to replace or remove what the Safe names today, if it names something, and to
 * tick that the Ethereum address is the user's.
 */
export async function expectSafeHandoff(
  page: Page,
  ethereum: string
): Promise<void> {
  const confirm = page.getByTestId("l1-reg-arbitrum-replace-confirm");
  const tick = page.getByTestId("l1-reg-handover-confirm");
  const handoff = page.getByTestId("l1-reg-safe-handoff");
  await expect(confirm.or(tick).or(handoff).first()).toBeVisible({
    timeout: 120_000,
  });
  if (await confirm.isVisible()) await confirm.click();
  if (await tick.isVisible()) await tick.check();
  await expect(page.getByTestId("l1-reg-safe-call")).toContainText(ethereum);
}

/**
 * Send `DelegateMapping.claim(ethereum)` from the test Safe, as its signers would in Safe{Wallet}:
 * owner #2 approves on chain when the Safe needs two, then `executor` (owner #1) executes with
 * pre-validated signatures, sorted by owner as the Safe requires.
 */
export async function claimThroughSafe(
  safe: Address,
  mapping: Address,
  ethereum: Address,
  executor: Wallet
): Promise<void> {
  const l2 = createPublicClient({ chain: l2Chain, transport: http() });
  const read = <T>(functionName: string, args: readonly unknown[] = []) =>
    l2.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: functionName as never,
      args: args as never,
    }) as Promise<T>;
  const call = [
    mapping,
    BigInt(0),
    encodeFunctionData({
      abi: CLAIM_ABI,
      functionName: "claim",
      args: [ethereum],
    }),
    0,
    BigInt(0),
    BigInt(0),
    BigInt(0),
    zeroAddress,
    zeroAddress,
  ] as const;
  const nonce = await read<bigint>("nonce");
  const safeTxHash = await read<Hex>("getTransactionHash", [...call, nonce]);
  if ((await read<bigint>("getThreshold")) > BigInt(1))
    await scenario("safe-approve", safe, safeTxHash);
  // The executor's own entry counts as its approval; the others count once approved on chain.
  const approvers: Address[] = [executor.address as Address];
  for (const owner of await read<Address[]>("getOwners")) {
    if ((await read<bigint>("approvedHashes", [owner, safeTxHash])) > 0)
      approvers.push(owner);
  }
  const unique = [
    ...new Map(approvers.map((a) => [a.toLowerCase(), a])).values(),
  ].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const signatures = concatHex(
    unique.map((owner) =>
      concatHex([pad(owner, { size: 32 }), pad("0x00", { size: 32 }), "0x01"])
    )
  );
  const wallet = createWalletClient({
    account: privateKeyToAccount(executor.key as Hex),
    chain: l2Chain,
    transport: http(),
  });
  const hash = await wallet.writeContract({
    address: safe,
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [...call, signatures],
  });
  const receipt = await l2.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success")
    throw new Error(`the Safe's claim reverted (${hash})`);
}
