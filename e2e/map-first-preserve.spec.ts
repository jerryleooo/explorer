/**
 * #61 S1 — preservation contract (§5): switching never changes knowledge.
 * AC-P1–P3 (no knowledge write, no acknowledgment, pending state unchanged), AC-P4a (canvas not remounted, camera kept
 * within a view), AC-P6 (draft, attachment and turns kept; one request per Send), AC-P8 in-app legs (dirty editor),
 * AC-P9 (Map ↔ List), AC-P11 (Navigator filters kept, "Filtered" marker, live region).
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-preserve.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(400);
}

/** Everything that must not move while the user only looks around (P1–P3). */
async function snapshot() {
  const proposals = (await ctx.get("/proposals")) as { id: string }[];
  const detail: Record<string, unknown> = {};
  for (const p of proposals) {
    detail[p.id] = { proposal: await ctx.get(`/proposals/${p.id}`), diff: await ctx.get(`/proposals/${p.id}/diff`) };
  }
  return {
    head: (await ctx.get("/revisions/head")).seq as number,
    lastSeen: await ctx.get("/cursors/last_seen"),
    proposals,
    detail,
  };
}

const viewportTransform = (page: Page) => page.locator(".react-flow__viewport").evaluate((el) => (el as HTMLElement).style.transform);

test("AC-P1–P3 / P4a: switching intents, opening and closing panels and drawers, resizing and reloading writes nothing and keeps the canvas", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  const before = await snapshot();
  await openMap(page);

  // The same React Flow root must survive every in-view switch (a remount replaces the element).
  const flow = await page.locator(".react-flow").first().elementHandle();
  const transform = await viewportTransform(page);
  const stillSame = async (label: string) => {
    expect(await flow!.evaluate((el) => el.isConnected), `${label}: React Flow root`).toBe(true);
    expect(await viewportTransform(page), `${label}: camera`).toBe(transform);
  };

  await page.getByTestId("intent-capture").click();
  await expect(page.getByTestId("capture-pane")).toBeVisible();
  await stillSame("Explore → Capture");
  await page.getByTestId("intent-explore").click();
  await expect(page.getByTestId("capture-pane")).toBeHidden();
  await stillSame("Capture → Explore");

  await page.getByTestId("rail-frontiers").click();
  await expect(page.locator("[data-shell=navigator]")).toBeVisible();
  await stillSame("Navigator open");
  await page.getByRole("button", { name: "Close navigator" }).click();
  await expect(page.locator("[data-shell=navigator]")).toHaveCount(0);
  await stillSame("Navigator closed");

  await page.locator(".react-flow__node").first().click();
  await expect(page.getByTestId("node-pane")).toBeVisible();
  await stillSame("node panel open");
  await page.getByTestId("panel-close").click();
  await expect(page.getByTestId("node-pane")).toBeHidden();
  await stillSame("node panel closed");

  await page.getByTestId("intent-capture").click();
  const handle = page.getByRole("separator", { name: "Resize panel" });
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("capture-pane")).toBeHidden();
  await stillSame("resize and Esc");

  await page.reload();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();

  expect(writes, "knowledge writes while only switching").toEqual([]);
  const after = await snapshot();
  expect(after.head).toBe(before.head);
  expect(after.lastSeen).toEqual(before.lastSeen);
  expect(after.proposals).toEqual(before.proposals);
  expect(after.detail).toEqual(before.detail);
});

