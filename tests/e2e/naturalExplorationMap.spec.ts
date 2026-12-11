/**
 * #8 acceptance in a real browser against the real Worker/D1 (`vite dev` over a throwaway local D1).
 * Slice 8C covers the Compact List legs of AC11 and AC14; the Hybrid Map legs arrive with 8D.
 */
import { expect, test, type Page } from "@playwright/test";
import { SMALL, createPatch, seedSmall } from "../../scripts/seed-diff-fixture.mjs";
import { useApp } from "../../e2e/helpers";

const row = (page: Page, text: string | RegExp) => page.getByRole("treeitem").filter({ hasText: text }).first();
const panel = (page: Page, name: string | RegExp) => page.getByRole("tab", { name });

async function expandAll(page: Page) {
  await expect(page.getByTestId("list-tree")).toBeVisible();
  for (const group of await page.locator('[data-testid^="group-"]').all()) {
    if ((await group.getAttribute("aria-expanded")) === "false") await group.click();
  }
}

test.describe("AC11 review from Compact List", () => {
  const app = useApp((api) => seedSmall(api, "e"));
  const quote = SMALL.quotes.attach;

  test("AC11 navigate relationships, inspect evidence and changes, then selectively accept and reject", async ({ page }) => {
    const { b1 } = app.seed.proposals;
    await page.goto(`${app.url}/list?compare=input:${b1}&mode=after`);
    await expandAll(page);

    // Directed relationships by keyboard: focus a node, open its links, follow one.
    const hypothesis = row(page, SMALL.titles.hAfter);
    await hypothesis.focus();
    await page.keyboard.press("ArrowRight");
    const links = page.getByTestId(/^link-/);
    await expect(links.first()).toBeVisible();
    expect(await links.count()).toBeGreaterThanOrEqual(2);
    await page.keyboard.press("ArrowDown");
    await expect(links.first()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("detail")).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(hypothesis).toBeFocused();

    // The same source quote the pending operation carries, shown as draft evidence.
    await row(page, SMALL.titles.e1).click();
    const detail = page.getByTestId("detail");
    await expect(detail).toContainText(SMALL.titles.e1);
    const evidence = detail.getByRole("region", { name: "Evidence" });
    await expect(evidence.locator("blockquote").filter({ hasText: "CoWoS booked" })).toBeVisible();
    await expect(evidence).toContainText("Draft");
    await expect(evidence.getByRole("link", { name: /Open source/ }).first()).toBeVisible();

    // Change details: authoritative count, fields, evidence.
    await panel(page, /Changes/).click();
    const total = Number(((await page.getByTestId("change-totals").textContent()) ?? "").match(/\d+/)![0]);
    const pending = (await app.get(`/proposals/${b1}/diff`)).pending.entries.length;
    expect(total).toBe(pending);
    await page.getByTestId(/^change-/).filter({ hasText: "node changed" }).first().click();
    await expect(page.locator(".clist-change-detail .field-diffs").first()).toContainText(SMALL.titles.h);

    // Review: pending op IDs and dependencies at one review version.
    await panel(page, /Review/).click();
    const review = page.getByTestId("review-panel");
    await expect(review).toHaveAttribute("data-review-seq", "0");
    const op = (id: string) => page.getByTestId(`op-${app.seed.run}-b1-${id}`);
    await expect(op("e2h")).toContainText(`${app.seed.run}-b1-e2`);

    // Accepting the link alone asks for its prerequisite.
    await op("e2h").getByRole("checkbox").check();
    await review.getByRole("button", { name: /Accept selected/ }).click();
    await expect(page.getByTestId("dependency-prompt")).toContainText(`${app.seed.run}-b1-e2`);
    const headBefore = (await app.get("/revisions/head")).seq;
    expect((await app.get(`/proposals/${b1}`)).operations.every((o: any) => o.status === "pending")).toBe(true);
    await page.getByRole("button", { name: "Accept with prerequisites" }).click();
    await expect(page.getByTestId(`op-${app.seed.run}-b1-e2h`)).toHaveCount(0);
    expect((await app.get("/revisions/head")).seq).toBe(headBefore + 1);

    // Reject one operation explicitly; it leaves the list, nothing else changes.
    await op("r-status").getByRole("checkbox").check();
    await review.getByRole("button", { name: "Reject selected" }).click();
    await expect(op("r-status")).toHaveCount(0);
    const ops = Object.fromEntries((await app.get(`/proposals/${b1}`)).operations.map((o: any) => [o.id, o.status]));
    expect(ops[`${app.seed.run}-b1-e2`]).toBe("accepted");
    expect(ops[`${app.seed.run}-b1-e2h`]).toBe("accepted");
    expect(ops[`${app.seed.run}-b1-r-status`]).toBe("rejected");
    expect(ops[`${app.seed.run}-b1-merge`]).toBe("pending");
    expect((await app.get("/revisions/head")).seq).toBe(headBefore + 1);

    // A reload shows the same revision, outcomes and evidence from the server.
    await page.reload();
    await panel(page, /Review/).click();
    await expect(page.getByTestId(`op-${app.seed.run}-b1-merge`)).toBeVisible();
    await expect(page.getByTestId(`op-${app.seed.run}-b1-e2`)).toHaveCount(0);
    await expect(page.getByTestId("identity")).toContainText(`rev ${headBefore + 1}`);
    await page.goto(`${app.url}/list?sel=node:${app.seed.run}-e2`);
    await expect(page.getByTestId("detail").getByRole("region", { name: "Evidence" }).locator("blockquote")).toContainText("良率");
    void quote;
  });

  test("AC11 a stale conflicting selection applies nothing and reloads from the server", async ({ page, request }) => {
    const { b1 } = app.seed.proposals;
    await page.goto(`${app.url}/list?compare=input:${b1}&mode=after`);
    await panel(page, /Review/).click();
    const review = page.getByTestId("review-panel");
    const seq = await review.getAttribute("data-review-seq");
    // A second tab edits the node the update_node operation expects to find unchanged.
    const hypothesis = app.seed.ids.h as string;
    const edited = await request.patch(`${app.url}/api/nodes/${hypothesis}`, { data: { title: "edited in another tab" } });
    expect(edited.ok()).toBeTruthy();
    const head = (await app.get("/revisions/head")).seq;
    const ops = async () => JSON.stringify((await app.get(`/proposals/${b1}`)).operations.map((o: any) => [o.id, o.status]));
    const before = await ops();
    // Mixed selection: one operation that is fine, one that conflicts.
    for (const id of ["qe1", "h"]) await page.getByTestId(`op-${app.seed.run}-b1-${id}`).getByRole("checkbox").check();
    await review.getByRole("button", { name: /Accept selected/ }).click();
    await expect(page.getByTestId("review-conflict")).toBeVisible();
    expect(await ops()).toBe(before);
    expect((await app.get("/revisions/head")).seq).toBe(head);
    expect((await app.get("/cursors/last_seen")).revisionSeq).toBe(app.seed.baseSeq);
    expect(seq).not.toBeNull();
    // The reloaded list now shows the edited title and a newer head.
    await page.goto(`${app.url}/list`);
    await expandAll(page);
    await expect(row(page, "edited in another tab")).toBeVisible();
  });
});

