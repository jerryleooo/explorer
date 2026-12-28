/**
 * #61 S3 — the read-first Inspector: AC-M1 (every manual command stays within two actions of a selected node, AI off),
 * AC-M2 (nothing editable for a historical/draft entity in Review), AC-M3 (keyboard: read, edit, Esc, focus returns).
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-manual.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { settle, useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(300);
}

const pane = (page: Page) => page.getByTestId("node-pane");
const graph = async () => (await ctx.get("/graph")) as { nodes: { id: string; title: string; body: string; frontier: unknown }[] };

async function selectNode(page: Page, id: string) {
  await page.locator(`.react-flow__node[data-id="${id}"]`).click();
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
}

test("AC-M1: a selected node opens as a reader and every command is within two actions", async ({ page }) => {
  await openMap(page);
  const id = ctx.seed.nodeIds.question;
  await selectNode(page, id);
  const reader = pane(page).getByTestId("node-reader");
  // Read first: the title is text, not a form field.
  await expect(reader.locator(".reader-title")).toHaveText(ctx.seed.titles.question);
  await expect(reader.getByLabel("Title")).toHaveCount(0);

  // Sections are closed by default, one click each (remembered), and each holds its command.
  const sections: [string, RegExp | string][] = [
    ["Connections", /Connections/],
    ["Frontier details", /Frontier/],
    ["Provenance & perspective", /Perspective/],
    ["Merge duplicate · My own version · Kept separate", /Merge duplicate|My own version/],
    ["Position", /Position/],
    ["History", /History/],
    ["Delete", /Delete node/],
  ];
  for (const [title, shows] of sections) {
    const section = reader.locator("details.reader-more").filter({ hasText: title }).first();
    await expect(section).not.toHaveAttribute("open", "");
    await section.locator("summary").click();
    await expect(section, `${title} opens`).toContainText(shows);
  }
  // Open state is remembered across a reload.
  await page.reload();
  await selectNode(page, id);
  await expect(pane(page).locator('details[data-section="position"]')).toHaveAttribute("open", "");
});

test("AC-M1: edit, add a branch, mark a frontier and delete — all manual, none through AI", async ({ page }) => {
  await openMap(page);
  const id = ctx.seed.nodeIds.staleTarget;
  await selectNode(page, id);

  // Edit → Save.
  await pane(page).getByRole("button", { name: "Edit", exact: true }).click();
  const title = pane(page).getByLabel("Title");
  await title.fill(`${ctx.seed.titles.staleTarget} (manual)`);
  await pane(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await graph()).nodes.find((n) => n.id === id)?.title).toBe(`${ctx.seed.titles.staleTarget} (manual)`);
  await pane(page).getByRole("button", { name: "Cancel" }).click();
  await expect(pane(page).locator(".reader-title")).toHaveText(`${ctx.seed.titles.staleTarget} (manual)`);

  // Add branch → two actions: the button, then the field.
  const count = (await graph()).nodes.length;
  await pane(page).getByRole("button", { name: "Add branch", exact: true }).click();
  await expect(page.locator("#quick-add-title"), "focus moves into the opened section").toBeFocused();
  await page.locator("#quick-add-title").fill("Manual branch from the reader");
  await page.locator("#quick-add-title").press("Enter");
  await expect.poll(async () => (await graph()).nodes.length).toBe(count + 1);

  // Mark as frontier on the new (selected) node, one action.
  await expect(pane(page).locator(".reader-title")).toHaveText("Manual branch from the reader");
  await pane(page).getByRole("button", { name: "Mark as frontier" }).click();
  await expect.poll(async () => Boolean((await graph()).nodes.find((n) => n.title === "Manual branch from the reader")?.frontier)).toBe(true);

  // Clear it again from the reader, one action, then mark it for the rest of the test.
  await pane(page).getByRole("button", { name: "Clear frontier" }).click();
  await expect.poll(async () => Boolean((await graph()).nodes.find((n) => n.title === "Manual branch from the reader")?.frontier)).toBe(false);

  // Delete with its confirmation: More → Delete → confirm.
  await pane(page).locator("details.reader-more").filter({ hasText: "Delete" }).first().locator("summary").click();
  page.once("dialog", (d) => void d.accept());
  await pane(page).getByRole("button", { name: "Delete node" }).click();
  await expect.poll(async () => (await graph()).nodes.some((n) => n.title === "Manual branch from the reader")).toBe(false);
});

test("AC-M3: keyboard — Esc leaves the editor, a dirty form asks first, focus returns to Edit", async ({ page }) => {
  await openMap(page);
  await selectNode(page, ctx.seed.nodeIds.question);
  const edit = pane(page).getByRole("button", { name: "Edit", exact: true });
  await edit.focus();
  await page.keyboard.press("Enter");
  const title = pane(page).getByLabel("Title");
  await expect(title).toBeFocused();
  // Clean: Esc returns straight to the reader and focus goes back to Edit.
  await page.keyboard.press("Escape");
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
  await expect(edit).toBeFocused();

  // Dirty: Esc asks; Cancel keeps the text, Discard returns to the reader without writing.
  const writes = watchKnowledgeWrites(page);
  await page.keyboard.press("Enter");
  await title.fill("typed, not saved");
  page.once("dialog", (d) => void d.dismiss());
  await page.keyboard.press("Escape");
  await expect(title).toHaveValue("typed, not saved");
  page.once("dialog", (d) => void d.accept());
  await page.keyboard.press("Escape");
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
  await expect(pane(page).locator(".reader-title")).toHaveText(ctx.seed.titles.question);
  expect(writes).toEqual([]);
});

test("AC-M2: in Review a draft entity is read-only — no Edit, no Delete", async ({ page }) => {
  await openMap(page, `/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
  await settle(page);
  await page.getByRole("listbox", { name: "Changes" }).getByRole("option").first().click();
  const side = page.locator(".side");
  await expect(side.getByTestId("change-inspector")).toBeVisible();
  // (Review's own "Edit" on an operation is #7's edit-before-accept; the node reader and editor are not offered for a draft.)
  await expect(side.getByTestId("node-reader")).toHaveCount(0);
  await expect(side.getByTestId("node-editor")).toHaveCount(0);
  await expect(side.getByRole("button", { name: "Delete node" })).toHaveCount(0);
});

test("AC-M2: a live node in Review has the reader; a removed ghost is historical and read-only", async ({ page }) => {
  const before = (await ctx.get("/graph")) as { nodes: { id: string; title: string; proposalId: string | null }[] };
  const victim = before.nodes.find((n) => !n.proposalId && n.id !== ctx.seed.nodeIds.question && n.id !== ctx.seed.nodeIds.staleTarget);
  expect(victim, "an accepted node to remove").toBeTruthy();
  expect((await ctx.api("DELETE", `/nodes/${victim!.id}`)).status).toBe(204);

  const side = page.locator(".side");
  await openMap(page, `/map?view=diff&compare=last_seen&mode=diff&lens=full&sel=node:${victim!.id}`);
  await expect(side.getByRole("note")).toContainText("historical, read-only");
  await expect(side.getByTestId("node-reader")).toHaveCount(0);
  await expect(side.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

  await openMap(page, `/map?view=diff&compare=last_seen&mode=diff&lens=full&sel=node:${ctx.seed.nodeIds.question}`);
  await expect(side.getByTestId("node-reader")).toBeVisible();
  await expect(side.getByTestId("node-reader").getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect(side.getByRole("note").filter({ hasText: "historical, read-only" })).toHaveCount(0);
});

test("edge reader: Edit reveals the relation type; retype and delete are checked through the API", async ({ page }) => {
  const source = await ctx.api("POST", "/nodes", {
    type: "hypothesis",
    title: `Edge reader source ${ctx.seed.run}`,
    domain: "ER",
    claimAttribution: { origin: "personal" },
    x: 0,
    y: 0,
  });
  const target = await ctx.api("POST", "/nodes", {
    type: "evidence",
    title: `Edge reader target ${ctx.seed.run}`,
    domain: "ER",
    claimAttribution: { origin: "personal" },
    x: 320,
    y: 0,
  });
  expect(source.status).toBe(201);
  expect(target.status).toBe(201);
  const sourceId = (source.body as { node: { id: string } }).node.id;
  const targetId = (target.body as { node: { id: string } }).node.id;
  const created = await ctx.api("POST", "/edges", { sourceId, targetId, type: "supports" });
  expect(created.status).toBe(201);
  const edgeId = (created.body as { id: string }).id;

  await openMap(page, `/graph/${sourceId}`);
  const edge = page.locator(`.react-flow__edge[data-id="${edgeId}"]`);
  await expect(edge).toBeAttached();
  await edge.locator(".react-flow__edge-text, .react-flow__edge-textwrapper").first().click({ force: true });
  const reader = pane(page).getByTestId("edge-reader");
  await expect(reader).toBeVisible();
  await expect(reader.getByLabel("Relation type")).toHaveCount(0);
  await reader.getByRole("button", { name: "Edit", exact: true }).click();
  const type = reader.getByLabel("Relation type");
  await expect(type).toBeVisible();
  await type.selectOption("contradicts");
  await expect.poll(async () => ((await ctx.get("/graph")) as { edges: { id: string; type: string }[] }).edges.find((e) => e.id === edgeId)?.type).toBe("contradicts");

  await reader.getByRole("button", { name: "Delete relation" }).click();
  await expect.poll(async () => ((await ctx.get("/graph")) as { edges: { id: string }[] }).edges.some((e) => e.id === edgeId)).toBe(false);
  await expect(reader).toHaveCount(0);
});

test("SD5: Focus, Collapse and Explore are Node reader actions; the HUD keeps Explore only for the focused node with nothing selected", async ({ page }) => {
  const make = async (title: string, x: number, y: number) => {
    const res = await ctx.api("POST", "/nodes", { type: "hypothesis", title: `${title} ${ctx.seed.run}`, domain: "SD5", claimAttribution: { origin: "personal" }, x, y });
    expect(res.status).toBe(201);
    return (res.body as { node: { id: string } }).node.id;
  };
  const parentId = await make("SD5 parent", 0, 0);
  const childId = await make("SD5 child", 320, 0);
  const edge = await ctx.api("POST", "/edges", { sourceId: parentId, targetId: childId, type: "supports" });
  expect(edge.status).toBe(201);

  const hud = page.locator("[data-shell=map-hud]");
  const hudButton = (name: string | RegExp) => hud.getByRole("button", { name });

  // Plain map, nothing selected: no Explore / Focus / Collapse in the HUD (+ Node stays).
  await openMap(page);
  await expect(hudButton("+ Node")).toBeVisible();
  for (const name of [/Explore next layer/, "Focus", "Collapse"]) await expect(hudButton(name)).toHaveCount(0);

  // Focus mode opens with the focused node selected: its reader has the actions and the HUD has none of them.
  await openMap(page, `/graph/${parentId}`);
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
  await expect(hudButton(/Explore next layer/)).toHaveCount(0);
  // Focus mode, nothing selected (Esc): the HUD offers Explore for the focused node, and still no Focus / Collapse.
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 300 } });
  await expect(pane(page).getByTestId("node-reader")).toHaveCount(0);
  await expect(hudButton(/Explore next layer/)).toBeVisible();
  for (const name of ["Focus", "Collapse"]) await expect(hudButton(name)).toHaveCount(0);

  // Select the child: the reader carries Focus, Collapse and Explore, and the HUD's Explore steps aside.
  await selectNode(page, childId);
  const actions = pane(page).getByTestId("node-reader").getByRole("group", { name: "Node actions" });
  await expect(actions.getByRole("button", { name: "Focus", exact: true })).toBeVisible();
  await expect(actions.getByRole("button", { name: "Collapse", exact: true })).toBeVisible();
  await expect(actions.getByRole("button", { name: /Explore/ })).toBeVisible();
  for (const name of [/Explore next layer/, "Focus", "Collapse"]) await expect(hudButton(name)).toHaveCount(0);

  // The focused node itself has no Focus (already focused) but can still collapse its branch.
  await selectNode(page, parentId);
  await expect(actions.getByRole("button", { name: "Focus", exact: true })).toHaveCount(0);
  const before = await page.locator(".react-flow__node").count();
  await actions.getByRole("button", { name: "Collapse", exact: true }).click();
  await expect.poll(() => page.locator(".react-flow__node").count()).toBeLessThan(before);
  await expect(page.locator(`.react-flow__node[data-id="${childId}"]`)).toHaveCount(0);

  // Focus from the reader moves the map to that node.
  await openMap(page, `/graph/${parentId}`);
  await selectNode(page, childId);
  await pane(page).getByTestId("node-reader").getByRole("button", { name: "Focus", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/graph/${childId}`));

  // Explore from the reader proposes the next layer for that node (one request, then it opens the proposal).
  await selectNode(page, childId);
  const explored = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/nodes/${childId}/explore`));
  await pane(page).getByTestId("node-reader").getByRole("button", { name: /Explore/ }).click();
  await explored;
});
