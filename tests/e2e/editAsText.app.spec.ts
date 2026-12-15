/**
 * #17 AC4 (step 5): manual edit → "Edit as text" → modify the draft → Preview (no writes) → explicit Create review →
 * the same Diff Workspace review path → accept one op, reject the other → the map shows the change on the same node IDs.
 * Local D1, default app suite.
 */
import { expect, test } from "@playwright/test";

test("edit as text: preview writes nothing, create review goes through #7, accepted edit keeps the node ID", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "hypothesis", title: "Text edit target", domain: "TXT" } })).json();
  // A direct, deliberate manual edit first (stays a direct revision, never routed through text).
  const manual = await request.patch(`/api/nodes/${node.id}`, { data: { title: "Text edit target (manual)" } });
  expect(manual.ok(), await manual.text()).toBe(true);
  const head = async () => (await (await request.get("/api/revisions/head")).json()).seq as number;
  const headBefore = await head();

  await page.goto("/map");
  await page.getByRole("button", { name: "Edit as text" }).click();
  const area = page.getByTestId("edit-text-area");
  await expect(area).toHaveValue(/Text edit target \(manual\)/);
  const original = await area.inputValue();
  expect(original).toContain(node.id);

  // Create review needs a preview of the current text.
  await expect(page.getByTestId("edit-text-create")).toBeDisabled();

  const lines = original.split("\n");
  const at = lines.findIndex((l) => l.startsWith("node ") && l.includes(node.id));
  expect(at).toBeGreaterThan(-1);
  const conf = lines.findIndex((l, i) => i > at && l.trim().startsWith("confidence "));
  expect(conf).toBeGreaterThan(at);
  lines[conf] = "  confidence 0.9";
  lines.push("", 'node text_new evidence "Added in the text panel"', "  domain TXT");
  await area.fill(lines.join("\n"));

  await page.getByTestId("edit-text-preview-btn").click();
  await expect(page.getByTestId("edit-text-preview")).toBeVisible();
  await expect(page.getByTestId("edit-text-ops")).toContainText("update_node");
  await expect(page.getByTestId("edit-text-ops")).toContainText("add_node");
  if (process.env.EGDL_SHOTS) await page.screenshot({ path: `${process.env.EGDL_SHOTS}/edit-as-text-preview.png` });
  expect(await head(), "preview writes nothing").toBe(headBefore);
  expect((await (await request.get("/api/graph")).json()).nodes.find((n: any) => n.id === node.id).confidence).not.toBe(0.9);

  // Editing again invalidates the preview: Create review is disabled until previewed.
  await area.press("End");
  await area.type(" ");
  await expect(page.getByTestId("edit-text-create")).toBeDisabled();
  await expect(page.getByTestId("edit-text-outdated")).toBeVisible();
  await page.getByTestId("edit-text-preview-btn").click();
  await expect(page.getByTestId("edit-text-create")).toBeEnabled();

  await page.getByTestId("edit-text-create").click();
  await expect(page).toHaveURL(/view=diff&compare=input:/);
  await expect(page.getByText("Loading comparison")).toHaveCount(0);
  if (process.env.EGDL_SHOTS) await page.screenshot({ path: `${process.env.EGDL_SHOTS}/edit-as-text-review.png` });
  expect(await head(), "creating a review commits nothing").toBe(headBefore);

  const proposals = await (await request.get("/api/proposals")).json();
  const proposal = proposals.find((p: any) => p.status === "pending") ?? proposals[0];
  const full = await (await request.get(`/api/proposals/${proposal.id}`)).json();
  const ops = full.operations as Array<{ id: string; opId?: string; op: { kind: string } }>;
  const opKey = (o: any) => o.opId ?? o.id;
  const update = ops.find((o) => o.op.kind === "update_node")!;
  const add = ops.find((o) => o.op.kind === "add_node")!;
  const decided = await request.post(`/api/proposals/${proposal.id}/decisions`, { data: { accept: [opKey(update)], reject: [opKey(add)], idempotencyKey: "edit-text-e2e" } });
  expect(decided.ok(), await decided.text()).toBe(true);

  const graph = await (await request.get("/api/graph")).json();
  expect(graph.nodes.find((n: any) => n.id === node.id)?.confidence, "accepted edit lands on the same node ID").toBe(0.9);
  expect(graph.nodes.some((n: any) => n.title === "Added in the text panel"), "rejected op never lands").toBe(false);
});

test("edit as text: invalid text shows located diagnostics and cannot create a review", async ({ page }) => {
  await page.goto("/map");
  await page.getByRole("button", { name: "Edit as text" }).click();
  const area = page.getByTestId("edit-text-area");
  await expect(area).not.toHaveValue("");
  await area.fill((await area.inputValue()) + '\nnode broken question "unterminated\n');
  await page.getByTestId("edit-text-preview-btn").click();
  await expect(page.getByTestId("edit-text-diags")).toContainText("DSL_SYNTAX");
  await expect(page.getByTestId("edit-text-create")).toBeDisabled();
  await page.getByTestId("edit-text-discard").click();
  await expect(page.getByTestId("edit-text")).toHaveCount(0);
});

