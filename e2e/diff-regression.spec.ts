import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { SMALL, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { currentChange, node, openInput, rows, settle, useApp } from "./helpers";

const app = useApp((api) => seedSmall(api));

const head = async () => (await app.get("/revisions/head")).seq;
const live = async (id: string) => (await app.get("/graph")).nodes.find((n: any) => n.id === id);

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
}

async function connect(page: Page, sourceId: string, targetId: string) {
  const source = (await node(page, sourceId).locator(".react-flow__handle.source").boundingBox())!;
  const target = (await node(page, targetId).locator(".react-flow__handle.target").boundingBox())!;
  await drag(page, { x: source.x + source.width / 2, y: source.y + source.height / 2 }, { x: target.x + target.width / 2, y: target.y + target.height / 2 });
}

const linked = async (sourceId: string, targetId: string) =>
  (await app.get("/graph")).edges.some((e: any) => e.sourceId === sourceId && e.targetId === targetId);

// These two run before the interaction tests, whose edits make parts of B1 stale.
test("AC5 every status stays readable without colour", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1, "&lens=full");
  await page.addStyleTag({ content: "html { filter: grayscale(1); }" });
  const canvas = page.locator(".canvas");
  for (const mark of ["+ Draft", "Δ Draft", "Draft removal", "Draft merge", "Reopened", "+ link"]) {
    await expect(canvas.getByText(mark, { exact: false }).first()).toBeVisible();
  }
  await expect(node(page, app.seed.ids.y).locator(".card")).toHaveCSS("border-top-style", "dotted");
  await expect(page.getByRole("listbox", { name: "Changes" })).toContainText(SMALL.titles.y);
  await page.screenshot({ path: "e2e/artifacts/grayscale-b1.png" });
});

for (const scheme of ["light", "dark"] as const) {
  test(`AC5 no serious accessibility violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const check = async (name: string) => {
      const results = await new AxeBuilder({ page }).analyze();
      const serious = results.violations
        .filter((v) => v.impact === "serious" || v.impact === "critical")
        .map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => `${n.target.join(" ")} (${n.any[0]?.message ?? ""})`).join(" | ")}`);
      expect(serious, name).toEqual([]);
    };
    await openInput(page, app.url, app.seed.proposals.b1, "&lens=full");
    await check("diff workspace");
    await rows(page).and(page.locator('[data-change-type="node-removed"]')).click();
    await settle(page);
    await check("ghost inspector");
    await page.getByRole("button", { name: "History", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Revision history" }).getByRole("listitem").first()).toBeVisible();
    await check("history panel");
    await app.api("PATCH", `/nodes/${app.seed.ids.u2}`, { body: `changed ${scheme}` });
    await page.goto(app.url);
    await expect(page.getByTestId("whats-changed")).toBeVisible();
    await check("home with What's Changed");
  });
}

for (const view of ["Exploration", "Diff"] as const) {
  test(`AC5 ${view}: focus, depth, expand, search, drag, connect, frontier and inspector still work`, async ({ page }) => {
    const { ids } = app.seed;
    const query = view === "Diff" ? `?view=diff&compare=input:${app.seed.proposals.b2}&lens=full` : "";
    await page.goto(`${app.url}/graph/${ids.q}${query}`);
    await settle(page);

    // Focus view with depth keys, then collapse and expand a branch.
    await page.keyboard.press("[");
    await expect(node(page, ids.x)).toHaveCount(0);
    await page.keyboard.press("]");
    await expect(node(page, ids.x)).toBeVisible();
    await node(page, ids.h).click();
    await page.getByRole("button", { name: "Collapse" }).click();
    await expect(node(page, ids.x)).toHaveCount(0);
    await node(page, ids.h).locator(".branch-toggle").click();
    await expect(node(page, ids.x)).toBeVisible();
    await settle(page);

    // Bring the whole branch into view with the canvas control.
    await page.locator(".react-flow__controls-fitview").click();
    await settle(page);

    // Dragging persists coordinates and is not a knowledge revision.
    const before = await head();
    const was = await live(ids.y);
    const box = (await node(page, ids.y).boundingBox())!;
    await drag(page, { x: box.x + 30, y: box.y + 15 }, { x: box.x + 30, y: box.y + 75 });
    await expect.poll(async () => (await live(ids.y)).y).not.toBe(was.y);
    expect(await head()).toBe(before);

    // Connecting two nodes creates a manual revision.
    const [from, to] = view === "Diff" ? [ids.x, ids.y] : [ids.r, ids.y];
    await settle(page);
    await connect(page, from, to);
    await expect.poll(() => linked(from, to)).toBe(true);
    expect(await head()).toBeGreaterThan(before);

    // Frontier toggle from the keyboard is a manual revision too.
    await node(page, ids.h).click();
    const beforeFrontier = await head();
    const had = Boolean((await live(ids.h)).frontier);
    await page.keyboard.press("f");
    await expect.poll(async () => Boolean((await live(ids.h)).frontier)).toBe(!had);
    expect(await head()).toBe(beforeFrontier + 1);

    // #61: in Exploration the node's details are the shell's Context panel; the Diff workspace keeps its `.side` column.
    const sideSelector = view === "Diff" ? ".side" : "[data-shell=context-panel]";
    const side = page.locator(sideSelector);
    // #61 S3: provenance is a "More" section of the reader; opening it is the one extra action.
    await side.getByText("Provenance & perspective").click();
    for (const term of ["Perspective", "Created by", "Generation", "Approval"]) await expect(side).toContainText(term);

    // "/" search focuses a node and keeps the view.
    await page.locator(sideSelector).click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("/");
    await page.keyboard.type("Solver latency");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/graph/${ids.u1}`));
    if (view === "Diff") await expect(page).toHaveURL(/view=diff/);
  });
}

test("AC5 the change list is fully operable from the keyboard", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  const list = page.getByRole("listbox", { name: "Changes" });
  // Tab reaches the list's single tab stop.
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    if (await list.locator('[role="option"]:focus').count()) break;
  }
  await expect(list.locator('[role="option"]:focus')).toHaveCount(1);
  await page.keyboard.press("Enter");
  const first = currentChange(page);
  expect(first).not.toBeNull();
  await page.keyboard.press("j");
  await expect.poll(() => currentChange(page)).not.toBe(first);
  await page.keyboard.press("k");
  await expect.poll(() => currentChange(page)).toBe(first);
  await page.keyboard.press("Shift+J");
  await expect.poll(() => currentChange(page)).not.toBeNull();
  await page.keyboard.press("Shift+K");

  // Move to the new evidence node and select it for review, then accept with its keyboard.
  const added = rows(page).and(page.locator('[data-change-type="node-added"]'));
  await added.focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("review-count")).toContainText("1 selected");
  const accept = page.getByRole("region", { name: "Review" }).getByRole("button", { name: "Accept selected" });
  await accept.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes 1");
});
