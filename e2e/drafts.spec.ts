import type { Page } from "@playwright/test";

import { proposeDraft, useDraftWallet } from "./fixtures/draft-chain";
import { descriptionInput } from "./fixtures/proposal-form";
import { expect, test } from "./fixtures/test";
import { DEV_WALLETS } from "./fixtures/wallets";

async function openSaveDialog(page: Page, title: string) {
  const save = page.getByTestId("open-save-to-drafts");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByTestId("draft-title-input")).toHaveValue(title);
}

function draftRow(page: Page, title: string) {
  return page
    .getByTestId("drafts-list")
    .getByRole("listitem")
    .filter({
      has: page.getByText(title, { exact: true }),
    });
}

// The submitted record is immutable. Each run uses a new draft and proposal.
test("save, edit, publish, record a submission and reopen as a copy", async ({
  page: reader,
  signedInPage,
}) => {
  // Includes three browser contexts, cold page builds and a mined proposal.
  test.slow();
  const editor = await signedInPage("drafts", "/proposal/new", useDraftWallet);
  const title = `E2E draft ${Date.now()}`;
  const original = `# ${title}\n\nFirst version.`;
  const target = editor.getByLabel("Target", { exact: true });
  await descriptionInput(editor).fill(original);
  await target.fill(DEV_WALLETS.drafts.address);
  await openSaveDialog(editor, title);
  await editor.getByTestId("confirm-save-to-drafts").click();
  await expect(editor.getByText("Saved to your drafts.")).toBeVisible();

  await editor.goto("/drafts");
  const row = draftRow(editor, title);
  await row.getByRole("link", { name: "Continue editing" }).click();
  await expect(descriptionInput(editor)).toHaveValue(original);
  await expect(target).toHaveValue(DEV_WALLETS.drafts.address.toLowerCase());

  // Changing the heading must preserve the draft name and update the public body.
  const heading = `Revised ${title}`;
  const edited = `# ${heading}\n\nUpdated before publishing.`;
  await descriptionInput(editor).fill(edited);
  await openSaveDialog(editor, title);
  await editor.getByTestId("confirm-save-to-drafts").click();
  await expect(editor.getByText("Draft updated.")).toBeVisible();

  await editor.goto("/drafts");
  await row.getByTestId("publish-draft").click();
  await row.getByTestId("confirm-publish").click();
  await expect(editor.getByText(/share link is ready/)).toBeVisible();
  const view = row.getByRole("link", { name: "View", exact: true });
  await expect(view).toHaveAttribute("href", /^\/drafts\/shared\/.+/);
  const sharePath = (await view.getAttribute("href"))!;

  await reader.goto(sharePath);
  await expect(reader.getByTestId("shared-draft-title")).toHaveText(title);
  await expect(reader.getByRole("heading", { name: heading })).toBeVisible();
  await expect(reader.getByText("Updated before publishing.")).toBeVisible();
  await expect(reader.getByTestId("siwe-connect")).toBeVisible();
  await expect(reader.getByTestId("mark-submitted")).toHaveCount(0);

  // The author proposes on chain. A different signed-in wallet can record it.
  const { hash, proposalId, governor } = await proposeDraft(edited);
  const recorder = await signedInPage("second", sharePath, useDraftWallet);
  await expect(recorder.getByTestId("draft-governor")).toContainText(
    "Treasury Governor"
  );
  await recorder.getByTestId("draft-tx-hash").fill(hash);
  await recorder.getByTestId("draft-proposal-id").fill(proposalId);
  await expect(recorder.getByTestId("mark-submitted")).toBeEnabled();
  await recorder.getByTestId("mark-submitted").click();
  await expect(recorder.getByText(/marked submitted/)).toBeVisible();

  await recorder.reload();
  await expect(
    recorder.getByRole("heading", { name: "Submitted on chain" })
  ).toBeVisible();
  await expect(recorder.getByTestId("mark-submitted")).toHaveCount(0);
  await expect(
    recorder.getByRole("link", { name: "View transaction" })
  ).toHaveAttribute("href", new RegExp(`/${hash}$`));
  await expect(
    recorder.getByRole("link", { name: "View proposal" })
  ).toHaveAttribute(
    "href",
    `/proposal/${proposalId}?govId=eip155:42161:${governor.toLowerCase()}`
  );

  await editor.goto("/drafts");
  await expect(row).toContainText("Submitted");
  await expect(row.getByTestId("delete-draft")).toHaveCount(0);
  await expect(row.getByTestId("publish-draft")).toHaveCount(0);
  await row.getByRole("link", { name: "Open as copy" }).click();
  await expect(descriptionInput(editor)).toHaveValue(edited);
  await expect(editor.getByTestId("open-save-to-drafts")).toHaveText(
    "Save as new draft"
  );
  await openSaveDialog(editor, `${title} (copy)`);
});

test("deletes an unpublished draft", async ({ signedInPage }) => {
  const page = await signedInPage("drafts", "/proposal/new", useDraftWallet);
  const title = `E2E disposable ${Date.now()}`;
  await descriptionInput(page).fill(`# ${title}\n\nCreated to be deleted.`);
  await openSaveDialog(page, title);
  await page.getByTestId("confirm-save-to-drafts").click();
  await expect(page.getByText("Saved to your drafts.")).toBeVisible();

  await page.goto("/drafts");
  const row = draftRow(page, title);
  await row.getByTestId("delete-draft").click();
  await row.getByTestId("confirm-delete").click();
  await expect(page.getByText("Draft deleted.")).toBeVisible();
  await expect(row).toHaveCount(0);
});

test("refuses to save a draft with no description", async ({
  signedInPage,
}) => {
  const page = await signedInPage("drafts", "/proposal/new");
  const save = page.getByTestId("open-save-to-drafts");
  await expect(save).toBeDisabled();
  await expect(save).toHaveAttribute("title", /description/i);
});

test("an unknown share slug returns a missing-draft message", async ({
  page,
}) => {
  const slug = "definitely-not-a-real-slug";
  const response = page.waitForResponse(`**/api/drafts/shared/${slug}`);
  await page.goto(`/drafts/shared/${slug}`);
  expect((await response).status()).toBe(404);
  await expect(page.getByTestId("shared-draft-error")).toContainText(
    "This draft link is not valid."
  );
});