test("AC-P6: the draft and its attachment survive intent switches, Map → List → Map and a reload; one POST per Send", async ({ page }) => {
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/conversation/turns") posts.push(r.url());
  });
  await openMap(page, "/map?intent=capture");
  await expect(page.getByTestId("composer")).toBeVisible();
  const text = `Question: does switching keep this? [${ctx.seed.run}]`;
  await page.locator("#convo-text").fill(text);
  await page.getByTestId("file-input").setInputFiles({ name: "kept.md", mimeType: "text/markdown", buffer: Buffer.from("# kept\n\n## Question: attached\n") });
  await expect(page.getByTestId("attachment")).toHaveCount(1);
  await page.waitForTimeout(600); // IndexedDB writes are debounced

  const keep = async (label: string) => {
    await expect(page.locator("#convo-text"), label).toHaveValue(text);
    await expect(page.getByTestId("attachment"), label).toHaveCount(1);
  };
  await page.getByTestId("intent-explore").click();
  await page.getByTestId("intent-capture").click();
  await keep("Explore → Capture");
  await page.getByRole("link", { name: "List", exact: true }).click();
  await expect(page).toHaveURL(/\/list/);
  // Capture is still open over the List and it is the same composer, not a second one.
  await expect(page.getByTestId("composer")).toHaveCount(1);
  await keep("on the List");
  await page.getByRole("link", { name: "Map", exact: true }).click();
  await expect(page).toHaveURL(/\/map/);
  await keep("List → Map");
  await page.getByTestId("intent-capture").click();
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await keep("after reload");
  expect(posts, "no turn was submitted by switching").toHaveLength(0);

  await page.getByTestId("attachment").locator("select").selectOption("personal");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("turn-card").last()).toHaveAttribute("data-status", "completed", { timeout: 20_000 });
  expect(posts, "one request per Send click").toHaveLength(1);
  await page.getByTestId("intent-explore").click();
  await page.getByTestId("intent-capture").click();
  await page.getByRole("link", { name: "List", exact: true }).click();
  await page.getByRole("link", { name: "Map", exact: true }).click();
  await page.waitForTimeout(800);
  expect(posts, "switching after a Send resubmits nothing").toHaveLength(1);
});

test.describe("AC-P8 (in-app legs) a dirty node editor is never discarded silently", () => {
  const dirtyEditor = async (page: Page) => {
    await openMap(page);
    await page.locator(".react-flow__node").first().click();
    // #61 S3: the node opens as a reader; Edit opens the form.
    await page.getByTestId("node-pane").getByRole("button", { name: "Edit", exact: true }).click();
    const title = page.locator("[data-testid=node-pane] .title-input").first();
    await expect(title).toBeVisible();
    const original = await title.inputValue();
    await title.fill(`${original} — unsaved`);
    return { title, original };
  };
  const legs: [string, (p: Page) => Promise<void>][] = [
    ["close panel", (p) => p.getByTestId("panel-close").click()],
    ["switch to Capture", (p) => p.getByTestId("intent-capture").click()],
    ["switch to List", (p) => p.getByRole("link", { name: "List", exact: true }).click()],
  ];
  for (const [name, leave] of legs) {
    test(`${name}: Cancel keeps the text and stays; Discard drops only the form; nothing is written`, async ({ page }) => {
      const writes = watchKnowledgeWrites(page);
      const { title, original } = await dirtyEditor(page);
      let asked = 0;
      page.once("dialog", (d) => {
        asked++;
        expect(d.message()).toBe("Discard changes?");
        void d.dismiss();
      });
      await leave(page);
      expect(asked, "asked once").toBe(1);
      await expect(title).toHaveValue(`${original} — unsaved`);
      await expect(page).toHaveURL(/\/map/);
      await expect(page.getByTestId("node-pane")).toBeVisible();

      page.once("dialog", (d) => void d.accept());
      await leave(page);
      if (name === "switch to List") await expect(page).toHaveURL(/\/list/);
      else await expect(page.getByTestId("node-pane")).toBeHidden();
      expect(writes, "knowledge writes").toEqual([]);
      // Reopening shows the saved title: the discarded text was local only.
      if (name !== "switch to List") {
        await page.getByTestId("intent-explore").click();
        await page.locator(".react-flow__node").first().click();
        await expect(page.locator("[data-testid=node-pane] .reader-title")).toHaveText(original);
      }
    });
  }
});

