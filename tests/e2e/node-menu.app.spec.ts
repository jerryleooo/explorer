/** Right-click menu on a map node: it acts on the node under the pointer, without selecting it. */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const create = async (request: APIRequestContext, data: object) =>
  (await (await request.post("/api/nodes", { data: { type: "question", ...data } })).json()).node as { id: string };
const stored = async (request: APIRequestContext, id: string) =>
  (await (await request.get("/api/graph")).json()).nodes.find((n: { id: string }) => n.id === id);
const card = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
const menu = (page: Page) => page.getByTestId("node-menu");
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });

test("acts on the right-clicked node and leaves the selection alone", async ({ page, request }) => {
  const a = await create(request, { title: "Menu target", domain: "MENU1", x: 0, y: 0 });
  const b = await create(request, { title: "Selected other", domain: "MENU1", x: 0, y: 200 });
  await page.goto("/map/MENU1");
  await card(page, b.id).click();
  const reader = page.getByTestId("node-reader");
  await expect(reader).toContainText("Selected other");

  await card(page, a.id).click({ button: "right" });
  await expect(menu(page)).toContainText("Menu target");
  await expect(reader).toContainText("Selected other");
  // Single-key shortcuts would hit the selected node, not this one.
  await page.keyboard.press("f");
  await item(page, "Mark as frontier").click();
  await expect(menu(page)).toHaveCount(0);
  await expect.poll(async () => (await stored(request, a.id)).frontier !== null).toBe(true);
  expect((await stored(request, b.id)).frontier).toBeNull();

  await card(page, a.id).click({ button: "right" });
  await item(page, "⌖ Lock position").click();
  await expect.poll(async () => (await stored(request, a.id)).pinned).toBe(true);

  await card(page, a.id).click({ button: "right" });
  await expect(item(page, "⌖ Unlock position")).toBeVisible();
  page.once("dialog", (d) => void d.accept());
  await item(page, "Delete node").click();
  await expect(card(page, a.id)).toHaveCount(0);
  await expect(reader).toContainText("Selected other");
});

test("Edit and Add branch open the panel's forms once, and protect unsaved edits", async ({ page, request }) => {
  const a = await create(request, { title: "Form target", domain: "MENU2", x: 0, y: 0 });
  const b = await create(request, { title: "Form other", domain: "MENU2", x: 0, y: 200 });
  await page.goto("/map/MENU2");
  await card(page, a.id).click({ button: "right" });
  await item(page, "Edit").click();
  await expect(page.getByLabel("Title")).toHaveValue("Form target");
  await expect(page.getByLabel("Title")).toBeFocused();
  await page.getByLabel("Notes", { exact: true }).fill("unsaved");

  // Declining keeps the edits.
  page.once("dialog", (d) => void d.dismiss());
  await card(page, b.id).click({ button: "right" });
  await item(page, "Add branch").click();
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("unsaved");

  page.once("dialog", (d) => void d.accept());
  await card(page, a.id).click({ button: "right" });
  await item(page, "Add branch").click();
  await expect(page.locator("#quick-add-title")).toBeFocused();
  await page.keyboard.type("New child");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("node-reader")).toContainText("New child");

  // Coming back to the node shows the reader; the earlier Edit is not replayed.
  await card(page, a.id).click();
  await expect(page.getByTestId("node-reader")).toContainText("Form target");
});

