import { expect, test, type Page } from "@playwright/test";
import { SMALL, acceptAll, createPatch, seedSmallBase, smallB1, type FixtureApi } from "../scripts/seed-diff-fixture.mjs";
import { lens, mode, node, nodeIds, openInput, rowIds, rows, settle, useApp, watchWrites } from "./helpers";

/** ack at s0, B1 partially accepted (s1), then B4 created on s1 and accepted (s2). */
async function sequential(api: FixtureApi) {
  const seed = await seedSmallBase(api, "seq");
  const b1 = await createPatch(api, smallB1(seed));
  const decided = await api("POST", `/proposals/${b1.proposal.id}/decisions`, { accept: ["seq-b1-h", "seq-b1-qe1"], idempotencyKey: "seq-partial" });
  const b4 = await createPatch(api, {
    source: { kind: "text", origin: "external", name: "seq-b4.md", content: "追加 follow-up" },
    operations: [{ opId: "seq-b4-body", kind: "update_node", nodeId: seed.ids.u2, set: { body: "跨链结算 follow-up" } }],
  });
  const second = await acceptAll(api, b4.proposal.id, "seq-b4");
  return { ...seed, b1: b1.proposal.id as string, b4: b4.proposal.id as string, s1: decided.body.revision.seq as number, s2: second.revision.seq as number };
}

const app = useApp(sequential);

const cursor = async () => (await app.get("/cursors/last_seen")).revisionSeq;
const card = (page: Page) => page.getByTestId("whats-changed");

test("AC3 navigating, reviewing and reloading never acknowledges", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const writes = watchWrites(page);
  const unchanged = async () => expect(await cursor()).toBe(app.seed.baseSeq);

  await page.goto(app.url);
  await expect(card(page)).toContainText(`rev ${app.seed.baseSeq} → ${app.seed.s2}`);
  await expect(card(page)).toContainText("1 input awaiting review");
  await unchanged();
  await card(page).getByRole("link", { name: "Review", exact: true }).click();
  await expect(page.getByTestId("comparison-label")).toContainText(`Since last seen (rev ${app.seed.baseSeq} → ${app.seed.s2})`);
  await settle(page);
  await unchanged();
  for (let i = 0; i < (await rows(page).count()); i++) await rows(page).nth(i).click();
  for (const name of ["Full Map", "Changes Only", "Changes + Context"] as const) await lens(page, name);
  for (const name of ["Before", "After", "Diff"] as const) await mode(page, name);
  await unchanged();
  await page.getByRole("button", { name: "Exploration view" }).click();
  await expect(page.getByTestId("whats-changed-chip")).toBeVisible();
  await page.getByTestId("whats-changed-chip").getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByTestId("whats-changed-chip")).toHaveCount(0);
  await unchanged();
  await page.goBack();
  await page.goForward();
  await page.reload();
  await unchanged();
  expect(writes).toEqual([]);
  await context.close();
});

test("AC7 each input and the last visit show their own distinct changes", async ({ page }) => {
  const diff = await app.get(`/proposals/${app.seed.b1}/diff`);
  await openInput(page, app.url, app.seed.b1, "&layer=accepted");
  expect(await rowIds(page)).toEqual(diff.committed.entries.map((e: any) => e.changeId).sort());
  await openInput(page, app.url, app.seed.b1, "&layer=pending");
  expect(await rowIds(page)).toEqual(diff.pending.entries.map((e: any) => e.changeId).sort());
  await expect(rows(page).first()).toContainText("Draft");

  const b4 = await app.get(`/proposals/${app.seed.b4}/diff`);
  await openInput(page, app.url, app.seed.b4);
  expect(await rowIds(page)).toEqual(b4.committed.entries.map((e: any) => e.changeId).sort());
  await expect(rows(page)).toHaveCount(1);

  const net = await app.get(`/comparisons/view?compare=rev:${app.seed.baseSeq}..${app.seed.s2}`);
  await page.goto(`${app.url}/map?view=diff&compare=last_seen`);
  await settle(page);
  expect(await rowIds(page)).toEqual(net.layers.accepted.entries.map((e: any) => e.changeId).sort());
  await expect(rows(page).filter({ hasText: "Draft" })).toHaveCount(0);
});

test("AC7 the banner names other revisions inside an input's canvas", async ({ page }) => {
  await openInput(page, app.url, app.seed.b1);
  const banner = page.getByRole("status").filter({ hasText: "other inputs or edits" });
  await expect(banner).toContainText(`rev ${app.seed.s2}`);
  await banner.getByRole("button", { name: `rev ${app.seed.s2}` }).click();
  await expect(page).toHaveURL(new RegExp(`compare=rev%3A${app.seed.s2 - 1}..${app.seed.s2}`));
  await expect(rows(page)).toHaveCount(1);
});

