/* eslint-disable no-process-env */
import { readFileSync } from "node:fs";

import { ADDRESSES } from "@gzeoneth/gov-tracker";
import type { Page } from "@playwright/test";
import {
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  padHex,
  parseAbi,
  parseEventLogs,
  toFunctionSelector,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";

import { DEV_WALLETS, type DevWallet } from "./wallets";

const rpc = process.env.NEXT_PUBLIC_LOCAL_L2_RPC ?? "http://127.0.0.1:8547";
const chain = defineChain({
  id: 412346,
  name: "Governance testnode",
  nativeCurrency: arbitrum.nativeCurrency,
  rpcUrls: { default: { http: [rpc] } },
});
const client = createPublicClient({ chain, transport: http() });

function contracts(): { arbToken: Address; treasuryGovernor: Address } {
  const file =
    process.env.GOVERNANCE_ADDRESSES_FILE ??
    "../arbitrum-governance-indexer/.testnode/config/governance.json";
  return JSON.parse(readFileSync(file, "utf8")).contracts;
}

// The editor asks its wallet for Arbitrum One reads. Use the read-only test
// connector and translate contract addresses at the browser boundary.
// The indexer independently reads the unmodified receipt from the testnode.
export async function useDraftWallet(page: Page, wallet: DevWallet) {
  const { arbToken, treasuryGovernor } = contracts();
  const treasury = ADDRESSES.NON_CONSTITUTIONAL_GOVERNOR;
  const rpcPath = "/__e2e/draft-rpc";
  await page.addInitScript(
    ({ address, rpcPath }) => {
      window.__TEST_WALLET_ADDRESS__ = address;
      localStorage.setItem(
        "tally-zero-l2-rpc",
        JSON.stringify(location.origin + rpcPath)
      );
    },
    { address: wallet.address, rpcPath }
  );

  await page.route(rpcPath, async (route) => {
    const request = route.request().postDataJSON();
    const { method, params, id } = request;
    if (method === "eth_call") {
      const call = params[0];
      const to = call.to?.toLowerCase();
      if (
        to === arbitrum.contracts.multicall3.address.toLowerCase() &&
        call.data === toFunctionSelector("getBlockNumber()")
      ) {
        // Nitro exposes the EVM block.number as l1BlockNumber on the L2
        // block. This testnode has no L2 Multicall3 deployment.
        const block = (await client.request({
          method: "eth_getBlockByNumber",
          params: ["latest", false],
        })) as { l1BlockNumber: Hex };
        return route.fulfill({
          json: { jsonrpc: "2.0", id, result: padHex(block.l1BlockNumber) },
        });
      }
      if (to === ADDRESSES.ARB_TOKEN.toLowerCase()) call.to = arbToken;
      if (to === treasury.toLowerCase()) call.to = treasuryGovernor;
    } else if (method !== "eth_getTransactionReceipt") {
      return route.fallback();
    }
    // Keep the browser's session headers on the frontend origin.
    const response = await fetch(rpc, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    const json = await response.json();
    if (method === "eth_getTransactionReceipt") {
      for (const log of json.result?.logs ?? []) {
        if (log.address.toLowerCase() === treasuryGovernor.toLowerCase())
          log.address = treasury;
      }
    }
    await route.fulfill({ json });
  });
}

const abi = parseAbi([
  "function propose(address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "event ProposalCreated(uint256 proposalId, address proposer, address[] targets, uint256[] values, string[] signatures, bytes[] calldatas, uint256 startBlock, uint256 endBlock, string description)",
]);

/** The draft author proposes a zero-value call to their own dev address. */
export async function proposeDraft(description: string) {
  if (
    !["localhost", "127.0.0.1"].includes(new URL(rpc).hostname) ||
    (await client.getChainId()) !== chain.id
  ) {
    throw new Error(
      "Draft proposals require the local governance testnode (412346)"
    );
  }
  const { treasuryGovernor } = contracts();
  const account = privateKeyToAccount(DEV_WALLETS.drafts.key);
  const wallet = createWalletClient({ chain, account, transport: http() });
  const proposal = {
    account,
    address: treasuryGovernor,
    abi,
    functionName: "propose",
    args: [[account.address], [BigInt(0)], ["0x"], description],
  } as const;
  const gas = await client.estimateContractGas(proposal);
  const hash = await wallet.writeContract({
    ...proposal,
    gas: gas * BigInt(3),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [event] = parseEventLogs({
    abi,
    logs: receipt.logs,
    eventName: "ProposalCreated",
  });
  if (!event || receipt.status !== "success")
    throw new Error(`Proposal failed: ${hash}`);
  return {
    hash,
    proposalId: event.args.proposalId.toString(),
    governor: treasuryGovernor,
  };
}
