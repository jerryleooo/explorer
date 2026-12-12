/**
 * #95 O2, `memory-narrow` project (390×844, one fresh D1): AC-O3's 390 leg and AC-O7, the happy path at a phone width. Review and
 * Accept must stay reachable, and nothing may scroll sideways at any step.
 */
import { expect, test } from "@playwright/test";
import { FIXTURE_NODES, answerRequest, codeBox, collectToken, envelope, expectNoHorizontalScroll, mapOnly, run, startDevice, upload } from "./onboardingClient";

test.describe.configure({ mode: "serial" });

test("AC-O3 @narrow: paste and upload are in the first screen, the code box and Copy instruction too, with no sideways scroll", async ({ page }) => {
  await page.goto("/");
  const card = page.getByTestId("first-memory-card");
  for (const target of [card.getByRole("link", { name: "Paste a note or AI conversation" }), card.getByRole("button", { name: "Upload a capture file" }), codeBox(page), card.getByRole("button", { name: "Copy instruction", exact: true })]) {
    await expect(target).toBeVisible();
    const box = (await target.boundingBox())!;
    expect(box.y + box.height, "inside the first screen").toBeLessThanOrEqual(844);
  }
  for (const button of await card.getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.height, "touch target").toBeGreaterThanOrEqual(36);
  }
  await expectNoHorizontalScroll(page);
});

test("AC-O7 @narrow: the happy path at 390 px reaches Review, Accept and the map without sideways scroll", async ({ page, request }) => {
  const before = await mapOnly(request);
  await page.goto("/");
  const device = await startDevice(request, `Claude Code (narrow ${run})`);
  await page.goto(device.verificationUri);
  await expect(codeBox(page)).toBeFocused();
  await answerRequest(page, device.userCode, "approve");
  await expectNoHorizontalScroll(page);
  const token = await collectToken(request, device.deviceCode);
  expect((await upload(request, token, envelope())).status()).toBe(202);
  const receipt = page.getByTestId("first-memory-receipt");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  await expectNoHorizontalScroll(page);
  expect(await mapOnly(request)).toBe(before);
  await receipt.getByRole("link", { name: "Review changes" }).click();
  await expect(page).toHaveURL(/view=diff&compare=input:/);
  await expectNoHorizontalScroll(page);
  const accept = page.getByRole("button", { name: "Accept all" });
  // One column that scrolls vertically (#61 S2): the review bar is below the map, so scroll it into the middle like a thumb would.
  await accept.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = (await accept.boundingBox())!;
  expect(box.y >= 0 && box.y + box.height <= 844, `Accept all at y=${box.y}`).toBe(true);
  await accept.click({ timeout: 8_000 });
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.length).toBe(FIXTURE_NODES);
  await expectNoHorizontalScroll(page);
});