test("AC7 interleaved writes stay separate values and canvases stay real snapshots", async ({ page }) => {
  const { api } = app;
  const q = app.seed.ids.u1;
  const title = (n: string) => `交错 interleaving ${n}`;
  await api("PATCH", `/nodes/${q}`, { title: title("A") });
  const write = (key: string, operations: unknown[]) =>
    createPatch(api, { source: { kind: "text", origin: "external", name: `${key}.md`, content: key }, operations });
  const first = await write("p1", [
    { opId: "p1-first", kind: "update_node", nodeId: q, set: { title: title("B") } },
    { opId: "p1-second", kind: "update_node", nodeId: app.seed.ids.u2, set: { body: "p1 second commit" } },
  ]);
  const p1 = first.proposal.id;
  await api("POST", `/proposals/${p1}/decisions`, { accept: ["p1-first"], idempotencyKey: "p1-a" });
  const base = (await app.get(`/proposals/${p1}/diff`)).inputBaseSeq;
  const other = await write("p2", [{ opId: "p2-op", kind: "update_node", nodeId: q, set: { title: title("C") } }]);
  const r2 = (await acceptAll(api, other.proposal.id, "p2-a")).revision.seq;
  const r3 = (await api("POST", `/proposals/${p1}/decisions`, { accept: ["p1-second"], idempotencyKey: "p1-b" })).body.revision.seq;

  await openInput(page, app.url, p1);
  await lens(page, "Full Map");
  await mode(page, "Before");
  await expect(node(page, q).locator(".card-title")).toHaveText(title("A"));
  await mode(page, "After");
  await expect(node(page, q).locator(".card-title")).toHaveText(title("C"));
  const after = await app.get(`/graph?revision=${r3}`);
  await settle(page);
  expect(await nodeIds(page)).toEqual(after.nodes.map((n: any) => n.id).sort());
  await mode(page, "Before");
  await settle(page);
  expect(await nodeIds(page)).toEqual((await app.get(`/graph?revision=${base}`)).nodes.map((n: any) => n.id).sort());
  await mode(page, "Diff");
  await rows(page).filter({ hasText: "interleaving" }).first().click();
  const inspector = page.getByTestId("change-inspector");
  await expect(inspector).toContainText(`${title("A")} → ${title("B")}`);
  await expect(inspector).toContainText(`rev ${r2}`);
  await expect(node(page, q)).toContainText(`↻ rev ${r2}`);
});

test("AC3 history compares two revisions and Mark as seen moves to the displayed target", async ({ page }) => {
  await page.goto(`${app.url}/map`);
  // #61 S2: History moved from the map HUD into the Review menu.
  await page.getByTestId("intent-review").click();
  await page.getByRole("menuitem", { name: "History" }).click();
  const dialog = page.getByRole("dialog", { name: "Revision history" });
  await dialog.locator(`li[data-seq="${app.seed.baseSeq}"] input`).check();
  await dialog.locator(`li[data-seq="${app.seed.s1}"] input`).check();
  await dialog.getByRole("button", { name: "Compare" }).click();
  const net = await app.get(`/comparisons/view?compare=rev:${app.seed.baseSeq}..${app.seed.s1}`);
  await expect(page.getByTestId("comparison-label")).toContainText(`${app.seed.s1}`);
  await expect(rows(page)).toHaveCount(net.layers.accepted.entries.length);
  expect(await cursor()).toBe(app.seed.baseSeq);

  await page.goto(`${app.url}/map?view=diff&compare=last_seen`);
  await settle(page);
  const shown = (await app.get("/revisions/head")).seq;
  // The head moves after the comparison was displayed.
  await app.api("PATCH", `/nodes/${app.seed.ids.u1}`, { title: SMALL.titles.u1 });
  await page.getByRole("button", { name: `Mark as seen up to rev ${shown}` }).click();
  await expect.poll(cursor).toBe(shown);

  await app.api("POST", "/cursors/last_seen/ack", { revisionSeq: (await app.get("/revisions/head")).seq });
  await page.goto(app.url);
  await expect(page.getByRole("heading", { name: "Continue exploring" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await app.api("PATCH", `/nodes/${app.seed.ids.u1}`, { title: `${SMALL.titles.u1} (again)` });
  await page.reload();
  await expect(card(page)).toBeVisible();
  await card(page).getByRole("button", { name: "Mark as seen" }).click();
  await expect(card(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Continue exploring" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});
