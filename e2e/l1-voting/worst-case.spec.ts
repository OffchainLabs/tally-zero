/**
 * Worst case, end to end: Arbitrum One governance is bricked by a bad upgrade, the rollup stops
 * confirming, then Arbitrum goes down completely (no blocks, no RPC) while the first vote locks
 * the snapshot on L1, the indexer loses Ethereum for a while, and the retryable carrying the fix is
 * never auto-redeemed. The DAO still recovers through L1 voting, with this frontend and the indexer
 * in use the whole time.
 *
 * Users do what users do through the UI (a Safe registering its L1 voter, then voting). The first
 * vote is always cast by script, so it runs with the other scripted steps (core proposals, rollup
 * admin, mining, timelocks) in the indexer repo (e2e/l1-voting/scenario.ts). The vote panel proves
 * against an Arbitrum RPC, so the Safe votes once Arbitrum is back, against the same stalled
 * assertion. Every step is checked on chain by the scenario, through the indexer API, and here in
 * the browser.
 *
 * Run it with e2e/l1-voting/run-worst-case.sh, which boots the whole stack.
 */
import { type Page, expect, test } from "@playwright/test";

import { createPublicClient, getAddress, http } from "viem";

import { L1ArbitrumGovernorAbi } from "../../data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "../../data/abis/L2StateMirrorAbi";
import { resolveDeployment } from "../../lib/l1-voting/deployment";
import { DEV_WALLETS } from "../fixtures/wallets";
import { recordedPage, saveVideos } from "./recording";
import { pairWithNamer } from "./registration-page";
import { claimThroughSafe, expectSafeHandoff, TEST_SAFE } from "./safe";
import {
  api,
  eventually,
  INDEXER,
  INDEXER_REPO,
  L1_CHAIN,
  L1_RPC,
  scenario,
  scenarioState,
  setIndexerL1Rpc,
} from "./scenario";

test.skip(!INDEXER_REPO, "set WORST_CASE_INDEXER_REPO (run-worst-case.sh)");
test.describe.configure({ mode: "serial" });
test.afterEach(async ({}, testInfo) => saveVideos(testInfo));

let deployment: { governor: string; l2DelegateMapping: `0x${string}` };
const safeVoter = DEV_WALLETS.candidates; // the L1 address the Safe registers in this run

const proposalPath = (id: string, tab?: string) =>
  `/proposal/${id}?govId=eip155:${L1_CHAIN}:${deployment.governor}${tab ? `&tab=${tab}` : ""}`;

async function recoveryId(): Promise<string> {
  return (await scenarioState()).recovery.proposalId as string;
}

async function expectStage(page: Page, type: string, status: string) {
  // Stages live on the L1 proposal page's Lifecycle tab.
  const lifecycle = page.getByRole("tab", { name: "Lifecycle" });
  await lifecycle.waitFor({ timeout: 120_000 });
  await lifecycle.click();
  await expect(
    page.locator(`[data-stage-type="${type}"]`).first()
  ).toHaveAttribute("data-stage-status", status, { timeout: 120_000 });
}

