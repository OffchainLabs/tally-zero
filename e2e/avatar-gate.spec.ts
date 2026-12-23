import type { MeResponse } from "@/lib/siwe/types";

import { expect, test } from "./fixtures/test";

const avatar = {
  name: "avatar.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
  ),
};

// Leave 429 to the indexer tests so the suite never exhausts a delegate's quota.
test.describe("avatar upload gate", () => {
  test("refuses an address with no delegated voting power (403)", async ({
    signedInPage,
  }) => {
    const page = await signedInPage("noVotingPower");
    // The form only refreshes its cached profile on success.
    async function readPicture() {
      const res = await page.request.get("/api/governance-indexer/api/me");
      await expect(res).toBeOK();
      const { profile } = (await res.json()) as MeResponse;
      expect(profile).toHaveProperty("picture");
      return profile.picture;
    }

    const before = await readPicture();
    const [upload] = await Promise.all([
      page.waitForResponse("**/api/profile/avatar"),
      page.getByTestId("profile-avatar-input").setInputFiles(avatar),
    ]);

    expect(upload.status()).toBe(403);
    await expect(
      page.getByText(/Uploading an avatar requires at least 5,000 ARB/)
    ).toBeVisible();
    expect(await readPicture()).toBe(before);
  });

  test("returns 403 even for an invalid image", async ({ signedInPage }) => {
    const page = await signedInPage("noVotingPower");
    const res = await page.request.post("/api/profile/avatar", {
      multipart: {
        file: {
          name: "not-an-image.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("definitely not a png"),
        },
      },
    });

    expect(res.status()).toBe(403);
  });

  test("rejects an upload without cookies (401)", async ({ request }) => {
    const res = await request.post("/api/profile/avatar", {
      multipart: { file: avatar },
    });
    expect(res.status()).toBe(401);
  });

  test("relays the indexer's 401 for a theme cookie", async ({ request }) => {
    // An unrelated cookie gets past the route's early no-cookie check.
    const res = await request.post("/api/profile/avatar", {
      headers: { cookie: "theme=dark" },
      multipart: { file: avatar },
    });
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ error: "Not signed in." });
  });
});
