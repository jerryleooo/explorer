/**
 * #61 S1 — AC-L1: the List inside the shell. Keyboard only on `/list`: the top bar is reachable and operable, and
 * List → Map → List carries `compare` and `sel`.
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-list.spec.ts
 */
import { expect, test } from "@playwright/test";
import { useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

test("AC-L1: keyboard only on /list — intent switch, Search, Map | List and overflow are reachable; the switch carries compare and sel both ways", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const compare = `input:${ctx.seed.proposals.plain}`;
  const sel = `node:${ctx.seed.nodeIds.question}`;
  await page.goto(`${ctx.url}/list?compare=${encodeURIComponent(compare)}&sel=${encodeURIComponent(sel)}`);
  await expect(page.getByTestId("compact-list")).toBeVisible();
  await expect(page.locator("[data-shell=rail]")).toHaveCount(0);
  await expect(page.locator("[data-shell=map-hud]")).toHaveCount(0);

  // Tab through the top bar: every control the spec names is on the path.
  const seen = new Set<string>();
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press("Tab");
    const label = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || !el.closest("[data-shell=topbar]")) return "";
      if (el.tagName === "INPUT") return "Search the graph";
      return el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? (el.textContent ?? "").trim();
    });
    if (label) seen.add(label);
  }
  for (const want of ["intent-explore", "intent-capture", "Map", "List", "overflow-menu"]) expect(seen, `Tab reaches ${want}`).toContain(want);
  expect([...seen].some((l) => /Search the graph/.test(l)), "Tab reaches Search").toBe(true);

  // Keyboard-operable: Enter on the Map link, then back with Enter on the List link.
  await page.getByRole("link", { name: "Map", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/map\?/);
  let search = decodeURIComponent(new URL(page.url()).search);
  expect(search).toContain(`compare=${compare}`);
  expect(search).toContain(`sel=${sel}`);
  // Focus lands on the selected node.
  await expect(page.locator(`.react-flow__node[data-id="${ctx.seed.nodeIds.question}"]`)).toBeFocused();

  await page.getByRole("link", { name: "List", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/list\?/);
  search = decodeURIComponent(new URL(page.url()).search);
  expect(search).toContain(`compare=${compare}`);
  expect(search).toContain(`sel=${sel}`);
  await expect(page.getByTestId("compact-list")).toBeVisible();

  // The overflow menu opens and closes by keyboard and returns focus to its button.
  await page.getByTestId("overflow-menu").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "More" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("overflow-menu")).toBeFocused();
  expect(writes).toEqual([]);
});
