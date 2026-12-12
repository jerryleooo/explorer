/**
 * Switching the UI language must never remount the app: an unsaved claim edit and a half-typed capture draft survive in
 * place (no discard prompt, no writes), and the main surfaces render in both languages.
 *
 *   pnpm exec playwright test --project workspace e2e/i18n.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.addInitScript(() => {
    // Start in English once; later navigations keep whatever the test chose.
    if (sessionStorage.getItem("seeded-lang")) return;
    sessionStorage.setItem("seeded-lang", "1");
    localStorage.setItem("explorer.lang", "en");
  });
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(400);
}

async function chooseLanguage(page: Page, lang: "en" | "zh") {
  await page.getByRole("button", { name: /^(More|更多)$/ }).click();
  await page.getByRole("menuitemradio", { name: lang === "zh" ? /中文/ : /English/ }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", lang === "zh" ? "zh-CN" : "en");
  await page.keyboard.press("Escape");
}

test("switching language keeps an unsaved claim edit, without a prompt or a write", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  let dialogs = 0;
  page.on("dialog", (d) => {
    dialogs++;
    void d.dismiss();
  });
  await openMap(page);
  await page.locator(".react-flow__node").first().click();
  // A node opens as a reader; Edit opens the form.
  await page.locator('[data-testid="node-reader"] [data-action="edit"]').click();
  const title = page.locator("[data-testid=node-pane] .title-input").first();
  await expect(title).toBeVisible();
  const edited = `${await title.inputValue()} — unsaved`;
  await title.fill(edited);
  const flow = await page.locator(".react-flow").first().elementHandle();

  await chooseLanguage(page, "zh");
  await expect(page.getByRole("link", { name: "列表", exact: true })).toBeVisible();
  await expect(title).toHaveValue(edited);
  expect(await flow!.evaluate((el) => el.isConnected), "canvas was not remounted").toBe(true);

  await chooseLanguage(page, "en");
  await expect(page.getByRole("link", { name: "List", exact: true })).toBeVisible();
  await expect(title).toHaveValue(edited);
  expect(dialogs, "no discard prompt").toBe(0);
  expect(writes, "knowledge writes").toEqual([]);
});

test("switching language keeps the capture draft and its attachment", async ({ page }) => {
  await openMap(page, "/map?intent=capture");
  await expect(page.getByTestId("composer")).toBeVisible();
  const text = `Question: survives a language switch? [${ctx.seed.run}]`;
  await page.locator("#convo-text").fill(text);
  await page.getByTestId("file-input").setInputFiles({ name: "kept.md", mimeType: "text/markdown", buffer: Buffer.from("# kept\n") });
  await expect(page.getByTestId("attachment")).toHaveCount(1);

  for (const lang of ["zh", "en"] as const) {
    await chooseLanguage(page, lang);
    await expect(page.locator("#convo-text")).toHaveValue(text);
    await expect(page.getByTestId("attachment")).toHaveCount(1);
  }
});

for (const [lang, list, map] of [["en", "List", "Map"], ["zh", "列表", "地图"]] as const) {
  test(`smoke (${lang}): home, map, list and data pages render`, async ({ page }) => {
    await openMap(page);
    if (lang === "zh") await chooseLanguage(page, "zh");
    await expect(page.getByRole("link", { name: map, exact: true })).toBeVisible();
    await page.getByRole("link", { name: list, exact: true }).click();
    await expect(page).toHaveURL(/\/list/);
    await page.goto(`${ctx.url}/data`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(lang === "zh" ? "导入与导出" : "Import & export");
    await page.goto(`${ctx.url}/`);
    await expect(page.locator("main")).toBeVisible();
  });
}