test("closes on Esc, a press on the canvas and zoom; stays on screen; collapses in focus mode", async ({ page, request }) => {
  const a = await create(request, { title: "Focus root", domain: "MENU3" });
  const child = await create(request, { title: "Focus child", domain: "MENU3", parent: { nodeId: a.id, edgeType: "led_to" } });
  await page.goto(`/graph/${a.id}`);
  await card(page, a.id).click({ button: "right" });
  await expect(item(page, "Edit")).toBeFocused();
  await expect(item(page, "Focus")).toHaveCount(0);
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "Add branch")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(card(page, a.id)).toBeFocused();

  const pane = (await page.locator(".react-flow__pane").boundingBox())!;
  const empty = { x: pane.x + 60, y: pane.y + pane.height - 200 };
  await card(page, a.id).click({ button: "right" });
  await page.mouse.click(empty.x, empty.y);
  await expect(menu(page)).toHaveCount(0);

  await card(page, a.id).click({ button: "right" });
  await page.mouse.move(empty.x, empty.y);
  await page.mouse.wheel(0, 40);
  await expect(menu(page)).toHaveCount(0);

  await card(page, a.id).click({ button: "right" });
  await item(page, "Collapse").click();
  await expect(card(page, child.id)).toHaveCount(0);
  await card(page, a.id).click({ button: "right" });
  await item(page, "Expand branch").click();
  await expect(card(page, child.id)).toBeVisible();

  await page.setViewportSize({ width: 1000, height: 420 });
  await card(page, child.id).click({ button: "right" });
  const box = (await menu(page).boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(420);
  expect(box.x + box.width).toBeLessThanOrEqual(1000);
  await item(page, "Edit").click();
  await expect(page.getByLabel("Title")).toHaveValue("Focus child");
});

test("Add document expands the file under the node, for review first", async ({ page, request }) => {
  const a = await create(request, { title: "Document parent", domain: "MENU4", x: 0, y: 0 });
  await page.goto("/map/MENU4");
  await card(page, a.id).click();
  await expect(page.getByTestId("node-reader").getByRole("button", { name: "Add document" })).toBeVisible();

  await card(page, a.id).click({ button: "right" });
  await item(page, "Add document").click();
  const dialog = page.getByRole("dialog", { name: "Add a document to “Document parent”" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "findings.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("Q: Doc question?\n- Hypothesis: doc hypothesis\n  - Evidence: doc evidence\n"),
  });
  await expect(page).toHaveURL(/compare=input(:|%3A)/);
  await expect(dialog).toHaveCount(0);
  const proposalId = decodeURIComponent(page.url()).match(/input:([^&]+)/)![1]!;
  const linked = async () => {
    const graph = (await (await request.get("/api/graph")).json()) as { nodes: Array<{ id: string; title: string; proposalId: string | null }>; edges: Array<{ sourceId: string; targetId: string }> };
    const accepted = graph.nodes.filter((n) => n.proposalId === null);
    return graph.edges.filter((e) => e.sourceId === a.id).flatMap((e) => accepted.filter((n) => n.id === e.targetId).map((n) => n.title));
  };
  expect(await linked()).toEqual([]);
  await expect(page.locator(".react-flow__node", { hasText: "doc evidence" })).toBeVisible();
  expect((await request.post(`/api/proposals/${proposalId}/accept`, { data: {} })).ok()).toBe(true);
  expect(await linked()).toEqual(["Doc question?"]);

  await page.goto(`/graph/${a.id}`);
  for (const title of ["Doc question?", "doc hypothesis"]) await expect(page.locator(".react-flow__node", { hasText: title })).toBeVisible();
});

test("a file attached in the conversation panel expands under the selected node", async ({ page, request }) => {
  const a = await create(request, { title: "Panel parent", domain: "MENU5", x: 0, y: 0 });
  await page.goto(`/map/MENU5?sel=node:${a.id}&intent=capture`);
  await expect(page.getByTestId("focus-chip")).toContainText("Panel parent");
  await expect(page.getByTestId("files-expand-under")).toHaveCount(0);
  await page.getByTestId("file-input").setInputFiles({ name: "panel.md", mimeType: "text/markdown", buffer: Buffer.from("Q: Panel question?\n- Hypothesis: panel hypothesis\n") });
  await expect(page.getByTestId("files-expand-under")).toContainText("Panel parent");
  const sent = page.waitForResponse((r) => r.url().endsWith("/conversation/turns") && r.request().method() === "POST");
  await page.getByTestId("send").click();
  const { turn } = (await (await sent).json()) as { turn: { proposal: { id: string } } };
  const { graph } = (await (await request.get(`/api/proposals/${turn.proposal.id}`)).json()) as { graph: { nodes: Array<{ id: string; title: string }>; edges: Array<{ sourceId: string; targetId: string }> } };
  expect(graph.edges.filter((e) => e.sourceId === a.id).map((e) => graph.nodes.find((n) => n.id === e.targetId)?.title)).toEqual(["Panel question?"]);
});
