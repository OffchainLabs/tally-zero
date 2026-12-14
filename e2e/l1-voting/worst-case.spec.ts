/* eslint-disable no-process-env */
/**
 * Worst case, end to end: Arbitrum One governance is bricked by a bad upgrade, the rollup stops
 * confirming, then Arbitrum goes down completely (no blocks, no RPC) while the first vote locks
 * the snapshot on L1, the indexer loses Ethereum for a while, and the retryable carrying the fix is
 * never auto-redeemed. The DAO still recovers through L1 voting, with this frontend and the indexer
 * in use the whole time.
 *
 * EOAs and Safes pair their addresses and vote through the UI. The first vote is scripted
 * alongside the core proposals, rollup administration, mining, and timelocks. After the Arbitrum
 * RPC comes back, the browser proves votes against the assertion locked during the stall. The
 * scenario checks both chains and the spec checks the indexer API and browser.
 *
 * Run it with e2e/l1-voting/run-worst-case.sh, which boots the whole stack.
 */
import { type Page, expect, test } from "@playwright/test";
import type { Address } from "viem";

import { DEV_WALLETS } from "../fixtures/wallets";
import { recordedPage, saveVideos } from "./recording";
import { chooseSide, prepareSafeStep1 } from "./registration-page";
import { useSafeWallet } from "./safe-wallet";
import {
  INDEXER_REPO,
  scenario,
  scenarioState,
  setIndexerL1Rpc,
} from "./scenario";

const INDEXER = process.env.GOVERNANCE_INDEXER_URL ?? "http://localhost:42069";
const L1_CHAIN = 1337;

test.skip(!INDEXER_REPO, "set WORST_CASE_INDEXER_REPO (run-worst-case.sh)");
test.describe.configure({ mode: "serial" });
test.afterEach(async ({}, testInfo) => saveVideos(testInfo));