test.describe("Compact List screenshots", () => {
  const app = useApp((api) => seedSmall(api, "g"));
  for (const scheme of ["light", "dark"] as const) {
    test(`screenshots in ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${app.url}/list?compare=input:${app.seed.proposals.b1}&mode=diff&sel=node:${app.seed.ids.h}`);
      await expandAll(page);
      await row(page, SMALL.titles.hAfter).focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("detail")).toBeVisible();
      await page.screenshot({ path: `e2e/artifacts/list-detail-${scheme}.png` });
      await panel(page, /Changes/).click();
      await expect(page.getByTestId("change-totals")).toBeVisible();
      await page.screenshot({ path: `e2e/artifacts/list-changes-${scheme}.png` });
      await panel(page, /Review/).click();
      await expect(page.getByTestId("review-panel")).toBeVisible();
      await page.screenshot({ path: `e2e/artifacts/list-review-${scheme}.png` });
    });
  }
});

test.describe("AC14 manual editing from Compact List without AI", () => {
  const app = useApp(async () => null);
  const revisions = async () => (await app.get<Array<{ seq: number; kind: string }>>("/revisions?limit=200")).filter((r) => r.seq > 0);

  test("AC14 create, edit, relate, frontier, merge and delete, each exactly one manual revision", async ({ page }) => {
    expect((await app.get("/capabilities")).aiExtraction).toBe(false);
    // Empty workspace; then a pending AI draft that manual edits must never touch.
    const baseSeq = (await app.get("/revisions/head")).seq;
    const draft = await createPatch(app.api, {
      source: { kind: "text", origin: "external", name: "ai-draft.md", content: "ai" },
      operations: [{ opId: "ai-1", kind: "add_node", node: { id: "ai-draft-1", type: "hypothesis", title: "AI 草稿 draft", domain: "Draft" } }],
    });
    const draftOps = async () => JSON.stringify((await app.get(`/proposals/${draft.proposal.id}`)).operations.map((o: any) => [o.id, o.status]));
    const pendingBefore = await draftOps();
    const lastSeen = (await app.get("/cursors/last_seen")).revisionSeq;

    await page.goto(`${app.url}/list`);
    const create = page.getByTestId("create-form");
    await expect(create).toBeVisible();
    await expect(page.getByTestId("empty-list")).toBeVisible();
    const count = async () => (await revisions()).length;
    const once = async (label: string, action: () => Promise<void>) => {
      const before = await revisions();
      await action();
      await expect.poll(async () => (await revisions()).length, { message: label }).toBe(before.length + 1);
      expect((await revisions()).at(0)!.kind, label).toBe("manual");
    };

    // Blank titles never reach the server; invalid server input shows its validation error and writes nothing.
    await expect(create.getByRole("button", { name: "Create" })).toBeDisabled();
    const start = await count();

    await once("create on empty canvas", async () => {
      await create.getByLabel("New node title").fill("新问题 Why?");
      await create.getByLabel("New node domain").fill("Manual");
      await create.getByRole("button", { name: "Create" }).click();
      await expect(page.getByTestId("detail")).toContainText("新问题 Why?");
    });
    const detail = page.getByTestId("detail");

    await once("branch", async () => {
      await detail.getByLabel("Branch title").fill("分支假设 Branch");
      await detail.getByRole("button", { name: "Add branch" }).click();
      await expect(detail).toContainText("分支假设 Branch");
    });
    await expandAll(page);

    // Cancel and Escape discard unsaved edits without a write.
    const afterBranch = await count();
    const edit = detail.getByTestId("edit-form");
    await edit.getByLabel("Title").fill("changed but not saved");
    await edit.getByRole("button", { name: "Cancel" }).click();
    await expect(edit.getByLabel("Title")).toHaveValue("分支假设 Branch");
    await edit.getByLabel("Title").fill("also discarded");
    await edit.getByLabel("Title").press("Escape");
    await expect(edit.getByLabel("Title")).toHaveValue("分支假设 Branch");
    expect(await count()).toBe(afterBranch);

    // Server validation: confidence above 100% is refused with its message and nothing is written.
    await edit.getByLabel("Confidence percent").fill("250");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("command-error")).toBeVisible();
    expect(await count()).toBe(afterBranch);

    await once("edit fields", async () => {
      await edit.getByLabel("Confidence percent").fill("40");
      await edit.getByLabel("Title").fill("分支假设（改）");
      await edit.getByLabel("Notes").fill("details 细节");
      await edit.getByLabel("Status").selectOption("needs_more_evidence");
      await edit.getByLabel("Domain").fill("Manual");
      await edit.getByRole("button", { name: "Save" }).click();
      await expect(page.getByTestId("tree-wait")).toHaveCount(0);
      await expect(row(page, "分支假设（改）")).toBeVisible();
    });

    // Frontier: mark, edit next action, resolve, reopen.
    await once("mark frontier", async () => {
      await detail.getByTestId("frontier-form").getByLabel("Next action").fill("check packaging");
      await detail.getByRole("button", { name: "Mark as frontier" }).click();
      await expect(detail.getByTestId("next-action")).toContainText("check packaging");
    });
    await once("edit next action", async () => {
      await detail.getByTestId("frontier-form").getByLabel("Next action").fill("check yield");
      await detail.getByRole("button", { name: "Save frontier" }).click();
      await expect(detail.getByTestId("next-action")).toContainText("check yield");
    });
    await once("resolve frontier", async () => {
      await detail.getByRole("button", { name: "Resolve" }).click();
      await expect(detail.getByTestId("next-action")).toHaveCount(0);
    });
    await once("reopen frontier", async () => {
      await detail.getByTestId("frontier-form").getByLabel("Next action").fill("again");
      await detail.getByRole("button", { name: "Mark as frontier" }).click();
      await expect(detail.getByTestId("next-action")).toContainText("again");
    });

    // A second node to connect to and merge.
    await page.getByTestId("create-form").getByLabel("New node title").fill("Second node 第二个");
    await page.getByTestId("create-form").getByLabel("New node domain").fill("Manual");
    await once("create second", async () => {
      await page.getByTestId("create-form").getByRole("button", { name: "Create" }).click();
      await expect(detail).toContainText("Second node 第二个");
    });
    await row(page, "分支假设（改）").click();
    await expandAll(page);
    await once("connect", async () => {
      const relation = detail.getByTestId("relation-form");
      await relation.getByLabel("Relation target filter").fill("Second");
      await relation.getByLabel("Relation target", { exact: true }).selectOption({ label: "Second node 第二个" });
      await relation.getByLabel("Relation type").selectOption("supports");
      await relation.getByRole("button", { name: "Add relation" }).click();
      await expect(detail.getByTestId(/^conn-/).filter({ hasText: "Second node 第二个" })).toBeVisible();
    });
    await once("retype", async () => {
      await detail.getByLabel("Relation type to Second node 第二个").selectOption("contradicts");
      await expect(detail.getByLabel("Relation type to Second node 第二个")).toHaveValue("contradicts");
    });
    await once("remove relation", async () => {
      await detail.getByRole("button", { name: "Remove relation to Second node 第二个" }).click();
      await expect(detail.getByTestId(/^conn-/).filter({ hasText: "Second node 第二个" })).toHaveCount(0);
    });

    // Merge shows its impact; cancelling writes nothing, confirming writes once.
    await row(page, "Second node 第二个").click();
    const beforeMerge = await count();
    await detail.getByLabel("Merge into filter").fill("分支");
    await detail.getByLabel("Merge into", { exact: true }).selectOption({ label: "分支假设（改）" });
    await detail.getByRole("button", { name: "Merge…" }).click();
    const impact = page.getByTestId("impact-dialog");
    await expect(impact).toContainText("connections affected");
    await impact.getByRole("button", { name: "Cancel" }).click();
    expect(await count()).toBe(beforeMerge);
    await detail.getByRole("button", { name: "Merge…" }).click();
    await impact.press("Escape");
    await expect(impact).toHaveCount(0);
    expect(await count()).toBe(beforeMerge);
    await once("merge", async () => {
      await detail.getByRole("button", { name: "Merge…" }).click();
      await page.getByTestId("impact-dialog").getByRole("button", { name: "Merge", exact: true }).click();
      await expect(page.getByTestId("impact-dialog")).toHaveCount(0);
    });

    // Delete likewise.
    await expect(detail).toContainText("分支假设（改）");
    const beforeDelete = await count();
    await detail.getByRole("button", { name: "Delete…" }).click();
    await expect(page.getByTestId("impact-dialog")).toContainText("evidence");
    await page.getByTestId("impact-dialog").getByRole("button", { name: "Cancel" }).click();
    expect(await count()).toBe(beforeDelete);
    await once("delete", async () => {
      await detail.getByRole("button", { name: "Delete…" }).click();
      await page.getByTestId("impact-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(page.getByTestId("detail-empty")).toBeVisible();
    });

    expect(await count()).toBeGreaterThan(start + 10);
    // Drafts untouched, no acknowledgement, and the history lists every step as manual.
    expect(await draftOps()).toBe(pendingBefore);
    expect((await app.get("/cursors/last_seen")).revisionSeq).toBe(lastSeen);
    const kinds = new Set((await revisions()).filter((r) => r.seq > baseSeq).map((r) => r.kind));
    expect([...kinds]).toEqual(["manual"]);

    // Switching views and reloading changes nothing.
    const head = (await app.get("/revisions/head")).seq;
    await page.goto(`${app.url}/map`);
    await page.goto(`${app.url}/list`);
    await page.reload();
    await expect(page.getByTestId("identity")).toContainText(`rev ${head}`);
    expect((await app.get("/revisions/head")).seq).toBe(head);
  });

  test("AC14 a comparison of an earlier revision opens read-only with no edit controls", async ({ page }) => {
    // An earlier point of history, with the head already beyond it.
    await app.api("POST", "/nodes", { type: "question", title: "earlier node", domain: "Manual" });
    const earlier = (await app.get("/revisions/head")).seq;
    await app.api("POST", "/nodes", { type: "question", title: "later edit", domain: "Manual" });
    await page.goto(`${app.url}/list?compare=rev:0..${earlier}&mode=after`);
    await expandAll(page);
    const first = page.getByRole("treeitem").filter({ has: page.locator(".clist-title") }).first();
    await first.click();
    await expect(page.getByTestId("detail")).toBeVisible();
    await expect(page.getByTestId("read-only")).toBeVisible();
    await expect(page.getByTestId("edit-form")).toHaveCount(0);
    await expect(page.getByTestId("create-form")).toHaveCount(0);
  });
});

