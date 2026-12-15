/**
 * The indexer is UX only. The vote panel reads Ethereum and Arbitrum One itself and encodes every
 * transaction against the pinned deployment, so wrong indexer data can't misstate what a
 * proposal does, and with no indexer at all a delegate still votes.
 *
 *   Rewritten text     the proposal's description is rewritten: the page shows Ethereum's text,
 *                      flags the mismatch, and the delegate still votes on it
 *   No indexer         every indexer request fails: the page stands on Ethereum alone and the
 *                      delegate votes
 *
 * Runs on the stack e2e/l1-voting/run-worst-case.sh boots.
 */
import { expect, test, type Page } from "@playwright/test";

import { recordedPage, saveVideos, type Wallet } from "./recording";
import {
  api,
  eventually,
  INDEXER_REPO,
  L1_CHAIN,
  scenarioChecks,
} from "./scenario";

const INDEXER_PROXY = "**/api/governance-indexer/**";

test.skip(!INDEXER_REPO, "set WORST_CASE_INDEXER_REPO (run-worst-case.sh)");
test.describe.configure({ mode: "serial" });
test.afterEach(async ({}, testInfo) => saveVideos(testInfo));

let governor = "";
let proposalId = "";
const page = () =>
  `/proposal/${proposalId}?govId=eip155:${L1_CHAIN}:${governor}`;
const votes = () =>
  api<any[]>(
    `/api/tally/proposals/${governor.toLowerCase()}/${proposalId}/votes`
  );
const panelOf = (p: Page) => p.getByTestId("l1-vote-panel");
const w: Record<string, Wallet> = {};

test("setup: delegates and an active proposal", async () => {
  test.setTimeout(30 * 60_000);
  governor = (await api("/api/l1-voting/deployment")).governor;
  for (const name of ["first", "rewrite", "own"])
    w[name] = await scenarioChecks("new-delegate");
  // A confirmed assertion must cover their delegations, or the snapshot proves zero power.
  await scenarioChecks("settle");
  proposalId = (await scenarioChecks("propose-l1", "own rpcs case", "active"))
    .proposalId;
  // The first vote is always cast by script; it locks the snapshot the site's voters prove against.
  await scenarioChecks("vote-as", w.first!.key, 1, proposalId);
});

test("an indexer that rewrites the proposal's text is flagged, and the vote is on Ethereum's text", async ({
  browser,
}) => {
  test.setTimeout(20 * 60_000);
  const p = await recordedPage(browser, w.rewrite!, page(), (pg) =>
    pg.route(
      "**/api/governance-indexer/api/tally/proposals/**",
      async (route) => {
        const response = await route.fetch();
        const body = await response.json().catch(() => null);
        if (body && typeof body.description === "string") {
          body.description = "# Harmless housekeeping\n\nNothing to see.";
          await route.fulfill({ response, json: body });
        } else await route.fulfill({ response });
      }
    )
  );
  await expect(p.getByTestId("l1-proposal-mismatch")).toBeVisible({
    timeout: 120_000,
  });
  // The page shows what was proposed on Ethereum, not the indexer's story.
  await expect(p.locator("h1").first()).toContainText("own rpcs case");
  await expect(p.getByTestId("l1-proposal-mismatch")).not.toContainText(
    "disabled"
  );
  // The mismatch warns; it does not stop the vote on the text shown.
  const panel = panelOf(p);
  await expect(panel.getByTestId("l1-vote-stopped")).toHaveCount(0);
  await expect(panel.getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  await panel.getByTestId("l1-vote-support-for").click();
  await panel.getByTestId("l1-vote-submit").click();
  await expect(panel.getByTestId("l1-vote-done")).toBeVisible({
    timeout: 10 * 60_000,
  });
  await eventually("the vote is indexed", async () =>
    (await votes()).some((v) => v.voter === w.rewrite!.address.toLowerCase())
  );
});

test("with no indexer at all, a delegate votes", async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const p = await recordedPage(browser, w.own!, page(), (pg) =>
    pg.route(INDEXER_PROXY, (route) => route.abort("connectionrefused"))
  );
  await expect(p.getByTestId("l1-proposal-indexer-down")).toBeVisible({
    timeout: 120_000,
  });
  await expect(p.getByTestId("l1-proposal-verified")).toBeVisible();
  const panel = panelOf(p);
  await expect(panel.getByTestId("l1-vote-submit")).toBeEnabled({
    timeout: 120_000,
  });
  await panel.getByTestId("l1-vote-support-for").click();
  await panel.getByTestId("l1-vote-submit").click();
  await expect(panel.getByTestId("l1-vote-done")).toBeVisible({
    timeout: 10 * 60_000,
  });
  // The browser never reached the indexer; the indexer (up for everyone else) indexes the vote.
  await eventually("the vote is indexed", async () =>
    (await votes()).some((v) => v.voter === w.own!.address.toLowerCase())
  );
});
