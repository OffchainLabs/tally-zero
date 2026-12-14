import { expect, type Page } from "@playwright/test";

type SideTestId = "l1-reg-delegate" | "l1-reg-l1-voter";

/**
 * Choose one side of the pair on the registration page the way a user does: open its input
 * ("Change", or "Another … address" at the end of a list), type the address, Continue.
 */
export async function chooseSide(
  page: Page,
  side: SideTestId,
  address: string
): Promise<void> {
  const input = page.getByTestId(`${side}-input`);
  const change = page.getByTestId(`${side}-change`);
  // The page works out which side this wallet is on first (a Safe's owners load after it).
  await expect(input.or(change)).toBeVisible({ timeout: 120_000 });
  if (!(await input.isVisible())) await change.click();
  await input.fill(address);
  await page.getByTestId(`${side}-continue`).click();
}

/**
 * As a Safe owner, start the Safe's step 1 on Arbitrum One. When the step replaces or removes the
 * Ethereum address the Safe names today, the page asks first ("Replace it" or "Remove it", once per
 * page and pair); confirm that, then prepare the Safe transaction.
 */
export async function prepareSafeStep1(page: Page): Promise<void> {
  const confirm = page.getByTestId("l1-reg-arbitrum-replace-confirm");
  const prepare = page.getByTestId("l1-reg-safe-prepare");
  await expect(confirm.or(prepare)).toBeVisible({ timeout: 120_000 });
  if (await confirm.isVisible()) await confirm.click();
  await prepare.click();
}

/**
 * On an Ethereum wallet's registration page, vote with the Arbitrum One address that named it.
 * The page opens on the wallet's own voting power and lists each address that named it under
 * "Voting power from"; this picks that row.
 */
export async function pairWithNamer(
  page: Page,
  arbitrum: string
): Promise<void> {
  const row = page.locator(
    `[data-testid="l1-reg-source"][data-arbitrum="${arbitrum}" i]`
  );
  await expect(row).toBeVisible({ timeout: 120_000 });
  if ((await row.getAttribute("aria-checked")) !== "true") await row.click();
  await expect(
    page.locator(`[data-testid="l1-reg-delegate"][data-value="${arbitrum}" i]`)
  ).toBeVisible();
}
