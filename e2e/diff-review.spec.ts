import { expect, test, type Page } from "@playwright/test";
import { SMALL, createPatch, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { currentChange, layer, lens, node, nodeIds, openInput, rows, settle, useApp } from "./helpers";

const app = useApp((api) => seedSmall(api));

const row = (page: Page, type: string, text: string) =>
  rows(page).and(page.locator(`[data-change-type="${type}"]`)).filter({ hasText: text });
const review = (page: Page) => page.getByRole("region", { name: "Review" });
const opStatus = async (id: string) => {
  const view = await app.get(`/proposals/${app.seed.proposals.b1}`);
  return view.operations.find((o: any) => o.id === `${app.seed.run}-b1-${id}`).status;
};

test("AC2 every list item selects and locates its entity with its evidence", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  const total = await rows(page).count();
  expect(total).toBeGreaterThan(8);
  for (let i = 0; i < total; i++) {
    await rows(page).nth(i).click();
    await settle(page);
    const url = new URL(page.url());
    expect(url.searchParams.get("change")).toBe(await rows(page).nth(i).getAttribute("data-change-id"));
    const [kind, id] = url.searchParams.get("sel")!.split(/:(.*)/s) as [string, string];
    const target = kind === "node" ? node(page, id) : page.locator(`.react-flow__edge[data-id="${id}"]`);
    await expect(target).toHaveClass(/selected/);
    if (kind === "node") await expect(target).toBeInViewport();
    await expect(page.locator(`[data-testid="change-card"][data-change-id="${currentChange(page)}"]`)).toBeVisible();
  }
  await row(page, "node-added", SMALL.titles.e2).click();
  const inspector = page.getByTestId("change-inspector");
  await expect(inspector).toContainText("add_node");
  await expect(inspector.locator("blockquote").first()).toHaveText(SMALL.quotes.e2);
  await expect(inspector.getByRole("link", { name: /Open source/ })).toHaveCount(1);
  for (const term of ["Authorship", "Generation", "Perspective", "Approval", "Operation"]) await expect(inspector).toContainText(term);
  await row(page, "node-changed", SMALL.titles.hAfter).click();
  await expect(inspector.getByRole("list", { name: "Field changes" })).toContainText(`${SMALL.titles.h} → ${SMALL.titles.hAfter}`);
});

test("AC2 accepting part of an input asks for its dependency, then commits exactly that", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await row(page, "edge-added", SMALL.titles.e2).locator(".check").click();
  await expect(page.getByTestId("review-count")).toContainText("1 selected of");
  await review(page).getByRole("button", { name: "Accept selected" }).click();
  const prompt = page.getByRole("alertdialog", { name: "Dependencies required" });
  await expect(prompt).toContainText(`Also requires: Add “${SMALL.titles.e2}”`);
  expect(await opStatus("e2h")).toBe("pending");
  await prompt.getByRole("button", { name: "Accept with dependencies" }).click();

  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes 2");
  expect(await opStatus("e2")).toBe("accepted");
  expect(await opStatus("e2h")).toBe("accepted");
  expect(new URL(page.url()).searchParams.get("layer") ?? "all").toBe("all");
  await expect(review(page)).toBeVisible();

  await page.reload();
  await settle(page);
  const diff = await app.get(`/proposals/${app.seed.proposals.b1}/diff`);
  await expect(page.getByTestId("layer-totals")).toContainText(
    `Accepted changes ${diff.committed.entries.length} · Effective pending changes ${diff.pending.entries.length}`,
  );
  await layer(page, "Accepted");
  await lens(page, "Full Map");
  await expect(rows(page)).toHaveCount(diff.committed.entries.length);
  await settle(page);
  const result = await app.get(`/graph?revision=${diff.resultRevisionSeqs.at(-1)}`);
  expect(await nodeIds(page)).toEqual(result.nodes.map((n: any) => n.id).sort());
  await expect(review(page).getByRole("button", { name: "Show pending" })).toBeVisible();

  await page.getByRole("button", { name: "History", exact: true }).click();
  const history = await app.get("/revisions?limit=50");
  const items = page.getByRole("dialog", { name: "Revision history" }).getByRole("listitem");
  await expect(items).toHaveCount(history.length);
  expect(await items.evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-seq"))))).toEqual(history.map((r: any) => r.seq));
});

test("AC2 an edited operation is accepted with its edited values", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);

  await row(page, "node-changed", SMALL.titles.hAfter).click();
  // The title change comes from update_node, so its card must name that operation.
  await expect(page.getByTestId("change-card").filter({ hasText: "update_node" })).toBeVisible();
  await page.getByTestId("change-card").filter({ hasText: "update_node" }).getByRole("button", { name: /^Edit/ }).click();
  const form = page.getByRole("form", { name: "Edit operation" });
  await form.getByLabel("title").fill(`${SMALL.titles.hAfter}（复核 reviewed）`);
  await form.getByRole("button", { name: "Save edit" }).click();
  await expect(page.getByTestId("change-card").filter({ hasText: "update_node" })).toContainText("Edited from");

  const pendingBefore = (await app.get(`/proposals/${app.seed.proposals.b1}/diff`)).pending.entries.length;
  await row(page, "node-changed", "reviewed").click();
  await page.getByTestId("change-card").filter({ hasText: "update_node" }).getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => opStatus("h")).toBe("accepted");
  const diff = await app.get(`/proposals/${app.seed.proposals.b1}/diff`);
  expect(diff.pending.entries.length).toBeLessThan(pendingBefore);
  await expect(page.getByTestId("layer-totals")).toContainText(`Effective pending changes ${diff.pending.entries.length}`);
  const graph = await app.get("/graph");
  expect(graph.nodes.find((n: any) => n.id === app.seed.ids.h).title).toContain("reviewed");
});