test.describe("AC14 long content and stale edits in Compact List", () => {
  const app = useApp(async () => undefined);

  test("AC14 a long note and a high-degree entity page in, and a stale save is refused without a revision", async ({ page }) => {
    const hub = (await app.api("POST", "/nodes", { type: "question", title: "Hub entity", body: "x".repeat(4000) + "TAIL-MARKER", domain: "Star" })).body.node.id as string;
    for (let i = 0; i < 245; i++) await app.api("POST", "/nodes", { type: "evidence", title: `Leaf ${String(i).padStart(3, "0")}`, domain: "Star", parent: { nodeId: hub, edgeType: "led_to" } });

    await page.goto(`${app.url}/list`);
    await expandAll(page);
    await row(page, "Hub entity").click();
    const detail = page.getByTestId("detail");
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId("body")).not.toContainText("TAIL-MARKER");
    await expect(detail.getByLabel("Notes")).toBeDisabled();
    await detail.getByRole("button", { name: "Load the rest of the note" }).click();
    await expect(detail.getByTestId("body")).toContainText("TAIL-MARKER");
    await expect(detail.getByLabel("Notes")).toBeEnabled();
    await expect(detail.getByLabel("Notes")).toHaveValue(/TAIL-MARKER$/);

    await expect(detail.locator('[data-testid^="conn-"]')).toHaveCount(240);
    await detail.getByRole("button", { name: /Show more connections/ }).click();
    await expect(detail.locator('[data-testid^="conn-"]')).toHaveCount(245);
    await expect(detail.getByRole("button", { name: /Show more connections/ })).toHaveCount(0);

    // Another tab saves first; this tab's form is stale and must not overwrite it.
    const revisions = async () => (await app.get("/revisions?limit=500")).length;
    await detail.getByTestId("edit-form").getByLabel("Title").fill("Hub (this tab)");
    await app.api("PATCH", `/nodes/${hub}`, { title: "Hub (other tab)" });
    const before = await revisions();
    await detail.getByTestId("edit-form").getByRole("button", { name: "Save" }).click();
    await expect(detail.getByRole("alert")).toContainText(/changed since you opened it/i);
    expect(await revisions()).toBe(before);
    expect((await app.get("/graph")).nodes.find((n: any) => n.id === hub).title).toBe("Hub (other tab)");
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Hub (other tab)");
  });

  test("AC14 a delete confirmed before another tab added a relation is refused and removes nothing", async ({ page }) => {
    const mk = async (title: string) => (await app.api("POST", "/nodes", { type: "question", title, domain: "Confirm" })).body.node.id as string;
    const victim = await mk("Victim node");
    const other = await mk("Other node");
    await page.goto(`${app.url}/list`);
    await expandAll(page);
    await row(page, "Victim node").click();
    const detail = page.getByTestId("detail");
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Victim node");
    await detail.getByRole("button", { name: "Delete…" }).click();
    const dialog = page.getByTestId("impact-dialog");
    await expect(dialog).toContainText("0 connections affected");
    // The other tab relates the node while the confirmation is open; the node's own version does not change.
    await app.api("POST", "/edges", { sourceId: other, targetId: victim, type: "supports" });
    const [revisionsBefore, edgesBefore] = [(await app.get("/revisions?limit=500")).length, (await app.get("/graph")).edges.length];
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(detail.getByTestId("command-error")).toContainText(/relationships of this node changed/i);
    expect((await app.get("/revisions?limit=500")).length).toBe(revisionsBefore);
    const graph = await app.get("/graph");
    expect(graph.edges.length).toBe(edgesBefore);
    expect(graph.nodes.some((n: any) => n.id === victim)).toBe(true);
    // Reloaded: the dialog shows the new relation, and confirming it now deletes both together.
    await detail.getByRole("button", { name: "Delete…" }).click();
    await expect(page.getByTestId("impact-dialog")).toContainText("1 connection affected");
    await page.getByTestId("impact-dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(async () => (await app.get("/graph")).nodes.some((n: any) => n.id === victim)).toBe(false);
  });
});

