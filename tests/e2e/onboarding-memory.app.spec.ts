/**
 * #95 O2, `memory` project (1440×900, one fresh D1): the first-memory card on an EMPTY Home. Tests run in order on one workspace;
 * the one that accepts a draft is last. AC-O3 (desktop), AC-O5, AC-O8b, AC-O2.
 */
import { expect, test } from "@playwright/test";
import { FIXTURE_NODES, answerRequest, codeBox, collectToken, envelope, mapOnly, oracle, run, startDevice, upload } from "./onboardingClient";

test.describe.configure({ mode: "serial" });
const card = (page: import("@playwright/test").Page) => page.getByTestId("first-memory-card");

test("AC-O3 desktop: the card is the first element, and paste, upload and drop stay visible in the first screen", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("main > *").first()).toHaveAttribute("data-testid", "first-memory-card");
  await expect(card(page).getByRole("heading", { name: "Bring in memory from your AI tool" })).toBeVisible();
  for (const target of [card(page).getByRole("link", { name: "Paste a note or AI conversation" }), card(page).getByRole("button", { name: "Upload a capture file" }), codeBox(page), card(page).getByRole("button", { name: "Copy instruction", exact: true })]) {
    await expect(target).toBeVisible();
    const box = (await target.boundingBox())!;
    expect(box.y + box.height, "inside the first screen").toBeLessThanOrEqual(900);
  }
  await expect(page.locator(".dropzone").first()).toBeVisible();
  await expect(page.getByLabel("Code from your agent")).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("empty-home-desktop.png") });
});

