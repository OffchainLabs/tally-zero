import { expect, type Page } from "@playwright/test";

export function panelOf(p: Page) {
  return p.getByTestId("l1-vote-panel");
}

export async function vote(p: Page, support: "for" | "against" | "abstain") {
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