test("0. the stack is up and governance works", async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  await scenario("preflight");
  deployment = await api("/api/l1-voting/deployment");
  const page = await recordedPage(browser, null, "/proposals");
  await expect(page.getByText("L1", { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
});

test("1. a Safe delegate registers its L1 voter through the UI", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  deployment ??= await api("/api/l1-voting/deployment");
  // A real multisig: the baked Safe is 1-of-2, so make it 2-of-2 first. The signer's page says to
  // connect the Safe; the spec plays its signers: owner #2 approves, owner #1 executes.
  await scenario("safe-threshold", TEST_SAFE, 2);
  // A signer's own wallet can't set up the Safe's pair, so it comes in a link.
  const owner = await recordedPage(
    browser,
    DEV_WALLETS.profile,
    `/delegates/l1-registration?arbitrum=${TEST_SAFE}&ethereum=${safeVoter.address}`
  );
  await expectSafeHandoff(owner);
  await claimThroughSafe(
    TEST_SAFE,
    deployment.l2DelegateMapping,
    safeVoter.address as `0x${string}`,
    DEV_WALLETS.profile
  );
  await expect(owner.getByTestId("l1-reg-l2-claim")).toHaveAttribute(
    "data-names",
    new RegExp(safeVoter.address, "i"),
    { timeout: 120_000 }
  );
  await expect(owner.getByTestId("l1-reg-provable")).toContainText("Not yet");

  // The Safe's new voter accepts the Safe on Ethereum.
  const voter = await recordedPage(
    browser,
    safeVoter,
    "/delegates/l1-registration"
  );
  await pairWithNamer(voter, TEST_SAFE);
  await voter.getByTestId("l1-reg-l1-submit").click();
  await expect(voter.getByTestId("l1-reg-status")).toHaveAttribute(
    "data-status",
    "paired",
    { timeout: 120_000 }
  );

  // Once Arbitrum confirms the block, Ethereum can see the claim.
  await scenario("settle");
  // Open the Safe's pair from the link again: now paired.
  await owner.goto(
    `/delegates/l1-registration?arbitrum=${TEST_SAFE}&ethereum=${safeVoter.address}`
  );
  await expect(owner.getByTestId("l1-reg-status")).toHaveAttribute(
    "data-status",
    "paired",
    { timeout: 120_000 }
  );
  await expect(owner.getByTestId("l1-reg-provable")).toContainText("Yes", {
    timeout: 120_000,
  });
  const reg = await api(`/api/l1-voting/registrations/${TEST_SAFE}`);
  expect(reg.l2Claim.l1Address.toLowerCase()).toBe(
    safeVoter.address.toLowerCase()
  );
  expect(reg.l1Claimers.map((c: any) => c.l1Address.toLowerCase())).toContain(
    safeVoter.address.toLowerCase()
  );
});

test("2. a bad upgrade bricks the core governor", async ({ browser }) => {
  test.setTimeout(150 * 60_000);
  const brick = await scenario("brick");
  const state = await scenarioState();
  const indexed = await api(
    `/api/tally/proposals/${(await api("/api/tally/proposals")).find((p: any) => p.proposalId === state.brickProposalId)?.governorAddress}/${state.brickProposalId}`
  );
  expect(indexed.executionPhase).toBe("FULLY_EXECUTED");
  const page = await recordedPage(browser, null, "/proposals");
  await expect(page.getByText("governor upgrade").first()).toBeVisible({
    timeout: 60_000,
  });
  expect(brick.checks.map((c) => c.check)).toContain(
    "core governor reverts every call"
  );
});

test("3. the rollup stalls: no new confirmed state", async () => {
  test.setTimeout(30 * 60_000);
  await scenario("stall");
});

test("4. an L1 proposal to restore the governor goes up during the stall", async ({
  browser,
}) => {
  test.setTimeout(60 * 60_000);
  await scenario("propose");
  const id = await recoveryId();
  const page = await recordedPage(browser, null, proposalPath(id));
  await expect(page.getByTestId("l1-proposal-page")).toBeVisible({
    timeout: 120_000,
  });
  await expect(page.getByTestId("l1-proposal-state")).toHaveAttribute(
    "data-state",
    "ACTIVE",
    { timeout: 120_000 }
  );
  await expect(
    page.getByText("restore the core governor").first()
  ).toBeVisible();
});

test("5. Arbitrum goes down completely: no blocks, no batches, no RPC", async () => {
  test.setTimeout(30 * 60_000);
  // The sequencer and validator are frozen (not killed): nothing is produced and the L2 RPC never
  // answers, and the indexer, this frontend and L1 voting have to carry on without it.
  await scenario("halt-l2");
  const health = await fetch(`${INDEXER}/health`).catch(() => null);
  expect(health?.ok, "indexer still serving").toBe(true);
});

test("6. the first vote is cast by script with Arbitrum down, and locks the snapshot", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const id = await recoveryId();
  // dev2 (DEV_WALLETS.second) votes For through the indexer's proof cache: no Arbitrum RPC answers.
  await scenario("vote", 2, 1);

  const state = await scenarioState();
  const p = await eventually("snapshot locked and vote indexed", async () => {
    const row = await api(
      `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}`
    );
    const votes = await api<any[]>(
      `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}/votes`
    );
    return row.snapshotLocked && votes.length >= 1 ? { row, votes } : null;
  });
  expect(p.votes[0].delegate).toBe(DEV_WALLETS.second.address.toLowerCase());
  // Check the lock independently of the indexer, at a single Ethereum block.
  if (!L1_RPC) throw new Error("Set ARBITRUM_TESTNODE_L1_RPC_URL");
  const l1 = createPublicClient({ transport: http(L1_RPC) });
  const governor = getAddress(deployment.governor);
  const { stateMirror } = await resolveDeployment(l1, governor);
  const blockNumber = await l1.getBlockNumber();
  const proposal = {
    address: governor,
    abi: L1ArbitrumGovernorAbi,
    args: [BigInt(id)],
    blockNumber,
  } as const;
  const [locked, snapshot] = await Promise.all([
    l1.readContract({ ...proposal, functionName: "proposalSnapshotLocked" }),
    l1.readContract({ ...proposal, functionName: "proposalSnapshot" }),
  ]);
  expect(locked).toBe(true);
  const assertionHash = await l1.readContract({
    address: stateMirror,
    abi: L2StateMirrorAbi,
    functionName: "getAssertionHashAt",
    args: [snapshot],
    blockNumber,
  });
  expect(assertionHash).toBe(state.stalledAssertion);
  const page = await recordedPage(browser, null, proposalPath(id));
  await page.getByRole("tab", { name: "Voters" }).click({ timeout: 120_000 });
  await expect(page.getByTestId("l1-proposal-voters")).toContainText(
    DEV_WALLETS.second.address.slice(0, 6),
    { timeout: 120_000, ignoreCase: true }
  );
});