test("an external AI-produced patch document takes the same review path: attribution ai, nothing committed until accepted", async ({ request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "question", title: "AI patch target", domain: "TXT" } })).json();
  const headSeq = async () => (await (await request.get("/api/revisions/head")).json()).seq as number;
  const before = await headSeq();
  const exported = await (await request.get("/api/interchange/snapshot?revision=head&encoding=egdl&profile=readable")).text();
  const namespace = /^namespace (\S+)/m.exec(exported)![1];
  const revision = /^revision (\d+) (\S+)/m.exec(exported)!;
  const doc = [
    "egdl 1.0 patch profile=readable",
    `namespace ${namespace}`,
    'generator ai "capability@1.2"',
    `base ${revision[1]} ${revision[2]}`,
    "",
    'op ai1: add node $ev evidence "AI proposed evidence"',
    "  domain TXT",
    `op ai2: add edge $edge $ev supports ${node.id} after ai1`,
    "",
  ].join("\n");
  const headers = { "content-type": "text/x-egdl" };
  const preview = await (await request.post("/api/interchange/validate?preview=1", { headers, data: doc })).json();
  expect(preview.status, JSON.stringify(preview.diagnostics)).toBe("valid");
  expect(await headSeq(), "preview writes nothing").toBe(before);
  const created = await request.post(`/api/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.previewDigest)}`, { headers: { ...headers, "Idempotency-Key": "edit-text-ai" }, data: doc });
  expect(created.status(), await created.text()).toBe(201);
  const { proposal } = await created.json();
  expect(await headSeq(), "nothing committed until accepted").toBe(before);
  const full = await (await request.get(`/api/proposals/${proposal.id}`)).json();
  expect(full.operations.every((o: any) => o.status === "pending")).toBe(true);
  // Only an explicit decision commits; the node then carries the producer's authorship, not a human's.
  const decided = await request.post(`/api/proposals/${proposal.id}/decisions`, { data: { accept: "all", idempotencyKey: "edit-text-ai-accept" } });
  expect(decided.ok(), await decided.text()).toBe(true);
  const added = (await (await request.get("/api/graph")).json()).nodes.find((n: any) => n.title === "AI proposed evidence");
  expect(added.authorship ?? added.attribution?.authorship).toBe("ai");
});

test("while the panel is open the map's single-key shortcuts do not reach the graph behind it", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "question", title: "Shortcut guard", domain: "TXT" } })).json();
  const head = async () => (await (await request.get("/api/revisions/head")).json()).seq as number;
  await page.goto(`/map?sel=node:${node.id}`);
  await page.getByRole("button", { name: "Edit as text" }).click();
  await expect(page.getByTestId("edit-text-area")).not.toHaveValue("");
  const before = await head();
  await page.getByTestId("edit-text-preview-btn").click();
  await expect(page.getByTestId("edit-text-preview")).toBeVisible();
  await page.getByTestId("edit-text-preview-btn").focus();
  await page.keyboard.press("f");
  await page.keyboard.press("Delete");
  await page.waitForTimeout(300);
  expect(await head(), "no shortcut wrote to the map").toBe(before);
  const n = (await (await request.get("/api/graph")).json()).nodes.find((x: any) => x.id === node.id);
  expect(n.frontier).toBeNull();
});

test("a create response that arrives after the panel was closed and reopened does not close or navigate the new panel", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "question", title: "Late response", domain: "TXT" } })).json();
  await page.goto("/map");
  await page.getByRole("button", { name: "Edit as text" }).click();
  const area = page.getByTestId("edit-text-area");
  await expect(area).toHaveValue(new RegExp(node.id));
  const lines = (await area.inputValue()).split("\n");
  lines.push("", 'node late_new evidence "Late panel node"', "  domain TXT");
  await area.fill(lines.join("\n"));
  await page.getByTestId("edit-text-preview-btn").click();
  await expect(page.getByTestId("edit-text-create")).toBeEnabled();

  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/interchange/imports**", async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await page.getByTestId("edit-text-create").click();
  await page.getByTestId("edit-text-discard").click();
  await expect(page.getByTestId("edit-text")).toHaveCount(0);
  await page.getByRole("button", { name: "Edit as text" }).click();
  await expect(page.getByTestId("edit-text")).toBeVisible();
  release();
  await page.waitForTimeout(500);
  await expect(page.getByTestId("edit-text"), "the new panel stays open").toBeVisible();
  await expect(page).not.toHaveURL(/view=diff/);
});

test("a later, deliberate submission of the same text after the first review was discarded creates a new review", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "question", title: "Resubmit after discard", domain: "TXT" } })).json();
  const openAndEdit = async () => {
    await page.goto("/map");
    await page.getByRole("button", { name: "Edit as text" }).click();
    const area = page.getByTestId("edit-text-area");
    await expect(area).toHaveValue(new RegExp(node.id));
    const lines = (await area.inputValue()).split("\n");
    const at = lines.findIndex((l) => l.startsWith("node ") && l.includes(node.id));
    const conf = lines.findIndex((l, i) => i > at && l.trim().startsWith("confidence "));
    lines[conf] = "  confidence 0.8";
    await area.fill(lines.join("\n"));
    await page.getByTestId("edit-text-preview-btn").click();
    await expect(page.getByTestId("edit-text-create")).toBeEnabled();
    await page.getByTestId("edit-text-create").click();
    await expect(page).toHaveURL(/compare=input:/);
    return /compare=input:([^&]+)/.exec(page.url())![1]!;
  };
  const first = await openAndEdit();
  const discarded = await request.post(`/api/proposals/${first}/discard`, { data: {} });
  expect(discarded.ok(), await discarded.text()).toBe(true);
  const second = await openAndEdit();
  expect(second, "a new deliberate attempt is a new review, not a replay of the discarded one").not.toBe(first);
});
