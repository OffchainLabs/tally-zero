/* eslint-disable no-process-env */
/**
 * Every L1 voting case a delegate can meet, in the browser, recorded. Each case gets fresh
 * delegates and proposals from the indexer repo's scenario CLI, then the UI is driven and checked
 * against the chain and the indexer API.
 *
 *   Registration  EOA status; an EOA naming a separate voting address on Arbitrum One;
 *                 confirmation; accepting on Ethereum; a Safe revoking; a Safe registering
 *                 too late for a locked snapshot
 *   Voting        a pending proposal; waiting for the scripted first vote, then voting; a
 *                 wallet that rejects; a separate voting address; nothing left to prove;
 *                 already voted; no power; voting while the indexer is down (the panel never
 *                 uses it)
 *   Outcomes      defeated; short of quorum; cancelled in the timelock; executed
 *
 * Runs on the stack e2e/l1-voting/run-worst-case.sh boots (PERMUTATIONS=1).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { expect, test, type Page } from "@playwright/test";

import { recordedPage, saveVideos, type Wallet } from "./recording";
import {
  chooseSide,
  pairWithNamer,
  prepareSafeStep1,
} from "./registration-page";
import { INDEXER_REPO, scenario } from "./scenario";

const INDEXER = process.env.GOVERNANCE_INDEXER_URL ?? "http://localhost:42069";
const L1_CHAIN = 1337;
const SAFE = "0x8Df5b801aD8FD2F9589c284979e6795f418A5c9B";
const SAFE_OWNER_1 = {
  key: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
};
const ZERO = "0x0000000000000000000000000000000000000000";

test.skip(!INDEXER_REPO, "set WORST_CASE_INDEXER_REPO (run-worst-case.sh)");
test.describe.configure({ mode: "serial" });
test.afterEach(async ({}, testInfo) => saveVideos(testInfo));

/** Run a scenario command and return what it produced. */
async function sc<T = any>(step: string, ...args: (string | number)[]) {
  return (await scenario(step, ...args)).checks as unknown as T;
}