test("7. Arbitrum comes back with its history intact, and the indexer catches up", async () => {
  test.setTimeout(30 * 60_000);
  await scenario("resume-l2");
});

test("8. the Safe votes through its L1 voter in the UI, the rollup still stalled", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const id = await recoveryId();
  const page = await recordedPage(browser, safeVoter, proposalPath(id));
  const panel = page.getByTestId("l1-vote-panel");
  // Step 1 linked this address to the Safe on Ethereum, so the panel votes for the Safe and offers
  // no other delegate.
  await expect(panel.getByTestId("l1-vote-as")).toHaveAttribute(
    "data-linked",
    "true",
    { timeout: 120_000 }
  );
  await expect(panel.getByTestId("l1-vote-as")).toContainText(
    TEST_SAFE.slice(0, 6),
    { ignoreCase: true }
  );
  await expect(panel.getByTestId("l1-vote-power")).toContainText("5,000,000", {
    timeout: 120_000,
  });
  await panel.getByTestId("l1-vote-support-for").click();
  await panel.getByTestId("l1-vote-submit").click();
  await expect(panel.getByTestId("l1-vote-done")).toBeVisible({
    timeout: 15 * 60_000,
  });
  await eventually("the Safe's vote is indexed", async () => {
    const votes = await api<any[]>(
      `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}/votes`
    );
    return votes.some(
      (v) =>
        v.voter === safeVoter.address.toLowerCase() &&
        v.delegate === TEST_SAFE.toLowerCase()
    );
  });
});

test("9. the indexer loses Ethereum; a vote lands anyway and is indexed on recovery", async () => {
  test.setTimeout(30 * 60_000);
  const id = await recoveryId();
  const outageVoteIndexed = async () =>
    (
      await api<any[]>(
        `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}/votes`
      )
    ).some((v) => v.voter === "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
  await setIndexerL1Rpc(false);
  try {
    await scenario("direct-vote", 0, 1);
    // With no Ethereum RPC, the indexer can't have the vote yet.
    for (let check = 0; check < 6; check++) {
      await new Promise((r) => setTimeout(r, 5_000));
      expect(await outageVoteIndexed(), "vote indexed during the outage").toBe(
        false
      );
    }
    const health = await fetch(`${INDEXER}/health`).catch(() => null);
    expect(health?.ok, "indexer still serving during the outage").toBe(true);
  } finally {
    await setIndexerL1Rpc(true);
  }
  await eventually("the outage vote is indexed", outageVoteIndexed, 600_000);
});

test("10. the rollup recovers", async () => {
  test.setTimeout(30 * 60_000);
  await scenario("unstall");
});

test("11. the proposal passes and executes on Ethereum; the retryable waits", async ({
  browser,
}) => {
  test.setTimeout(60 * 60_000);
  await scenario("finish");
  const id = await recoveryId();
  const page = await recordedPage(browser, null, proposalPath(id));
  await expectStage(page, "L1_TIMELOCK", "COMPLETED");
  await expectStage(page, "RETRYABLE_EXECUTED", "PENDING");
});

test("12. the stuck retryable is redeemed by hand; the page shows it and the governor is restored", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const id = await recoveryId();
  // The page shows the stuck ticket; redeeming it is an operator's script, as
  // proposal pages execute nothing.
  const page = await recordedPage(browser, null, proposalPath(id));
  const lifecycle = page.getByRole("tab", { name: "Lifecycle" });
  await lifecycle.waitFor({ timeout: 120_000 });
  await lifecycle.click();
  const leg = page.locator("[data-ticket-id]").first();
  await expect(leg).toHaveAttribute("data-status", "REDEEMABLE", {
    timeout: 180_000,
  });
  // The scenario redeems it, then confirms on chain and through the API.
  await scenario("redeem");
  await expectStage(page, "RETRYABLE_EXECUTED", "COMPLETED");
  await expect(leg).toHaveAttribute("data-status", "REDEEMED", {
    timeout: 180_000,
  });
  const row = await api(
    `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}`
  );
  expect(row.executionPhase).toBe("FULLY_EXECUTED");
});

test("13. core governance runs end to end again", async ({ browser }) => {
  test.setTimeout(150 * 60_000);
  await scenario("continue");
  const page = await recordedPage(browser, null, "/proposals");
  await expect(page.getByText("business as usual").first()).toBeVisible({
    timeout: 60_000,
  });
});

test("14. a full re-index reproduces what the live indexer served", async () => {
  test.setTimeout(60 * 60_000);
  await scenario("reindex-check");
});
