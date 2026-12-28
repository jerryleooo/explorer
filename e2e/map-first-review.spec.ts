/**
 * #61 S2 — the Review intent: AC-R1 (clicks to review), AC-L2 (from the List), AC-P5 (selection carried), AC-P7 (ticks
 * kept, dropped when the input changed), AC-R3 (leave mid-selection), AC-F4 (open fails once, Retry), and S1's open P2s
 * (Explore → Capture → Review → Back; the browser Back button; narrow axe).
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-review.spec.ts
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle, transform, useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(300);
}

const reviewMenu = (page: Page) => page.getByTestId("intent-review");
const lastSeen = async () => (await ctx.get("/cursors/last_seen")).revisionSeq as number;

test("AC-R1: since-last-visit, each pending input and History are two clicks from fresh Explore; looking writes nothing", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const before = await lastSeen();
  await openMap(page);
  const pending = (await ctx.get("/proposals")) as { id: string; sourceName: string }[];
  expect(pending.length).toBeGreaterThanOrEqual(3);
  await expect(page.getByTestId("intent-review-count")).toHaveText(String(pending.length));

  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: "Since last visit" }).click();
  await expect(page).toHaveURL(/compare=last_seen/);
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await expect(reviewMenu(page)).toHaveClass(/active/);

  for (const p of pending) {
    await openMap(page);
    await reviewMenu(page).click();
    await page.getByRole("menuitem", { name: `Pending: ${p.sourceName}` }).first().click();
    await expect(page).toHaveURL(new RegExp(`compare=input(%3A|:)${p.id}`));
    await expect(page.getByRole("region", { name: "Review" })).toBeVisible();
  }

  await openMap(page);
  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: "History" }).click();
  await expect(page.getByRole("heading", { name: /History/ }).or(page.getByText(/Compare|revision/i).first())).toBeVisible();
  expect(await lastSeen(), "opening Review moves nothing").toBe(before);
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened"))).toEqual([]);
});

test("AC-L2: from the List, the Review menu opens the same Diff Workspace on /map with sel carried; last_seen unchanged", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const before = await lastSeen();
  await openMap(page);
  const id = (await page.locator(".react-flow__node").first().getAttribute("data-id"))!;
  await page.locator(".react-flow__node").first().click();
  await page.getByRole("link", { name: "List", exact: true }).click();
  await expect(page).toHaveURL(/\/list\?/);

  // Keyboard only.
  await reviewMenu(page).focus();
  await page.keyboard.press("Enter"); // opens the menu with its first item focused: Since last visit
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/map\?/);
  expect(decodeURIComponent(page.url())).toContain("compare=last_seen");
  expect(decodeURIComponent(page.url())).toContain(`sel=node:${id}`);
  await expect(page.getByTestId("comparison-label")).toBeVisible();

  await page.getByRole("link", { name: "List", exact: true }).click();
  await reviewMenu(page).click();
  const pendingName = ((await ctx.get("/proposals")) as { sourceName: string }[])[0]!.sourceName;
  await page.getByRole("menuitem", { name: `Pending: ${pendingName}` }).first().click();
  await expect(page).toHaveURL(/\/map\?/);
  expect(decodeURIComponent(page.url())).toMatch(/compare=input:/);
  expect(await lastSeen()).toBe(before);
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened"))).toEqual([]);
});

test("AC-P5: a selection made in Explore is carried into Review and restored by Back to context", async ({ page }) => {
  await openMap(page);
  await page.locator(".react-flow__node").first().click();
  const picked = (await page.locator(".react-flow__node.selected").first().getAttribute("data-id"))!;
  expect(picked).toBeTruthy();
  const camera = await transform(page);
  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: /^Pending:/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  expect(decodeURIComponent(page.url())).toContain(`sel=node:${picked}`);
  await settle(page);
  await page.getByRole("button", { name: /Back to context/i }).click();
  await settle(page);
  expect(decodeURIComponent(page.url())).not.toContain("view=diff");
  await expect(page.locator(`.react-flow__node[data-id="${picked}"]`)).toHaveClass(/selected/);
  expect(await transform(page)).toBe(camera);
});

test("AC-P7 / AC-R3: ticks survive leaving Review for Explore and Capture and back, a changed input drops them with a notice; nothing applied", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const before = await lastSeen();
  const headBefore = (await ctx.get("/revisions/head")).seq as number;
  const input = ctx.seed.proposals.plain;
  await openMap(page, `/map?view=diff&compare=input:${input}&layer=all&mode=diff`);
  await expect(page.getByRole("region", { name: "Review" })).toBeVisible();
  await settle(page);
  const options = page.getByRole("listbox", { name: "Changes" }).getByRole("option");
  await expect(options.first()).toBeVisible();
  await options.first().locator(".check").click();
  const selected = page.getByTestId("review-count");
  await expect(selected).not.toContainText(/^0 selected/);
  const text = (await selected.innerText()).trim();

  // Leave for Explore, then Capture, and come back through the Review menu.
  await page.getByTestId("intent-explore").click();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.getByTestId("intent-capture").click();
  await expect(page.getByTestId("capture-pane")).toBeVisible();
  await page.getByTestId("intent-capture").click();
  await reviewMenu(page).click();
  const names = ((await ctx.get("/proposals")) as { id: string; sourceName: string }[]);
  await page.getByRole("menuitem", { name: `Pending: ${names.find((p) => p.id === input)!.sourceName}` }).first().click();
  await expect(page).toHaveURL(new RegExp(`compare=input(%3A|:)${input}`));
  await expect(selected).toHaveText(text);

  // A real write advances the head while the input's own review version stays put: the ticks are dropped, with a notice.
  const patched = await ctx.api("PATCH", `/nodes/${ctx.seed.nodeIds.question}`, { title: `${ctx.seed.titles.question} (edited)` });
  expect(patched.status, "PATCH node").toBeLessThan(300);
  expect((await ctx.get("/revisions/head")).seq as number).toBeGreaterThan(headBefore);
  await page.reload();
  await expect(selected).toContainText(/^0 selected of/);
  await expect(page.getByRole("status").filter({ hasText: /selection was dropped/ })).toBeVisible();

  expect(await lastSeen(), "last_seen unchanged").toBe(before);
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened"))).toEqual([]);
});

test("History is answered once: opened and closed in Review, it does not come back in Exploration", async ({ page }) => {
  await openMap(page, `/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
  await settle(page);
  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: "History" }).click();
  const dialog = page.getByRole("dialog", { name: "Revision history" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByTestId("intent-explore").click();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog", { name: "Revision history" })).toHaveCount(0);
});

test("AC-F4: the comparison failing once shows an explicit error with Retry; decisions stay disabled; nothing is written", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  // The dev server runs StrictMode, which reads twice; every read fails until the test lets Retry through.
  let failing = true;
  await page.route("**/api/comparisons/view**", (route) => {
    if (failing) {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
    }
    return route.continue();
  });
  await page.goto(`${ctx.url}/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
  const retry = page.getByRole("button", { name: "Retry", exact: true }).first();
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("comparison-status")).toContainText(/\S/);
  await expect(page.getByRole("button", { name: /Accept (all|selected)/ })).toHaveCount(0);
  failing = false;
  await retry.click();
  await expect(page.getByRole("region", { name: "Review" })).toBeVisible();
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened"))).toEqual([]);
});

test("S1 follow-up: Explore → Capture → Review → Back to context returns to the same Explore state", async ({ page }) => {
  await openMap(page);
  await page.locator(".react-flow__node").first().click();
  const camera = await transform(page);
  await page.getByTestId("intent-capture").click();
  await expect(page.getByTestId("capture-pane")).toBeVisible();
  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: /^Pending:/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await settle(page);
  await page.getByRole("button", { name: /Back to context/i }).click();
  await settle(page);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  expect(await transform(page)).toBe(camera);
});

test("S1 follow-up: the browser Back button leaves Review for the map it came from, with nothing written", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  await openMap(page);
  await reviewMenu(page).click();
  await page.getByRole("menuitem", { name: /^Pending:/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/view=diff/);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened"))).toEqual([]);
});

test("S1 follow-up: axe at 390 px — the shell regions have no serious/critical violation, Review menu and Review open", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const inShell = async (label: string) => {
    const report = await new AxeBuilder({ page }).analyze();
    const bad: string[] = [];
    for (const v of report.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) {
      for (const node of v.nodes) {
        const last = node.target[node.target.length - 1] as string;
        const shell = await page.evaluate((sel) => Boolean(document.querySelector(sel)?.closest("[data-shell]")), last).catch(() => false);
        if (shell) bad.push(`${v.id} ${node.target.join(" ")}`);
      }
    }
    expect(bad, label).toEqual([]);
  };
  await openMap(page);
  await inShell("map");
  await reviewMenu(page).click();
  await expect(page.getByRole("menu", { name: "Review" })).toBeVisible();
  await inShell("review menu");
  await page.getByRole("menuitem", { name: /^Pending:/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await inShell("review open");
  await context.close();
});

test.describe("AC-W2 Review at narrower windows", () => {
  for (const [width, height] of [[1280, 800], [1024, 768], [768, 1024], [390, 844]] as const) {
    test(`AC-W2 Review ${width}: no sideways scroll, the Review button and its count and the Review Bar are visible`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      await page.goto(`${ctx.url}/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
      await expect(page.getByTestId("comparison-label")).toBeVisible();
      await settle(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      await expect(reviewMenu(page)).toBeVisible();
      await expect(page.getByTestId("intent-review-count")).toBeVisible();
      await expect(page.getByRole("region", { name: "Review" })).toBeVisible();
      await expect(page.locator(".react-flow__node").first()).toBeVisible();
      await context.close();
    });
  }
});

