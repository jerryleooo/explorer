/**
 * #29 activation acceptance A0–A6 clicked through in a real browser (docs/spec-living-map-product-validation.md §3, §10.3
 * V2a/V3), on a clean local instance with its own D1 (project "browser" of playwright.activation.config.ts), structural
 * mode only — no AI, no provider, no network. Inputs: the synthetic trail in evals/product-demo/agent-harness-trail/.
 * The API spec (activation.app.spec.ts) checks the same steps through HTTP; this one proves a person can do them.
 *
 * Revisit: the browser clock is advanced three weeks (Playwright clock) so every relative time on the page reads
 * "3 weeks later". Server timestamps are real, so "what changed since your last visit" is driven by the cursor, which is
 * how the product defines it. A7 restore stays pending #16 Phase B. ARTIFACTS_DIR=<dir> keeps screenshots and evidence.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/activation";
const trail = (name: string) => readFileSync(`evals/product-demo/agent-harness-trail/${name}`, "utf8");
const H1 = "Tool errors compound because the harness retries without fresh context";

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

const evidence: Array<Record<string, unknown>> = [];
const record = (step: string, data: Record<string, unknown>) => evidence.push({ step, status: "pass", ...data });
test.beforeAll(() => mkdirSync(out, { recursive: true }));
test.afterAll(() => writeFileSync(`${out}/evidence-browser.json`, JSON.stringify({ spec: "activation.browser.spec.ts", steps: evidence }, null, 2) + "\n"));

async function get<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.ok(), `GET ${path} -> ${res.status()}`).toBeTruthy();
  return res.json();
}
const head = async (request: APIRequestContext) => (await get(request, "/revisions/head")).seq as number;
const graph = (request: APIRequestContext) => get<{ nodes: any[]; edges: any[] }>(request, "/graph");

const review = (page: Page) => page.getByRole("region", { name: "Review" });
const rows = (page: Page) => page.locator("[data-change-id][data-change-type]");

/** Sends one file through the composer (structural mode, per-source origin) and waits for its draft card. */
async function sendFile(page: Page, request: APIRequestContext, name: string, origin: "personal" | "mixed" | "external") {
  await page.goto("/map");
  await page.getByTestId("conversation-panel").waitFor();
  const turns = (await get(request, "/conversation")).turns.length as number;
  await page.getByTestId("file-input").setInputFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(trail(name)) });
  await page.getByTestId("attachment").locator("select").selectOption(origin);
  await page.getByTestId("send").click();
  const card = page.getByTestId("turn-card").nth(turns);
  await expect(card).toHaveAttribute("data-status", "completed");
  return card;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("explorer.lang")) localStorage.setItem("explorer.lang", "en");
  });
});

test("A0 clean workspace: friendly empty state with one next step, a hint on the map, no demo banner", async ({ page, request }) => {
  expect((await graph(request)).nodes, "run this project alone on a fresh local D1").toHaveLength(0);
  await page.goto("/");
  const empty = page.getByTestId("home-empty-state");
  await expect(empty).toContainText("see how your understanding changes");
  await expect(empty.getByRole("link", { name: "Paste a note or AI conversation" })).toBeVisible();
  await expect(page.getByTestId("sample-hint")).toContainText("pnpm demo");
  await expect(page.getByTestId("demo-banner")).toHaveCount(0);
  await expect(page.getByTestId("first-run")).toHaveCount(0);
  await page.screenshot({ path: `${out}/B-A0-home-empty.png` });
  await empty.getByRole("link", { name: "Paste a note or AI conversation" }).click();
  await expect(page).toHaveURL(/\/map$/);
  await expect(page.getByTestId("empty-map-hint")).toBeVisible();
  await expect(page.getByTestId("thread-empty")).toBeVisible();
  await expect(page.getByTestId("add-related-hint-panel")).toHaveCount(0);
  await page.screenshot({ path: `${out}/B-A0-map-empty.png` });
  record("A0", { nodes: 0 });
});