async function api<T = any>(path: string): Promise<T> {
  const res = await fetch(`${INDEXER}${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return (await res.json()) as T;
}

let governor = "";
const page = (id: string) =>
  `/proposal/${id}?govId=eip155:${L1_CHAIN}:${governor}`;
const proposal = (id: string) =>
  api(`/api/tally/proposals/${governor.toLowerCase()}/${id}`);
const votes = (id: string) =>
  api<any[]>(`/api/tally/proposals/${governor.toLowerCase()}/${id}/votes`);

async function until<T>(
  label: string,
  probe: () => Promise<T | null | false>,
  ms = 300_000
) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await probe().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`timed out: ${label}`);
}

/** Kill the orchestrator's indexer process; its supervisor brings it back after a pause. */
async function killIndexer() {
  await promisify(execFile)("pkill", ["-f", "start --schema worst_case_"]);
}

function panelOf(p: Page) {
  return p.getByTestId("l1-vote-panel");
}

async function vote(p: Page, support: "for" | "against" | "abstain") {
  const panel = panelOf(p);
  await expect(panel.getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  await panel.getByTestId(`l1-vote-support-${support}`).click();
  await panel.getByTestId("l1-vote-submit").click();
  await expect(panel.getByTestId("l1-vote-done")).toBeVisible({
    timeout: 10 * 60_000,
  });
}

async function expectBlocker(p: Page, code: string) {
  await expect(
    panelOf(p).locator(`[data-testid="l1-vote-blocked"][data-code="${code}"]`)
  ).toBeVisible({ timeout: 120_000 });
  await expect(panelOf(p).getByTestId("l1-vote-submit")).toHaveCount(0);
}

/** Vote for a delegate other than the one the connected address claimed on Ethereum. */
async function chooseDelegate(p: Page, delegate: string) {
  await panelOf(p).getByTestId("l1-vote-change").click({ timeout: 120_000 });
  await panelOf(p).getByTestId("l1-vote-delegate-input").fill(delegate);
}

async function expectState(p: Page, state: string) {
  await expect(p.getByTestId("l1-proposal-state")).toHaveAttribute(
    "data-state",
    state,
    {
      timeout: 180_000,
    }
  );
}

async function expectStage(p: Page, type: string, status: string) {
  const lifecycle = p.getByRole("tab", { name: "Lifecycle" });
  await lifecycle.waitFor({ timeout: 120_000 });
  await lifecycle.click();
  await expect(
    p.locator(`[data-stage-type="${type}"]`).first()
  ).toHaveAttribute("data-stage-status", status, { timeout: 180_000 });
}

// Accounts and proposals shared across the serial cases.
const w: Record<string, Wallet> = {};
const ids: Record<string, string> = {};
const descriptions: Record<string, string> = {};

test("setup: fresh delegates for every case", async () => {
  test.setTimeout(30 * 60_000);
  governor = (await api("/api/l1-voting/deployment")).governor;
  for (const name of [
    "sep",
    "first",
    "later",
    "reject",
    "proven",
    "outage",
    "small",
  ])
    w[name] = await sc("new-delegate");
  w.sepVoter = await sc("new-l1-account");
  w.powerless = await sc("new-l1-account");
  w.lateVoter = await sc("new-l1-account");
});

test("registration: an EOA names a separate voting address, which accepts on Ethereum", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const owner = await recordedPage(
    browser,
    w.sep,
    "/delegates/l1-registration"
  );
  await expect(owner.getByTestId("l1-reg-status")).toHaveAttribute(
    "data-status",
    "same",
    { timeout: 120_000 }
  );
  await chooseSide(owner, "l1-reg-l1-voter", w.sepVoter.address);
  await owner.getByTestId("l1-reg-l2-submit").click();
  await expect(owner.getByTestId("l1-reg-l2-claim")).toHaveAttribute(
    "data-names",
    new RegExp(w.sepVoter.address, "i"),
    { timeout: 120_000 }
  );
  await expect(owner.getByTestId("l1-reg-provable")).toContainText("Not yet");
  await sc("settle");
  await expect(owner.getByTestId("l1-reg-provable")).toContainText("Yes", {
    timeout: 120_000,
  });

  const voter = await recordedPage(
    browser,
    w.sepVoter,
    "/delegates/l1-registration"
  );
  await pairWithNamer(voter, w.sep.address);
  await voter.getByTestId("l1-reg-l1-submit").click();
  await expect(voter.getByTestId("l1-reg-status")).toHaveAttribute(
    "data-status",
    "paired",
    { timeout: 120_000 }
  );
  await expect
    .poll(
      async () => {
        const reg = await api(`/api/l1-voting/registrations/${w.sep.address}`);
        return reg.l1Claimers.map((c: any) => c.l1Address.toLowerCase());
      },
      { timeout: 120_000 }
    )
    .toContain(w.sepVoter.address.toLowerCase());
});

test("voting: a pending proposal cannot be voted on yet", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  const pending = await sc("propose-l1", "pending case");
  const p = await recordedPage(browser, w.first, page(pending.proposalId));
  await expectState(p, "PENDING");
  await expectBlocker(p, "NOT_STARTED");
});

test("voting: the panel waits for the scripted first vote, then votes", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const main = await sc("propose-l1", "main voting case", "active");
  ids.main = main.proposalId;
  const later = await recordedPage(browser, w.later, page(ids.main));
  await expectState(later, "ACTIVE");
  // Nobody has locked the snapshot: the site sends no checkpoint or lock, it waits.
  await expectBlocker(later, "NOT_LOCKED");
  // The first voter's script checkpoints, proves the shared values and locks.
  await sc("vote-as", w.first.key, 1, ids.main);
  await vote(later, "against");
  await until("both votes and the lock indexed", async () => {
    const [row, v] = [await proposal(ids.main), await votes(ids.main)];
    return row.snapshotLocked && v.length >= 2;
  });
});

test("voting: a wallet that rejects can retry and vote", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  const p = await recordedPage(browser, w.reject, page(ids.main));
  const panel = panelOf(p);
  await expect(panel.getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  await p.evaluate(() => {
    (
      window as unknown as { __TEST_WALLET_REJECT__?: number }
    ).__TEST_WALLET_REJECT__ = 1;
  });
  await panel.getByTestId("l1-vote-submit").click();
  await expect(panel.getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  await expect(panel.getByTestId("l1-vote-done")).toHaveCount(0);
  await vote(p, "for");
});

test("voting: a separate voting address votes with its delegate's power", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  // The voting address claimed its delegate on Ethereum during registration, so the panel
  // votes for that delegate without being told.
  const p = await recordedPage(browser, w.sepVoter, page(ids.main));
  await expect(panelOf(p).getByTestId("l1-vote-power")).toContainText(
    "2,000,000",
    {
      timeout: 120_000,
    }
  );
  await vote(p, "against");
  await until("credited to the delegate", async () =>
    (await votes(ids.main)).some(
      (v) =>
        v.voter === w.sepVoter.address.toLowerCase() &&
        v.delegate === w.sep.address.toLowerCase()
    )
  );
});

test("voting: with every proof already in place, only the vote is left", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  await sc("prove-only", w.proven.key, ids.main);
  const p = await recordedPage(browser, w.proven, page(ids.main));
  const steps = panelOf(p).getByTestId("l1-vote-steps");
  // Every spec step still shows; the ones on chain say so.
  await expect(steps.locator("li")).toHaveCount(4, { timeout: 120_000 });
  for (const kind of ["votes", "address", "claim"])
    await expect(steps.locator(`[data-kind="${kind}"]`)).toHaveAttribute(
      "data-status",
      "before"
    );
  await expect(steps.locator('[data-kind="vote"]')).toHaveAttribute(
    "data-status",
    "todo"
  );
  await expect(panelOf(p).getByTestId("l1-vote-count")).toHaveText(
    "1 transaction"
  );
  await vote(p, "abstain");
});

test("voting: already voted, and no voting power, are refused with a reason", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  const voted = await recordedPage(browser, w.first, page(ids.main));
  await expectBlocker(voted, "ALREADY_VOTED");
  const none = await recordedPage(browser, w.powerless, page(ids.main));
  await expectBlocker(none, "NO_VOTING_POWER");
});

test("voting: the indexer goes down and the vote goes through anyway", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const p = await recordedPage(browser, w.outage, page(ids.main));
  await expect(panelOf(p).getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  // The orchestrator restarts a killed indexer after a 45s outage (run-worst-case.sh). The panel
  // reads only Ethereum and Arbitrum One, so the vote doesn't wait for it.
  await killIndexer();
  await vote(p, "for");
});

test("registration: a Safe revokes its voting address; a later claim misses a locked snapshot", async ({
  browser,
}) => {
  test.setTimeout(45 * 60_000);
  const owner = await recordedPage(
    browser,
    SAFE_OWNER_1,
    "/delegates/l1-registration"
  );
  await chooseSide(owner, "l1-reg-delegate", SAFE);

  async function safeClaim(l1Voter: string) {
    await chooseSide(owner, "l1-reg-l1-voter", l1Voter);
    await prepareSafeStep1(owner);
    const hash = (await owner
      .getByTestId("safe-tx-hash")
      .textContent())!.trim();
    const approvals = (await owner
      .getByTestId("safe-approvals")
      .textContent())!;
    if (/of 2/.test(approvals)) {
      await sc("safe-approve", SAFE, hash);
      // The page re-reads approvals on its own.
      await expect(owner.getByTestId("safe-approvals")).toContainText(
        "1 of 2",
        { timeout: 60_000 }
      );
    }
    await owner.getByTestId("safe-execute").click();
    await expect(owner.getByTestId("safe-tx-hash")).toHaveCount(0, {
      timeout: 120_000,
    });
  }

  // Revoke: claiming the zero address leaves nothing provable for the Safe. Confirm it, so the
  // next snapshot sees it.
  await safeClaim(ZERO);
  // Once the removal lands, step 1 is done and leaves the To do list.
  await expect(owner.getByTestId("l1-reg-nothing")).toHaveText(
    "Nothing to do. On Arbitrum One, this address names no Ethereum address.",
    { timeout: 120_000 }
  );
  await expect(owner.getByTestId("l1-reg-step-arbitrum")).toHaveCount(0);
  await sc("settle");

  // A proposal locks while the Safe has no voting address...
  const late = await sc("propose-l1", "late registration case", "active");
  ids.late = late.proposalId;
  await sc("vote-as", w.small.key, 1, ids.late);
  // ...then the Safe names one. It is too late for this snapshot.
  await safeClaim(w.lateVoter.address);
  await expect(owner.getByTestId("l1-reg-l2-claim")).toHaveAttribute(
    "data-names",
    new RegExp(w.lateVoter.address, "i"),
    {
      timeout: 120_000,
    }
  );
  const voter = await recordedPage(browser, w.lateVoter, page(ids.late));
  await chooseDelegate(voter, SAFE);
  await expectBlocker(voter, "NEEDS_L2_CLAIM");
});

test("outcomes: defeated, short of quorum, cancelled and executed proposals", async ({
  browser,
}) => {
  test.setTimeout(90 * 60_000);
  for (const name of ["defeated", "noQuorum", "cancelled", "executed"]) {
    const created = await sc("propose-l1", `${name} case`, "active");
    ids[name] = created.proposalId;
    descriptions[name] = created.description;
  }
  const whale =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  await sc("vote-as", whale, 0, ids.defeated);
  await sc("vote-as", w.small.key, 1, ids.noQuorum); // 2M ARB, far below quorum
  await sc("vote-as", whale, 1, ids.cancelled);
  await sc("vote-as", whale, 1, ids.executed);
  await sc("mine-through-voting", ids.executed);
  await sc("queue-cancel", descriptions.cancelled);
  await sc("queue-execute", descriptions.executed);

  const defeated = await recordedPage(browser, w.small, page(ids.defeated));
  await expectState(defeated, "DEFEATED");
  await expectBlocker(defeated, "CLOSED");
  await expect(defeated.locator('[data-stage-type="L1_TIMELOCK"]')).toHaveCount(
    0
  );

  const noQuorum = await recordedPage(browser, null, page(ids.noQuorum));
  await expectState(noQuorum, "DEFEATED");

  const cancelled = await recordedPage(browser, null, page(ids.cancelled));
  await expectState(cancelled, "CANCELED");
  await expectStage(cancelled, "L1_TIMELOCK", "CANCELED");

  const executed = await recordedPage(browser, null, page(ids.executed));
  await expectState(executed, "EXECUTED");
  await expectStage(executed, "L1_TIMELOCK", "COMPLETED");
  expect((await proposal(ids.executed)).executionPhase).toBe("FULLY_EXECUTED");
});
