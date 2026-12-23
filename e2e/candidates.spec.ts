import type { CandidateProfileVersion } from "@/lib/siwe/types";

import { expect, test } from "./fixtures/test";
import { DEV_WALLETS } from "./fixtures/wallets";

const EDITOR_PATH = "/security-council/candidate";

test.describe("candidate profiles", () => {
  test("shows the empty state when no election is indexed", async ({
    signedInPage,
  }) => {
    // The testnode already has an election. Override only the list for this UI case.
    const page = await signedInPage("candidates", "about:blank");
    await page.route("/api/governance-indexer/api/elections", (route) =>
      route.fulfill({ json: { elections: [] } })
    );
    await page.goto(EDITOR_PATH);

    await expect(
      page.getByText(/No elections have been indexed yet/)
    ).toBeVisible();
    await expect(page.getByTestId("candidate-save")).toHaveCount(0);
  });

  test("keeps a non-contender's profile read-only", async ({
    signedInPage,
  }) => {
    const page = await signedInPage("noVotingPower", EDITOR_PATH);
    await expect(page.getByTestId("candidate-blocked")).toContainText(
      "This address is not a contender in this election."
    );
    await expect(page.getByTestId("candidate-name")).toBeDisabled();
    await expect(page.getByTestId("candidate-save")).toBeDisabled();
  });

  test("a late nominee can save a version that anonymous readers can see", async ({
    signedInPage,
    page,
  }) => {
    // The fixture adds a late nominee, who can write after submission closes.
    const editor = await signedInPage("candidates", EDITOR_PATH);
    const nameInput = editor.getByTestId("candidate-name");
    await expect(
      nameInput,
      "Seed the test election with e2e/fixtures/late-nominee.sql before running"
    ).toBeEditable();
    const name = `E2E Candidate ${Date.now()}`;
    await nameInput.fill(name);
    await editor.getByTestId("candidate-country").fill("Portugal");
    await editor.getByTestId("candidate-twitter").fill("e2e_candidate");
    await editor
      .getByTestId("candidate-skills")
      .fill("Solidity, Incident response");
    await editor.getByTestId("candidate-motivation").fill("Motivated by e2e.");

    await expect(editor.getByTestId("candidate-save")).toBeEnabled();
    const [response] = await Promise.all([
      editor.waitForResponse(
        (res) =>
          res.request().method() === "PUT" &&
          res
            .url()
            .includes("/api/governance-indexer/api/me/candidate-profile/")
      ),
      editor.getByTestId("candidate-save").click(),
    ]);
    expect(response.status()).toBe(200);
    const saved = (await response.json()) as CandidateProfileVersion;
    expect(saved).toMatchObject({
      name,
      twitter: "e2e_candidate",
      skills: ["Solidity", "Incident response"],
    });
    expect(saved.version).toBeGreaterThan(0);
    await expect(
      editor.getByText(`Saved as version ${saved.version}.`)
    ).toBeVisible();

    await editor.reload();
    await expect(nameInput).toHaveValue(name);

    // The plain page fixture has no author session. The nominee is absent
    // from the separate Tally registry, so their profile is self-published.
    await page.goto(
      `/security-council/contender/${DEV_WALLETS.candidates.address}`
    );
    await expect(page.getByTestId("candidate-unverified")).toBeVisible();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByText("Incident response")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Twitter", exact: true })
    ).toHaveAttribute("href", "https://x.com/e2e_candidate");
  });
});