test("§4.2: menu rows carry state and origin, and the since-last-visit row its change count; G then R opens the menu", async ({ page }) => {
  await openMap(page);
  const view = (await ctx.get("/comparisons/view?compare=last_seen")) as { available?: boolean; changes?: unknown };
  const names = (await ctx.get("/proposals")) as { id: string; sourceName: string }[];
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await expect(page.getByRole("menu", { name: "Review" })).toBeVisible();
  const plain = names.find((p) => p.id === ctx.seed.proposals.plain)!;
  await expect(page.getByRole("menuitem", { name: new RegExp(`Pending: ${plain.sourceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} pending · `) })).toBeVisible();
  expect(view).toBeTruthy();
  await expect(page.getByRole("menuitem", { name: /^Since last visit · \d+ changes?$/ })).toBeVisible();
});

test("§4.2: with nothing pending and nothing changed the menu says so and still offers History", async ({ page }) => {
  await page.route("**/api/proposals", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.continue()));
  await page.route("**/api/comparisons/view?compare=last_seen*", (route) => route.fulfill({ json: { available: false, reason: "nothing since your last visit" } }));
  await openMap(page);
  await reviewMenu(page).click();
  await expect(page.getByRole("menu", { name: "Review" }).getByText("Nothing to review")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "History" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Since last visit/ })).toHaveCount(0);
});

test("AC-R3: leaving Review with a dependency prompt open says nothing was applied, and applies nothing", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const headBefore = (await ctx.get("/revisions/head")).seq as number;
  await openMap(page, `/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
  await settle(page);
  await page.locator('[data-change-type^="edge-added"] .check').first().click();
  await page.getByRole("region", { name: "Review" }).getByRole("button", { name: "Accept selected" }).click();
  await expect(page.getByRole("alertdialog", { name: "Dependencies required" })).toBeVisible();
  await page.getByTestId("intent-explore").click();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /Nothing was applied/ })).toBeVisible();
  expect((await ctx.get("/revisions/head")).seq, "nothing applied").toBe(headBefore);
  // The only request is the Accept the server answered with "dependencies required" (no write); head proves it.
  expect(writes.filter((w) => !w.includes("/api/pilot/review-opened")).map((w) => w.replace(/[0-9a-f-]{36}/, ":id"))).toEqual(["POST /api/proposals/:id/decisions"]);
});
