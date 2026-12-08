import { expect, test } from "@playwright/test";
import { SMALL, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { lens, mode, node, nodeIds, openInput, rowIds, rows, settle, stableIds, useApp } from "./helpers";

const app = useApp((api) => seedSmall(api));

test("AC1 an import lands in the diff workspace with its first region focused", async ({ page }) => {
  await page.goto(app.url);
  await page.getByRole("button", { name: "Paste text instead" }).click();
  await page.getByPlaceholder(/^Name,/).fill("周报 weekly.md");
  await page.getByPlaceholder(/^Paste notes/).fill("## Question: 先进封装的下一个约束是什么？\n- Evidence: substrate lead time 仍在拉长");
  await page.getByRole("button", { name: "Build exploration map" }).click();

  await expect(page).toHaveURL(/view=diff&compare=input/);
  await expect(page.getByTestId("comparison-label")).toContainText("proposed (draft)");
  await settle(page);
  await expect(rows(page).first()).toBeVisible();
  await expect(page.locator(".react-flow__node").filter({ hasText: "+ Draft" }).first()).toBeInViewport();
});

test("AC1 the input comparison is labelled with its recorded base", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await expect(page.getByTestId("comparison-label")).toContainText(`Recorded base rev ${app.seed.baseSeq}`);
  await expect(page.getByTestId("comparison-label")).toContainText("proposed (draft)");
});

test("AC1 Before is exactly the graph at the recorded base", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await lens(page, "Full Map");
  await mode(page, "Before");
  await settle(page);
  const base = await app.get(`/graph?revision=${app.seed.baseSeq}`);
  expect(await nodeIds(page)).toEqual(base.nodes.map((n: any) => n.id).sort());
  for (const expected of base.nodes) {
    const card = node(page, expected.id);
    await expect(card.locator(".card-title")).toHaveText(expected.title);
    await expect(card.locator(".card")).toHaveClass(new RegExp(`status-${expected.status}`));
  }
  await expect(page.locator(".react-flow__edge")).toHaveCount(base.edges.length);
});

test("AC1 After is the projected result, including removals, merge and reopening", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await lens(page, "Full Map");
  await mode(page, "After");
  await settle(page);
  const view = await app.get(`/comparisons/view?compare=input:${app.seed.proposals.b1}`);
  expect(await nodeIds(page)).toEqual(view.after.nodes.map((n: any) => n.id).sort());
  await expect(node(page, app.seed.ids.h).locator(".card-title")).toHaveText(SMALL.titles.hAfter);
  await expect(node(page, app.seed.ids.x)).toHaveCount(0);
  await expect(node(page, app.seed.ids.y)).toHaveCount(0);
});

test("AC1 Diff encodes each kind of change and its counts match the preview", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await lens(page, "Full Map");
  await settle(page);
  const { ids, run } = app.seed;
  await expect(node(page, `${run}-e2`)).toContainText("+ Draft");
  await expect(node(page, ids.h)).toContainText("Δ Draft");
  await expect(node(page, ids.y)).toContainText("− Draft removal");
  await expect(node(page, ids.x)).toContainText("⇢ Draft merge into");
  await expect(node(page, ids.r)).toContainText("Reopened");
  await expect(node(page, ids.u1).locator(".card")).toHaveClass(/diff-unchanged/);
  await expect(page.locator(".react-flow__edge").filter({ hasText: "+ link" })).not.toHaveCount(0);

  const diff = await app.get(`/proposals/${app.seed.proposals.b1}/diff`);
  expect(stableIds(await rowIds(page))).toEqual(stableIds(diff.pending.entries.map((e: any) => e.changeId)));
  const summary = diff.pending.totalSummary;
  const shown = page.getByRole("list", { name: "Change summary" });
  const expectLine = async (count: number, one: string, many: string) => {
    if (count) await expect(shown).toContainText(`${count} ${count === 1 ? one : many}`);
  };
  await expectLine(summary.nodesAdded, "node added", "nodes added");
  await expectLine(summary.nodesChanged, "node changed", "nodes changed");
  await expectLine(summary.nodesRemoved, "node removed", "nodes removed");
  await expectLine(summary.nodesMerged, "node merged", "nodes merged");
  await expectLine(summary.linksBetweenExisting, "new link between existing nodes", "new links between existing nodes");
  await expectLine(summary.frontierReopened, "frontier reopened", "frontiers reopened");
  await expectLine(summary.sourcesAttached, "source attached", "sources attached");
});

test("AC1 an edge-only input reads as one new link between existing nodes", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b2);
  await expect(page.getByRole("list", { name: "Change summary" })).toHaveText("1 new link between existing nodes");
  await expect(node(page, app.seed.ids.h)).toBeVisible();
  await expect(node(page, app.seed.ids.r)).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
});

test("AC1 an identical re-import shows a no-change state and creates nothing", async ({ page }) => {
  const head = (await app.get("/revisions/head")).seq;
  await page.goto(`${app.url}/proposals/${app.seed.proposals.b3}`);
  await expect(page.getByTestId("empty-state")).toHaveText("No knowledge changes from this input");
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Review" })).toHaveCount(0);
  expect((await app.get("/revisions/head")).seq).toBe(head);
});