test("AC-P9: Map → List → Map carries the selection and the comparison, and writes nothing", async ({ page }) => {
  const writes = watchKnowledgeWrites(page);
  await openMap(page);
  await page.locator(".react-flow__node").first().click();
  const picked = (await page.locator("[data-testid=node-pane] .reader-title").textContent()) ?? "";
  const id = await page.locator(".react-flow__node").first().getAttribute("data-id");
  await page.getByRole("link", { name: "List", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/list\\?.*sel=node%3A${id}`));
  await page.getByRole("link", { name: "Map", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/map\\?.*sel=node%3A${id}`));
  await expect(page.locator("[data-testid=node-pane] .reader-title")).toHaveText(picked);

  // With a comparison.
  const compare = `input:${ctx.seed.proposals.plain}`;
  await openMap(page, `/map?compare=${encodeURIComponent(compare)}&sel=node%3A${id}`);
  await page.getByRole("link", { name: "List", exact: true }).click();
  await expect(page).toHaveURL(/\/list\?/);
  expect(decodeURIComponent(new URL(page.url()).search)).toContain(`compare=${compare}`);
  expect(decodeURIComponent(new URL(page.url()).search)).toContain(`sel=node:${id}`);
  await page.getByRole("link", { name: "Map", exact: true }).click();
  await expect(page).toHaveURL(/\/map\?/);
  expect(decodeURIComponent(new URL(page.url()).search)).toContain(`compare=${compare}`);
  expect(decodeURIComponent(new URL(page.url()).search)).toContain(`sel=node:${id}`);
  expect(writes).toEqual([]);
});

test.describe("AC-P11 Navigator filters survive drawer, intent and reload", () => {
  test("perspective and Frontier only stay applied (1440)", async ({ page }) => {
    await openMap(page);
    const all = await page.locator(".react-flow__node").count();
    await page.getByTestId("rail-maps").click();
    await page.getByRole("group", { name: "Perspective" }).getByRole("button", { name: /My thinking/ }).click();
    await expect.poll(() => page.locator(".react-flow__node").count()).toBeLessThan(all);
    const external = await page.locator(".react-flow__node").count();
    await page.getByRole("button", { name: /Frontier only/ }).click();
    await page.waitForTimeout(500);
    const both = await page.locator(".react-flow__node").count();
    expect(both).toBeLessThanOrEqual(external);

    await page.getByRole("button", { name: "Close navigator" }).click();
    await page.getByTestId("intent-capture").click();
    await page.getByTestId("intent-explore").click();
    await page.getByTestId("rail-maps").click();
    await expect(page.getByRole("button", { name: /Frontier only/ })).toHaveClass(/active/);
    await expect(page.getByRole("group", { name: "Perspective" }).getByRole("button", { name: /My thinking/ })).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await expect(page.locator(".react-flow__node").first()).toBeVisible();
    await page.waitForTimeout(400);
    expect(await page.locator(".react-flow__node").count()).toBe(both);
  });

  test("at 390 px the scope label says Filtered for each filter alone and both; the menu names them; the live region announces", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const scope = page.locator("[data-shell=map-hud] .hud-scope");
    const menu = page.getByTestId("hud-menu");
    await openMap(page);
    await expect(scope).not.toContainText("Filtered");
    await expect(menu).toHaveAttribute("aria-label", "Map actions");

    // Frontier only alone.
    await page.getByTestId("bottom-navigator").click();
    await page.getByRole("button", { name: /Frontier only/ }).click();
    await expect(page.getByTestId("frontier-announce")).toHaveText("Frontier only is on");
    await page.getByRole("button", { name: "Back to map" }).click();
    await expect(scope).toContainText("Filtered");
    await expect(menu).toHaveAttribute("aria-label", "Map actions, Filtered: frontier only");

    // Both.
    await page.getByTestId("bottom-navigator").click();
    await page.getByRole("group", { name: "Perspective" }).getByRole("button", { name: /External perspectives/ }).click();
    await page.getByRole("button", { name: "Back to map" }).click();
    await expect(menu).toHaveAttribute("aria-label", "Map actions, Filtered: perspective, frontier only");
    await expect(page.getByRole("status").filter({ hasText: "Perspective: External" })).toBeAttached();

    // Perspective alone.
    await page.getByTestId("bottom-navigator").click();
    await page.getByRole("button", { name: /Frontier only/ }).click();
    await expect(page.getByTestId("frontier-announce")).toHaveText("");
    await page.getByRole("button", { name: "Back to map" }).click();
    await expect(scope).toContainText("Filtered");
    await expect(menu).toHaveAttribute("aria-label", "Map actions, Filtered: perspective");

    // Show all is reachable through the menu, and the marker goes away with the last filter.
    await menu.click();
    await page.getByRole("menuitem", { name: "Show all" }).click();
    await expect(scope).not.toContainText("Filtered");
    await expect(menu).toHaveAttribute("aria-label", "Map actions");
    await context.close();
  });
});
