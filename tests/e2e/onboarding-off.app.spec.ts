/**
 * #95 `capture-off` project (agent capture switched off by the dev-only EXPLORER_DEV_CAPTURE_API=off). O1 covers the focus
 * fallback of E6: with no code box, `/?intent=capture` focuses "Upload a capture file" and never errors. O2 adds AC-O10b's
 * degraded first-memory card to this file.
 */
import { expect, test } from "@playwright/test";

test("AC-O10b (O1 part): with agent capture off, /?intent=capture focuses Upload a capture file", async ({ page, request, baseURL }) => {
  expect((await (await request.get("/api/capabilities")).json()).captureApi).toBe(false);
  expect((await request.post("/capture-api/v1/device", { data: { client: { name: "agent" } } })).status()).toBe(503);

  await page.goto("/?intent=capture");
  await expect(page).toHaveURL(`${baseURL}/`);
  await expect(page.getByLabel("Code from your agent")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Upload a capture file" })).toBeFocused();
});