async function api<T = any>(path: string): Promise<T> {
  const res = await fetch(`${INDEXER}${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return (await res.json()) as T;
}

async function eventually<T>(
  label: string,
  probe: () => Promise<T | null | false | undefined>,
  timeoutMs = 300_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`timed out: ${label}${last ? ` (${String(last)})` : ""}`);
}

let deployment: { governor: string; l2DelegateMapping: string };
const safe = "0x8Df5b801aD8FD2F9589c284979e6795f418A5c9B"; // baked test Safe (owners dev1, dev2)
const safeVoter = DEV_WALLETS.candidates; // the L1 address the Safe registers in this run
const ownerWallet = DEV_WALLETS.profile;
const eoaDelegate = DEV_WALLETS.drafts;
const registrationPath = "/delegates/l1-registration";
const pairingPath = (delegate: Address, voter: Address) =>
  `${registrationPath}?arbitrum=${delegate}&ethereum=${voter}`;
let l2Safe: Address;
let l1SafeForEoa: Address;
let l1SafeForSafe: Address;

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

async function newSafe(layer: "l1" | "l2") {
  const { checks } = await scenario("new-safe", layer);
  return (checks as unknown as { address: Address }).address;
}

async function expectL2Claim(page: Page, voter: Address) {
  await expect(page.getByTestId("l1-reg-l2-claim")).toHaveAttribute(
    "data-names",
    new RegExp(voter, "i"),
    { timeout: 120_000 }
  );
}

async function acceptOnL1(page: Page) {
  await page.getByTestId("l1-reg-l1-submit").click();
  await expect(page.getByTestId("l1-reg-status")).toHaveAttribute(
    "data-status",
    "paired",
    { timeout: 120_000 }
  );
}

test("1. Safe owners keep the selected pairing and connected Safes pair and sign in", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  // One EOA has a mapping of its own and is an owner of both Arbitrum Safes.
  await scenario("l2-claim", ownerWallet.key, ownerWallet.address);
  await scenario("safe-threshold", safe, 2);
  l2Safe = await newSafe("l2");
  l1SafeForEoa = await newSafe("l1");
  l1SafeForSafe = await newSafe("l1");

  const owner = await recordedPage(
    browser,
    null,
    pairingPath(safe, safeVoter.address),
    (page) =>
      page.addInitScript((key) => {
        window.__TEST_WALLET_KEY__ =
          sessionStorage.getItem("test-pairing-wallet") ?? key;
      }, ownerWallet.key)
  );
  const approver = await recordedPage(
    browser,
    DEV_WALLETS.second,
    pairingPath(safe, safeVoter.address)
  );
  for (const page of [owner, approver]) {
    await expect(page.getByTestId("l1-reg-delegate")).toHaveAttribute(
      "data-value",
      safe
    );
    await prepareSafeStep1(page);
  }
  const safeTxHash = (await owner
    .getByTestId("safe-tx-hash")
    .textContent())!.trim();
  await expect(owner.getByTestId("safe-approvals")).toContainText("0 of 2");
  await expect(owner.getByTestId("safe-execute")).toBeDisabled();
  await expect(approver.getByTestId("safe-tx-hash")).toHaveText(safeTxHash);
  await approver.getByTestId("safe-approve").click();
  await expect(owner.getByTestId("safe-approvals")).toContainText("1 of 2", {
    timeout: 60_000,
  });
  await owner.getByTestId("safe-execute").click();
  await expectL2Claim(owner, safeVoter.address);

  // An owner opens on their own votes and can resume the saved Safe pairing.
  await expect(owner).toHaveURL(/\/delegates\/l1-registration$/);
  await owner.reload();
  const ownerChoice = owner.getByTestId(
    `l1-reg-whose-${ownerWallet.address.toLowerCase()}`
  );
  const safeChoice = owner.getByTestId(`l1-reg-whose-${safe.toLowerCase()}`);
  await expect(ownerChoice).toHaveAttribute("aria-checked", "true");
  await safeChoice.click();
  await expect(safeChoice).toHaveAttribute("aria-checked", "true");
  const delegateRow = owner.getByTestId("l1-reg-delegate");
  await expect(delegateRow).toHaveAttribute("data-value", safe);
  await expect(delegateRow.locator("..")).toContainText("5M ARB");
  await expect(owner.getByTestId("l1-reg-l1-voter")).toHaveAttribute(
    "data-value",
    safeVoter.address
  );

  // Switch the connected wallet in the same browser session. The URL's pair
  // has already been saved, so the EOA must still be acting on the Safe's pair.
  await expect(owner).toHaveURL(/\/delegates\/l1-registration$/);
  await owner.evaluate(
    (key) => sessionStorage.setItem("test-pairing-wallet", key),
    safeVoter.key
  );
  await owner.reload();
  await expect(owner.getByTestId("l1-reg-delegate")).toHaveAttribute(
    "data-value",
    safe
  );
  await acceptOnL1(owner);

  await owner.evaluate(() => sessionStorage.removeItem("test-pairing-wallet"));
  await owner.goto(pairingPath(l2Safe, l1SafeForSafe));
  await expect(owner.getByTestId("l1-reg-delegate")).toHaveAttribute(
    "data-value",
    l2Safe
  );
  await expect(owner.getByTestId("l1-reg-safe-prepare")).toBeVisible();

  const directSafe = await recordedPage(
    browser,
    null,
    "/delegates/register",
    (page) => useSafeWallet(page, l2Safe, "l2")
  );
  await directSafe.getByTestId("siwe-sign-in").click({ timeout: 120_000 });
  await expect(directSafe.getByTestId("siwe-address")).toContainText(l2Safe, {
    ignoreCase: true,
    timeout: 120_000,
  });
  await directSafe.goto(registrationPath);
  await chooseSide(directSafe, "l1-reg-l1-voter", l1SafeForSafe);
  await directSafe.getByTestId("l1-reg-l2-submit").click();
  await expectL2Claim(directSafe, l1SafeForSafe);
  await expect(directSafe.getByTestId("l1-reg-safe-prepare")).toHaveCount(0);

  const eoa = await recordedPage(browser, eoaDelegate, registrationPath);
  await chooseSide(eoa, "l1-reg-l1-voter", l1SafeForEoa);
  await eoa.getByTestId("l1-reg-l2-submit").click();
  await expectL2Claim(eoa, l1SafeForEoa);

  for (const [delegate, voter] of [
    [l2Safe, l1SafeForSafe],
    [eoaDelegate.address, l1SafeForEoa],
  ] as const) {
    const page = await recordedPage(
      browser,
      null,
      pairingPath(delegate, voter),
      (p) => useSafeWallet(p, voter, "l1")
    );
    await acceptOnL1(page);
  }

  await scenario("settle");
  for (const [delegate, voter] of [
    [safe, safeVoter.address],
    [l2Safe, l1SafeForSafe],
    [eoaDelegate.address, l1SafeForEoa],
    [ownerWallet.address, ownerWallet.address],
  ] as const) {
    const reg = await api(`/api/l1-voting/registrations/${delegate}`);
    expect(reg.l2Claim.l1Address.toLowerCase()).toBe(voter.toLowerCase());
    expect(reg.l2ClaimProvable).toBe(true);
    if (delegate !== ownerWallet.address) {
      expect(
        reg.l1Claimers.map((c: any) => c.l1Address.toLowerCase())
      ).toContain(voter.toLowerCase());
    }
  }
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
  await scenario("halt-l2", safe, l2Safe, eoaDelegate.address);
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
  // Locked to the stalled assertion: voting carried on with the last confirmed state.
  const plan = await api(
    `/api/l1-voting/vote-plan/${id}?delegate=${safe}&l1Voter=${safeVoter.address}`
  );
  expect(plan.assertionHash).toBe(state.stalledAssertion);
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

const browserVoters = [
  {
    name: "EOA to EOA",
    delegate: () => ownerWallet.address,
    wallet: ownerWallet,
  },
  { name: "Safe to EOA", delegate: () => safe, wallet: safeVoter },
  {
    name: "EOA to Safe",
    delegate: () => eoaDelegate.address,
    safeVoter: () => l1SafeForEoa,
  },
  {
    name: "Safe to Safe",
    delegate: () => l2Safe,
    safeVoter: () => l1SafeForSafe,
  },
];

for (const entry of browserVoters) {
  test(`8. ${entry.name} votes in the UI while rollup confirmations are stalled`, async ({
    browser,
  }) => {
    test.setTimeout(30 * 60_000);
    const id = await recoveryId();
    const delegate = entry.delegate();
    const voter = entry.safeVoter?.() ?? entry.wallet!.address;
    const queued: (() => Promise<void>)[] = [];
    const page = await recordedPage(
      browser,
      entry.wallet ?? null,
      proposalPath(id),
      entry.safeVoter
        ? (p) =>
            useSafeWallet(p, voter, "l1", (execute) => queued.push(execute))
        : undefined
    );
    const panel = page.getByTestId("l1-vote-panel");
    const route = panel.getByTestId("l1-vote-as-route");
    for (const [label, address] of [
      ["Voting wallet", voter],
      ["Voting power from", delegate],
    ]) {
      const row = route
        .getByText(label, { exact: true })
        .locator("xpath=following-sibling::dd");
      await expect(row.locator(`a[title="${address}" i]`)).toBeVisible({
        timeout: 120_000,
      });
    }
    const steps = panel.getByTestId("l1-vote-steps");
    for (const kind of ["votes", "address", "claim", "vote"]) {
      await expect(steps.locator(`[data-kind="${kind}"]`)).toBeVisible();
    }
    await panel.getByTestId("l1-vote-support-for").click();
    const submit = panel.getByTestId("l1-vote-submit");
    if (entry.safeVoter) {
      for (const kind of ["votes", "vote"]) {
        await submit.click();
        await expect(panel.getByTestId("l1-vote-queued")).toBeVisible();
        await expect(steps.locator(`[data-kind="${kind}"]`)).toHaveAttribute(
          "data-status",
          "queued"
        );
        expect(queued).toHaveLength(1);
        await queued.shift()!();
        if (kind === "votes") {
          await expect(steps.locator('[data-kind="votes"]')).toHaveAttribute(
            "data-status",
            "before",
            { timeout: 120_000 }
          );
        }
      }
      await expect(panel.getByTestId("l1-vote-blocked")).toContainText(
        "This address has already voted",
        { timeout: 120_000 }
      );
    } else {
      await submit.click();
    }
    if (!entry.safeVoter) {
      await expect(panel.getByTestId("l1-vote-done")).toBeVisible({
        timeout: 15 * 60_000,
      });
    }
    await eventually(`the ${entry.name} vote is indexed`, async () => {
      const votes = await api<any[]>(
        `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}/votes`
      );
      return votes.some(
        (v) =>
          v.voter === voter.toLowerCase() &&
          v.delegate === delegate.toLowerCase() &&
          BigInt(v.weight) > BigInt(0)
      );
    });
  });
}

test("9. the indexer loses Ethereum; a vote lands anyway and is indexed on recovery", async () => {
  test.setTimeout(30 * 60_000);
  const id = await recoveryId();
  await setIndexerL1Rpc(false);
  try {
    await scenario("direct-vote", 0, 1);
    await new Promise((r) => setTimeout(r, 30_000));
    const health = await fetch(`${INDEXER}/health`).catch(() => null);
    expect(health?.ok, "indexer still serving during the outage").toBe(true);
  } finally {
    await setIndexerL1Rpc(true);
  }
  await eventually(
    "the outage vote is indexed",
    async () => {
      const votes = await api<any[]>(
        `/api/tally/proposals/${deployment.governor.toLowerCase()}/${id}/votes`
      );
      return votes.some(
        (v) => v.voter === "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
      );
    },
    600_000
  );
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