test("Copy instruction: the picked tool is remembered, and the text has the selection lines, the hint and no secret", async ({ page, context }, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const picker = card(page).getByRole("group", { name: "Your AI tool" });
  await picker.getByRole("button", { name: "Claude Code" }).click();
  await card(page).getByLabel("What to focus on").fill("the pricing research from today");
  await card(page).getByRole("button", { name: "Copy instruction", exact: true }).click();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  await testInfo.attach("copied-instruction-claude-code", { body: text, contentType: "text/plain" });
  expect(text).toContain(`${new URL(page.url()).origin}/agents.md`);
  expect(text).toContain("Focus on: the pricing research from today");
  expect(text).toContain("Use this conversation, or saved memories from a project I name.");
  expect(text).toContain("If this conversation has nothing to hand over yet");
  expect(text).toContain("ask me for its path");
  expect(text).toContain("say so in your first reply");
  expect(text).toContain("let me remove items");
  expect(text).toContain('{"name":"Claude Code","kind":"cli"}');
  expect(text).not.toMatch(/egt_|edc_|Bearer |[A-Z0-9]{4}-[0-9]{4}/);
  await page.screenshot({ path: testInfo.outputPath("copied-instruction-claude-code.png") });
  await picker.getByRole("button", { name: "Codex" }).click();
  await page.reload();
  await expect(card(page).getByRole("group", { name: "Your AI tool" }).getByRole("button", { name: "Codex" })).toHaveAttribute("aria-pressed", "true");
  await card(page).getByRole("button", { name: "Copy instruction", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('{"name":"Codex","kind":"cli"}');
});

test("changing the UI language translates the card and preserves the chosen tool and scope", async ({ page }) => {
  await page.goto("/");
  await card(page).getByRole("button", { name: "Codex" }).click();
  await card(page).getByLabel("What to focus on").fill("pricing research");
  await page.getByTestId("overflow-menu").click();
  await page.getByRole("menuitemradio", { name: "语言：中文" }).click();
  await expect(card(page).getByRole("heading", { name: "从 AI 工具导入记忆" })).toBeVisible();
  await expect(card(page).getByRole("button", { name: "Codex" })).toHaveAttribute("aria-pressed", "true");
  await expect(card(page).getByRole("textbox").first()).toHaveValue("pricing research");
});

test("AC-O5 (a)(b): Deny gives the agent access_denied; Approve then Stop revokes it before any upload", async ({ page, request }) => {
  const before = await mapOnly(request);
  await page.goto("/");

  const denied = await startDevice(request, `denied-${run}`);
  await answerRequest(page, denied.userCode, "deny");
  const poll = await request.post("/capture-api/v1/token", { data: { deviceCode: denied.deviceCode } });
  expect((await poll.json()).error.code).toBe("access_denied");
  await expect(page.getByTestId("first-memory-waiting")).toHaveCount(0);

  const stopped = await startDevice(request, `stopped-${run}`);
  await answerRequest(page, stopped.userCode, "approve");
  await expect(page.getByTestId("first-memory-waiting")).toContainText("Waiting for your tool");
  const token = await collectToken(request, stopped.deviceCode);
  await page.getByTestId("first-memory-waiting").getByRole("button", { name: "Stop" }).click();
  await expect(page.getByTestId("first-memory-waiting")).toHaveCount(0);
  const refused = await upload(request, token, envelope());
  expect(refused.status()).toBe(401);
  expect((await refused.json()).error.code).toBe("GRANT_REVOKED");
  expect(await mapOnly(request)).toBe(before);
  expect((await (await request.get("/api/capture/captures")).json()).captures).toHaveLength(0);
});

test("AC-O8 (b): an invalid envelope is refused with 422, with no capture and no debit", async ({ page, request }) => {
  await page.goto("/");
  const device = await startDevice(request, `invalid-${run}`);
  await answerRequest(page, device.userCode, "approve", "3");
  const token = await collectToken(request, device.deviceCode);
  const before = await oracle(request);
  const bad = await upload(request, token, { ...envelope(), items: "not a list" });
  expect(bad.status()).toBe(422);
  expect(await oracle(request)).toBe(before);
  const grants = (await (await request.get("/api/capture/grants")).json()).grants;
  expect(grants[0].uploadsUsed).toBe(0);
  await page.getByTestId("first-memory-waiting").getByRole("button", { name: "Stop" }).click();
});

test("AC-O5 (c) then AC-O2: a draft waits for review (Discard starts over); the accepted draft is the only thing that makes a map", async ({ page, request }) => {
  const steps: Array<{ step: string; at: number }> = [];
  const t0 = Date.now();
  const mark = (step: string) => steps.push({ step, at: Date.now() - t0 });
  const before = await mapOnly(request);
  await page.goto("/");
  await card(page).getByRole("group", { name: "Your AI tool" }).getByRole("button", { name: "Claude Code" }).click();

  const device = await startDevice(request, `Claude Code (scripted ${run})`);
  mark("device-started");
  await page.goto(device.verificationUri);
  await expect(codeBox(page)).toBeFocused();
  await answerRequest(page, device.userCode, "approve", "3");
  mark("approved");
  await expect(page.getByTestId("first-memory-waiting")).toBeVisible();
  const token = await collectToken(request, device.deviceCode);

  // First draft: Discard returns the card to its start state; nothing was decided.
  const first = await upload(request, token, envelope({ title: `Discarded ${run}` }));
  expect(first.status()).toBe(202);
  expect(await first.json()).toMatchObject({ status: "received", inMap: false });
  const receipt = page.getByTestId("first-memory-receipt");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  await expect(receipt).not.toContainText(/saved|added to your map/i);
  expect(await mapOnly(request)).toBe(before);
  await receipt.getByRole("button", { name: "Discard" }).click();
  await expect(receipt).toHaveCount(0);
  expect(await mapOnly(request)).toBe(before);

  // Second draft: reviewed and accepted by the person.
  const second = await upload(request, token, envelope({ title: `HBM supply ${run}` }));
  expect(second.status()).toBe(202);
  mark("uploaded");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  await expect(receipt).toContainText("proposed changes");
  mark("draft-ready");
  expect(await mapOnly(request)).toBe(before);
  await receipt.getByRole("link", { name: "Review changes" }).click();
  await expect(page).toHaveURL(/view=diff&compare=input:[^&]+&layer=all&mode=diff/);
  expect(await mapOnly(request)).toBe(before);
  mark("review-opened");
  await page.getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.length).toBe(FIXTURE_NODES);
  mark("accepted");
  expect(steps.map((s) => s.step)).toEqual(["device-started", "approved", "uploaded", "draft-ready", "review-opened", "accepted"]);
  test.info().annotations.push({ type: "route", description: JSON.stringify(steps) });
});
