/**
 * #95 `capture-off` project (agent capture switched off by the dev-only EXPLORER_DEV_CAPTURE_API=off). Covers the degraded
 * first-memory card, its focus fallback and the complete manual upload path.
 */
import { expect, test } from "@playwright/test";
import { FIXTURE_NODES, envelope, mapOnly } from "./onboardingClient";

test("AC-O10b: capture off still supports copy, upload, review and acceptance", async ({ page, request, baseURL, context }, testInfo) => {
  expect((await (await request.get("/api/capabilities")).json()).captureApi).toBe(false);
  expect((await request.post("/capture-api/v1/device", { data: { client: { name: "agent" } } })).status()).toBe(503);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const before = await mapOnly(request);
  await page.goto("/?intent=capture");
  await expect(page).toHaveURL(`${baseURL}/`);
  const card = page.getByTestId("first-memory-card");
  await expect(page.locator("main > :first-child")).toHaveAttribute("data-testid", "first-memory-card");
  await expect(card).toContainText("This Explorer does not accept direct connections from tools.");
  await expect(page.getByLabel("Code from your agent")).toHaveCount(0);
  const upload = card.getByRole("button", { name: "Upload a capture file" });
  await expect(upload).toBeFocused();
  await expect(upload).toHaveClass(/\bprimary\b/);
  await page.screenshot({ path: testInfo.outputPath("capture-off.png") });

  await card.getByRole("button", { name: "Copy instruction", exact: true }).click();
  const instruction = await page.evaluate(() => navigator.clipboard.readText());
  expect(instruction).toContain("save it as explorer-capture.json");
  expect(instruction).not.toContain("approve a short code");

  const chooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await chooser).setFiles({
    name: "explorer-capture.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(envelope())),
  });
  const receipt = card.getByTestId("first-memory-receipt");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  expect(await mapOnly(request)).toBe(before);
  await receipt.getByRole("link", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.length).toBe(FIXTURE_NODES);
});