test("A1 first map: paste input-1, see a draft, review it in the browser and accept; the map changes only then", async ({ page, request }) => {
  const headBefore = await head(request);
  const card = await sendFile(page, request, "input-1-notes.md", "personal");
  await expect(page.getByTestId("tray-count")).toHaveText("1");
  expect((await graph(request)).nodes, "a draft changes nothing").toHaveLength(0);
  expect(await head(request)).toBe(headBefore);
  await card.getByRole("link", { name: /Review/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await expect(rows(page).first()).toBeVisible();
  await expect(review(page)).toContainText("approvable");
  await page.screenshot({ path: `${out}/B-A1-review.png` });
  await review(page).getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => (await graph(request)).nodes.length).toBeGreaterThanOrEqual(5);
  const revs: any[] = await get(request, "/revisions?limit=3");
  expect(revs[0]).toMatchObject({ kind: "proposal" });
  await page.goto("/");
  await expect(page.getByTestId("home-empty-state")).toHaveCount(0);
  await expect(page.getByTestId("first-run")).toContainText("Add a related source to see what changes");
  await page.screenshot({ path: `${out}/B-A1-home.png` });
  await page.goto("/map");
  await expect(page.getByTestId("add-related-hint-panel")).toContainText("Add a related source to see what changes");
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  record("A1", { revisionSeq: revs[0].seq, nodes: (await graph(request)).nodes.length });
});

test("A2-structural: input-2 shows what changed on the existing hypothesis (evidence and a link); accept in the browser", async ({ page, request }) => {
  const g0 = await graph(request);
  const h1 = g0.nodes.find((n) => n.title === H1);
  expect(h1).toBeTruthy();
  const headBefore = await head(request);
  const card = await sendFile(page, request, "input-2-ai-conversation.md", "mixed");
  expect(await head(request), "nothing committed before accept").toBe(headBefore);
  await card.getByRole("link", { name: /Review/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  // The per-input diff lists changes ON the pre-existing node: its new evidence anchor and its new link(s).
  const onExisting = rows(page).filter({ hasText: H1 });
  await expect.poll(() => onExisting.count()).toBeGreaterThanOrEqual(1);
  const types = await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-change-type")));
  record("A2-structural-rows", { changeTypes: types });
  await page.screenshot({ path: `${out}/B-A2-review.png` });
  expect((await graph(request)).nodes.length, "accepted map unchanged while reviewing").toBe(g0.nodes.length);
  await review(page).getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => head(request)).toBeGreaterThan(headBefore);
  const after = await graph(request);
  expect(after.nodes.find((n) => n.id === h1.id).sourceRefs.length, "the same node now cites input-2").toBeGreaterThan(h1.sourceRefs.length);
  expect(after.edges.filter((e) => e.sourceId === h1.id || e.targetId === h1.id).length).toBeGreaterThan(g0.edges.filter((e) => e.sourceId === h1.id || e.targetId === h1.id).length);
  record("A2-structural", { existingNodeId: h1.id, rowsOnExistingNode: await onExisting.count().catch(() => null) });
  await page.goto("/");
  await expect(page.getByTestId("first-run"), "the first-run steps disappear after the second source").toHaveCount(0);
});

const ids: Record<string, string> = {};
const FINDING_EDIT = "Truncating tool output to 2,000 characters cut failures from 31 to 12 (40 runs)";

test("A3 selective review in the browser: edit one change, reject another, accept the rest; the edited title is what lands", async ({ page, request }) => {
  const g0 = await graph(request);
  ids.h1 = g0.nodes.find((n) => n.title === H1)!.id;
  ids.frontier = g0.nodes.find((n) => n.frontier)!.id;
  const headBefore = await head(request);
  const card = await sendFile(page, request, "input-3-followup.md", "personal");
  const proposalId = (await get(request, "/conversation")).turns.at(-1).proposal.id as string;
  await card.getByRole("link", { name: /Review/ }).first().click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();

  // Edit: the finding's title, in the change card, before accepting it.
  await rows(page).and(page.locator('[data-change-type="node-added"]')).filter({ hasText: "Truncating tool output" }).click();
  const addCard = page.getByTestId("change-card").filter({ hasText: "add_node" });
  await addCard.getByRole("button", { name: /^Edit/ }).click();
  const form = page.getByRole("form", { name: "Edit operation" });
  await form.getByLabel("title").fill(FINDING_EDIT);
  await form.getByRole("button", { name: "Save edit" }).click();
  await expect(page.getByTestId("change-card").filter({ hasText: "add_node" })).toContainText("Edited from");

  // Reject: one other change (the first link or evidence that is not the finding), explicitly.
  const rejectRow = rows(page).and(page.locator('[data-change-type="edge-added"], [data-change-type="source-added"]')).first();
  await expect(rejectRow).toBeVisible();
  const rejectedText = (await rejectRow.innerText()).replace(/\s+/g, " ").trim();
  await rejectRow.click();
  await page.getByTestId("change-card").first().getByRole("button", { name: "Reject" }).click();
  await page.screenshot({ path: `${out}/B-A3-review.png` });

  // Nothing is in the map yet; then accept everything that is still approvable.
  expect(await head(request), "nothing committed while reviewing").toBe(headBefore);
  await review(page).getByRole("button", { name: "Accept all" }).click();
  await expect.poll(() => head(request)).toBeGreaterThan(headBefore);
  const view = await get(request, `/proposals/${proposalId}`);
  const statuses = view.operations.map((o: any) => o.status);
  expect(statuses).toContain("rejected");
  expect(statuses).toContain("accepted");
  expect(view.operations.some((o: any) => o.status === "pending"), "every operation was decided").toBeFalsy();
  const after = await graph(request);
  const finding = after.nodes.find((n) => n.title === FINDING_EDIT);
  expect(finding, "the edited title is what was committed").toBeTruthy();
  ids.finding = finding!.id;
  record("A3", { proposalId, rejected: rejectedText, statuses });
});

test("A4 manual editing in the browser (no AI): add a branch and edit notes; both are manual revisions by a human", async ({ page, request }) => {
  const before = await head(request);
  await page.goto(`/graph/${ids.h1}`);
  await expect(page.getByLabel("Title")).toHaveValue(H1);
  await page.getByLabel("Relation", { exact: true }).selectOption("supports");
  await page.getByLabel("New node type").selectOption("experiment");
  await page.locator("#quick-add-title").fill("Measure retry latency with and without fresh context");
  await page.locator("#quick-add-title").press("Enter");
  await expect.poll(() => head(request)).toBeGreaterThan(before);
  await page.getByLabel("Notes", { exact: true }).fill("Manual note: check this on the next 40 runs.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => head(request)).toBeGreaterThan(before + 1);
  const revs: any[] = await get(request, "/revisions?limit=10");
  const manual = revs.filter((r) => r.seq > before);
  expect(manual.length).toBeGreaterThanOrEqual(2);
  expect(manual.every((r) => r.kind === "manual" && r.actorType !== "ai")).toBeTruthy();
  const g = await graph(request);
  expect(g.nodes.find((n) => n.title.startsWith("Measure retry latency"))).toBeTruthy();
  record("A4", { manualRevisions: manual.map((r) => ({ seq: r.seq, kind: r.kind, actorType: r.actorType })) });
});

test("A5 frontier: set the next action on the unresolved question in the browser; it shows as 'Next step' on Home", async ({ page, request }) => {
  const before = await head(request);
  await page.goto(`/graph/${ids.frontier}`);
  await page.getByPlaceholder("Next action if resumed").fill("Run the 40 logged runs with tool output truncated at 2,000 characters");
  await page.getByRole("button", { name: "Save frontier" }).click();
  await expect.poll(() => head(request)).toBeGreaterThan(before);
  await page.goto("/");
  const hero = page.locator("article.hero").filter({ hasText: "Next step" });
  await expect(hero).toContainText("Run the 40 logged runs");
  await page.screenshot({ path: `${out}/B-A5-frontier.png` });
  record("A5", { frontierNodeId: ids.frontier });
});

test("A6 return after three weeks: 'What's changed' shows only what happened after Mark as seen; the cursor moves only on that click", async ({ page, request }) => {
  const cursor = async () => (await get(request, "/cursors/last_seen")).revisionSeq as number;
  // Leave: acknowledge everything so far with the button a returning reader would use.
  await page.goto("/");
  await expect(page.getByTestId("whats-changed")).toBeVisible();
  await page.getByTestId("whats-changed").getByRole("button", { name: "Mark as seen" }).click();
  await expect(page.getByTestId("whats-changed")).toHaveCount(0);
  const atLeave = await head(request);
  expect(await cursor()).toBe(atLeave);

  // One change lands later (a manual edit of the hypothesis' notes).
  await page.goto(`/graph/${ids.h1}`);
  await page.getByLabel("Notes", { exact: true }).fill("Week 4: fresh-context retries recovered 9 of 12 replayed failures.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => head(request)).toBeGreaterThan(atLeave);
  const latest = await head(request);

  // Revisit: the browser clock reads three weeks later (server timestamps are real; "since last visit" is cursor-based).
  await page.clock.setFixedTime(new Date(Date.now() + 21 * 24 * 3600 * 1000));
  await page.goto("/");
  const changed = page.getByTestId("whats-changed");
  await expect(changed).toContainText(`rev ${atLeave} → ${latest}`);
  await expect(changed.locator(".change-summary li")).toHaveCount(1);
  await expect(page.locator("article.hero").filter({ hasText: "Next step" })).toContainText("21 days ago");
  await page.screenshot({ path: `${out}/B-A6-return.png` });
  await page.reload();
  await expect(changed).toBeVisible();
  expect(await cursor(), "opening and reloading the app does not move the cursor").toBe(atLeave);

  // Review shows the same interval; leaving it does not acknowledge either.
  await changed.getByRole("link", { name: "Review" }).click();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
  expect(await cursor()).toBe(atLeave);
  await page.goto("/");
  await page.getByTestId("whats-changed").getByRole("button", { name: "Mark as seen" }).click();
  await expect(page.getByTestId("whats-changed")).toHaveCount(0);
  expect(await cursor(), "the explicit click moves the cursor to the head").toBe(latest);
  record("A6", { cursorAtLeave: atLeave, head: latest, clock: "browser +21 days", summaryItems: 1 });
});

test("A7 export: the archive validates and is byte-stable; restore into a clean instance is pending #16 Phase B", async ({ request }) => {
  const res = await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1");
  expect(res.ok()).toBeTruthy();
  const zip = await res.body();
  const validated = await (await request.post("/api/interchange/validate", { data: zip, headers: { "content-type": "application/zip" } })).json();
  expect(validated.valid, JSON.stringify(validated.diagnostics ?? [])).toBe(true);
  expect(Buffer.compare(zip, await (await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1")).body())).toBe(0);
  record("A7-export", { bytes: zip.length, level: validated.level, counts: validated.counts });
  evidence.push({ step: "A7-restore", status: "pending", pendingOn: "#16 Phase B (https://github.com/jerryleooo/explorer/issues/16)" });
});
