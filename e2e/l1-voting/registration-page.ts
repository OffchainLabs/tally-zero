import { expect, type Page } from "@playwright/test";

type SideTestId = "l1-reg-delegate" | "l1-reg-l1-voter";

/**
 * Choose one side of the pair on the registration page the way a user does: open its input
 * (Change, or on a same-address wallet one of the two "voting with other addresses" choices),
 * type the address, Continue.
 */
export async function chooseSide(
  page: Page,
  side: SideTestId,
  address: string
): Promise<void> {
  const input = page.getByTestId(`${side}-input`);
  const change = page.getByTestId(`${side}-change`);
  const elsewhere = page.getByTestId(
    side === "l1-reg-delegate"
      ? "l1-reg-votes-elsewhere"
      : "l1-reg-vote-elsewhere"
  );
  // The page works out which side this wallet is on first (a Safe's owners load after it).
  await expect(input.or(change).or(elsewhere)).toBeVisible({
    timeout: 120_000,
  });
  if (!(await input.isVisible())) {
    if (await change.isVisible()) await change.click();
    else await elsewhere.click();
  }
  await input.fill(address);
  await page.getByTestId(`${side}-continue`).click();
}