test.describe("AC14 attach evidence from Compact List", () => {
  const app = useApp((api) => seedSmall(api, "v"));

  test("AC14 evidence attached from the list is one manual revision and shows in the detail", async ({ page }) => {
    const revisions = async () => (await app.get("/revisions?limit=500")) as Array<{ seq: number; kind: string }>;
    await page.goto(`${app.url}/list`);
    await expandAll(page);
    await row(page, SMALL.titles.q).click();
    const detail = page.getByTestId("detail");
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText(SMALL.titles.q);
    const form = detail.getByTestId("evidence-form");
    const before = (await revisions()).length;

    // A quote that is not in the source is refused with the server's message and writes nothing.
    await form.getByLabel("Evidence source").selectOption({ label: "v-supply-chain.md" });
    await form.getByLabel("Evidence first line").fill("1");
    await form.getByLabel("Evidence last line").fill("1");
    await form.getByLabel("Evidence quote").fill("this text is not in the source");
    await form.getByRole("button", { name: "Attach evidence" }).click();
    await expect(detail.getByTestId("command-error")).toContainText(/quote does not appear/i);
    expect((await revisions()).length).toBe(before);

    await form.getByLabel("Evidence quote").fill("SK hynix");
    await form.getByRole("button", { name: "Attach evidence" }).click();
    await expect.poll(async () => (await revisions()).length).toBe(before + 1);
    expect((await revisions())[0]!.kind).toBe("manual");
    await expect(detail.getByRole("region", { name: "Evidence", exact: true })).toContainText("SK hynix");
  });
});