test("AC2 a stale operation shows a conflict and applies nothing until re-reviewed", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  // Someone else changes R's status after this review was loaded.
  expect((await app.api("PATCH", `/nodes/${app.seed.ids.r}`, { status: "blocked" })).status).toBe(200);
  const head = (await app.get("/revisions/head")).seq;
  // The preview gives this status change no entry of its own, so it is selected by operation.
  await page.locator(`[data-op-id="${app.seed.run}-b1-r-status"] input`).check();
  await review(page).getByRole("button", { name: "Accept selected" }).click();
  const banner = review(page).getByRole("alert");
  await expect(banner).toContainText("Conflict");
  await expect(banner).toContainText("Nothing was applied");
  expect((await app.get("/revisions/head")).seq).toBe(head);
  expect(await opStatus("r-status")).not.toBe("accepted");
  await banner.getByRole("button", { name: "Refresh & re-review" }).click();
  await expect.poll(() => opStatus("r-status")).toBe("conflict");
  await expect(page.getByRole("list", { name: "Blocked review operations" })).toContainText(`Mark “${SMALL.titles.r}” open`);
});

test("AC2 discarding another input leaves the accepted map and head untouched", async ({ page }) => {
  const graph = await app.get("/graph");
  const head = (await app.get("/revisions/head")).seq;
  await openInput(page, app.url, app.seed.proposals.b2);
  page.once("dialog", (dialog) => void dialog.accept());
  await review(page).getByRole("button", { name: "Discard input" }).click();
  await expect(review(page)).toHaveCount(0);
  expect(await app.get("/graph")).toEqual(graph);
  expect((await app.get("/revisions/head")).seq).toBe(head);
});

test("AC2 rejecting a prerequisite blocks its dependent, which creates no change", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  const head = (await app.get("/revisions/head")).seq;
  await row(page, "edge-removed", SMALL.titles.y).click();
  await page.getByTestId("change-card").filter({ hasText: "remove_edge" }).getByRole("button", { name: "Reject" }).click();
  const blocked = page.getByRole("list", { name: "Blocked review operations" });
  await expect(blocked.getByRole("button").filter({ hasText: `Remove “${SMALL.titles.y}”` })).toContainText("rejected prerequisite");
  expect((await app.get("/revisions/head")).seq).toBe(head);

  await blocked.getByRole("button").filter({ hasText: `Remove “${SMALL.titles.y}”` }).click();
  const inspector = page.getByTestId("operation-inspector");
  await expect(inspector).toContainText(`${app.seed.run}-b1-rm-y`);
  await expect(inspector.getByRole("button", { name: "Accept" })).toHaveCount(0);

  // Needs #14: its preview still applies a dependent of a rejected operation.
  await expect(row(page, "node-removed", SMALL.titles.y)).toHaveCount(0);
  expect((await app.get("/graph")).nodes.some((n: any) => n.id === app.seed.ids.y)).toBe(true);
});

test("AC9 a comparison with only a blocked operation keeps its review list and shows no change badges", async ({ page }) => {
  const opId = `${app.seed.run}-blocked-only`;
  const patch = await createPatch(app.api, {
    source: { kind: "markdown", origin: "external", name: `${opId}.md`, content: "stale status note" },
    domain: SMALL.domain,
    operations: [{ opId, kind: "set_status", nodeId: app.seed.ids.q, status: "parked", stopNote: "later" }],
  });
  // The node moves on before anyone reviews, so refreshing leaves nothing but a conflict.
  expect((await app.api("PATCH", `/nodes/${app.seed.ids.q}`, { status: "blocked" })).status).toBe(200);
  expect((await app.api("POST", `/proposals/${patch.proposal.id}/refresh`, { idempotencyKey: opId })).status).toBe(200);
  const view = await app.get(`/comparisons/view?compare=input:${patch.proposal.id}`);
  expect(view.layers.pending?.entries ?? []).toEqual([]);

  const list = page.getByRole("list", { name: "Blocked review operations" });
  const check = async () => {
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(page.getByTestId("visible-totals")).toContainText(/^0 changes/);
    await expect(rows(page)).toHaveCount(0);
    await expect(page.locator(".branch-changes, .offscreen-indicator")).toHaveCount(0);
    await expect(review(page)).toBeVisible();
  };
  await openInput(page, app.url, patch.proposal.id);
  await check();
  await page.reload();
  await check();
  await list.getByRole("button").first().focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("operation-inspector")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("op")).toBe(opId);
});
