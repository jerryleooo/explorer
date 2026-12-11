/**
 * #29 activation acceptance A0–A7 (docs/spec-living-map-product-validation.md §3, §10.3 V2a/V2b/V3/V4) on a clean local
 * instance: `vite dev` + its own fresh local D1 (playwright.activation.config.ts; the default app suite excludes this
 * spec), structural mode only — no AI, no provider, no network. Inputs are the synthetic trail in
 * evals/product-demo/agent-harness-trail/. Steps whose dependency is not on `main` are reported as pending with the
 * public issue, never simulated. Run with `pnpm e2e:activation`.
 * ARTIFACTS_DIR=<dir> keeps screenshots and evidence.json there (default test-results/activation).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/activation";
const trail = (name: string) => readFileSync(`evals/product-demo/agent-harness-trail/${name}`, "utf8");
const fixture = JSON.parse(trail("contract/input-2-update-node.json")) as {
  label: string;
  target: { type: string; title: string };
  set: Record<string, unknown>;
};

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

type Step = { step: string; status: "pass" | "pending"; evidence: Record<string, unknown>; pendingOn?: string };
const evidence: Step[] = [];
const record = (step: string, data: Record<string, unknown>, pendingOn?: string) =>
  evidence.push({ step, status: pendingOn ? "pending" : "pass", evidence: data, ...(pendingOn ? { pendingOn } : {}) });

test.beforeAll(() => mkdirSync(out, { recursive: true }));
test.afterAll(() => writeFileSync(`${out}/evidence.json`, JSON.stringify({ spec: "activation.app.spec.ts", steps: evidence }, null, 2) + "\n"));

async function get<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.ok(), `GET ${path} -> ${res.status()} ${res.ok() ? "" : await res.text()}`).toBeTruthy();
  return res.json();
}
async function send<T = any>(request: APIRequestContext, method: "post" | "put" | "patch", path: string, data?: unknown): Promise<T> {
  const res = await request[method](`/api${path}`, data === undefined ? {} : { data });
  expect(res.ok(), `${method.toUpperCase()} ${path} -> ${res.status()} ${res.ok() ? "" : await res.text()}`).toBeTruthy();
  return res.json();
}

/** Submits one structural (no-AI) turn and waits for its draft proposal. */
async function structuralTurn(request: APIRequestContext, clientTurnId: string, name: string, origin: "personal" | "mixed" | "external") {
  const { turn } = await send(request, "post", "/conversation/turns", {
    clientTurnId,
    intent: "organize",
    mode: "structural",
    attachments: [{ name, content: trail(name), origin }],
  });
  let current = turn;
  for (let i = 0; i < 50 && current.status !== "completed"; i++) {
    expect(["queued", "running", "completed"], `turn ${clientTurnId} status ${current.status}`).toContain(current.status);
    await new Promise((r) => setTimeout(r, 100));
    current = (await get(request, `/conversation/turns/${turn.id}`)).turn;
  }
  expect(current.status).toBe("completed");
  const proposalId = current.proposal?.id ?? current.proposalId;
  expect(proposalId, "a structural turn yields a draft proposal").toBeTruthy();
  return { turn: current, proposalId: proposalId as string };
}

const head = async (request: APIRequestContext) => (await get(request, "/revisions/head")).seq as number;
const graph = async (request: APIRequestContext) => get<{ nodes: any[]; edges: any[] }>(request, "/graph");
const proposal = async (request: APIRequestContext, id: string) => get(request, `/proposals/${id}`);
const findNode = (nodes: any[], title: string) => nodes.find((n) => n.title === title);

async function openMap(page: Page) {
  await page.addInitScript(() => {
    if (!localStorage.getItem("explorer.lang")) localStorage.setItem("explorer.lang", "en");
  });
  // #61: the composer lives in the Capture panel, which is closed until asked for; `?intent=capture` is its deep link.
  await page.goto("/map?intent=capture");
  await page.getByTestId("conversation-panel").waitFor();
}

const ids: Record<string, string> = {};
const seqs = { a0: 0, a1: 0, a2: 0, a2s: 0, a3: 0, a4: 0, a5: 0 };
const H1 = "Tool errors compound because the harness retries without fresh context";

test("A0 clean workspace: no nodes, no revisions beyond the baseline, empty composer", async ({ page, request }) => {
  const g = await graph(request);
  expect(g.nodes, "run this spec alone on a fresh local D1").toHaveLength(0);
  seqs.a0 = await head(request);
  await openMap(page);
  await expect(page.getByTestId("thread-empty")).toBeVisible();
  await expect(page.getByTestId("mode-structural")).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: `${out}/A0-clean-workspace.png` });
  record("A0", { nodes: 0, headSeq: seqs.a0 });
});

test("A1 first map: input-1 → draft only → explicit accept → one proposal revision", async ({ page, request }) => {
  const { proposalId } = await structuralTurn(request, "activation-a1", "input-1-notes.md", "personal");
  expect((await graph(request)).nodes, "nothing committed before accept").toHaveLength(0);
  expect(await head(request)).toBe(seqs.a0);
  const before = await proposal(request, proposalId);
  const addNodes = before.operations.filter((o: any) => o.op.kind === "add_node");
  expect(addNodes.length).toBeGreaterThanOrEqual(4);
  expect(before.operations.every((o: any) => o.status === "pending")).toBeTruthy();

  const decided = await send(request, "post", `/proposals/${proposalId}/decisions`, { accept: "all", idempotencyKey: "act-a1-accept" });
  expect(decided.revision?.kind).toBe("proposal");
  seqs.a1 = decided.revision.seq;
  const g = await graph(request);
  ids.h1 = findNode(g.nodes, H1)?.id;
  expect(ids.h1, "input-1 hypothesis accepted").toBeTruthy();
  ids.frontier = g.nodes.find((n) => n.frontier)?.id;
  expect(ids.frontier, "the Next: line is a frontier").toBeTruthy();
  await openMap(page);
  await page.screenshot({ path: `${out}/A1-first-map.png` });
  record("A1", { proposalId, revisionSeq: seqs.a1, acceptedNodes: g.nodes.length, addNodeOps: addNodes.length });
});

test("A2-structural (V2a): input-2 attaches evidence to and links new claims to the existing input-1 node; pending until accept", async ({ request }) => {
  const graphBefore = JSON.stringify(await graph(request));
  const { proposalId } = await structuralTurn(request, "activation-a2", "input-2-ai-conversation.md", "mixed");
  const view = await proposal(request, proposalId);
  const attach = view.operations.filter((o: any) => o.op.kind === "attach_source" && o.op.nodeId === ids.h1);
  const edgeById = new Map<string, any>(view.graph.edges.map((e: any) => [e.id, e]));
  const linkToExisting = view.operations.filter((o: any) => {
    const edge = o.op.kind === "add_edge" ? edgeById.get(o.op.edgeId) : undefined;
    return edge && (edge.sourceId === ids.h1 || edge.targetId === ids.h1);
  });
  expect(attach, "attach_source on the pre-existing hypothesis").toHaveLength(1);
  expect(linkToExisting.length, "≥ 1 new edge whose endpoint is the pre-existing hypothesis").toBeGreaterThanOrEqual(1);
  expect(view.operations.every((o: any) => o.status === "pending")).toBeTruthy();
  const headBefore = await head(request);
  expect(headBefore, "nothing committed before accept").toBe(seqs.a1);
  expect(JSON.stringify(await graph(request)), "accepted graph unchanged before accept").toBe(graphBefore);
  const draftDiff = await get(request, `/proposals/${proposalId}/diff?part=proposed`);
  expect(draftDiff.available).toBe(true);
  const names = (e: any) => e.entityId === ids.h1 || e.after?.nodeId === ids.h1 || e.after?.source?.nodeId === ids.h1 || e.after?.target?.nodeId === ids.h1;
  const draftEntriesOnExisting = draftDiff.proposed.entries.filter(names);
  expect(draftEntriesOnExisting.map((e: any) => e.entityType).sort(), "per-input diff shows evidence and a link on the existing node").toEqual(expect.arrayContaining(["anchor", "edge"]));

  const decided = await send(request, "post", `/proposals/${proposalId}/decisions`, { accept: "all", idempotencyKey: "act-a2-accept" });
  seqs.a2 = decided.revision.seq;
  const committed = await get(request, `/diff?from=${seqs.a1}&to=${seqs.a2}`);
  const touched = committed.entries.filter(names);
  expect(touched.length, "after accept, the revision touches the pre-existing node ID").toBeGreaterThanOrEqual(1);
  expect(touched.map((e: any) => e.entityType), "both effects were committed: the anchor and the edge(s)").toEqual(expect.arrayContaining(["anchor", "edge"]));
  const after = await graph(request);
  const h1 = findNode(after.nodes, H1);
  expect(h1.id).toBe(ids.h1);
  expect(h1.sourceRefs, "input-2's source is now evidence on the same node").toContain(attach[0].op.sourceId);
  for (const link of linkToExisting) {
    const edge = after.edges.find((e: any) => e.id === link.op.edgeId);
    expect(edge, `edge ${link.op.edgeId} is in the accepted graph`).toBeTruthy();
    expect([edge.sourceId, edge.targetId], "and still ends at the pre-existing node").toContain(ids.h1);
  }
  record("A2-structural", {
    proposalId,
    revisionSeq: seqs.a2,
    existingNodeId: ids.h1,
    attachSourceOps: attach.length,
    edgesToExistingNode: linkToExisting.length,
    draftEntriesOnExistingNode: draftEntriesOnExisting.map((e: any) => `${e.entityType}:${e.kind}`),
    committedEntriesOnExistingNode: touched.map((e: any) => `${e.entityType}:${e.kind}`),
  });
});

test("A2-semantic (V2b): contract fixture update_node on the same ID through the #6 typed-patch path; applied only after accept", async ({ request }) => {
  expect(fixture.label).toBe("contract fixture — not a model run");
  const created = await send(request, "post", "/patches", {
    source: { kind: "conversation", origin: "mixed", name: "input-2 (contract fixture — not a model run)", content: trail("input-2-ai-conversation.md") },
    inputKind: "patch",
    operations: [{ kind: "update_node", nodeId: ids.h1, set: fixture.set }],
    idempotencyKey: "act-a2-semantic",
  });
  const proposalId = created.proposal?.id ?? created.id;
  const view = await proposal(request, proposalId);
  expect(view.operations).toHaveLength(1);
  expect(view.operations[0]).toMatchObject({ status: "pending", op: { kind: "update_node", nodeId: ids.h1 } });
  const pre = findNode((await graph(request)).nodes, H1);
  expect(pre.id).toBe(ids.h1);
  expect({ status: pre.status, confidence: pre.confidence }, "fields unchanged before accept").toEqual({ status: "open", confidence: null });
  expect(await head(request), "nothing committed before accept").toBe(seqs.a2);
  const decided = await send(request, "post", `/proposals/${proposalId}/decisions`, { accept: "all", idempotencyKey: "act-a2-semantic-accept" });
  seqs.a2s = decided.revision.seq;
  const h1 = findNode((await graph(request)).nodes, H1);
  expect(h1).toMatchObject({ id: ids.h1, ...fixture.set });
  record("A2-semantic", { label: fixture.label, path: "#6 typed patch (POST /patches)", proposalId, revisionSeq: seqs.a2s, nodeId: ids.h1, set: fixture.set }, undefined);
  record(
    "A2-semantic via #9 AI producer",
    { reason: "#9 producer output (src/conversation/patchFromOutput.ts) has no semantic update op on main; provider smoke also needs P-1" },
    "#9 (https://github.com/jerryleooo/explorer/issues/9), gate P-1",
  );
});

test("A3 selective review: one operation rejected, one edited, the rest accepted; decisions recorded", async ({ page, request }) => {
  const { proposalId } = await structuralTurn(request, "activation-a3", "input-3-followup.md", "personal");
  const view = await proposal(request, proposalId);
  const adds = view.operations.filter((o: any) => o.op.kind === "add_node");
  expect(adds.length).toBeGreaterThanOrEqual(1);
  // Edit the finding's title before accepting.
  const findingNodeId = view.graph.nodes.find((n: any) => n.type === "finding")?.id;
  const finding = adds.find((o: any) => o.op.nodeId === findingNodeId);
  expect(finding, "input-3 proposes the finding").toBeTruthy();
  const editedTitle = "Truncating tool output to 2,000 characters cut failures from 31 to 12 (40 runs)";
  await send(request, "patch", `/proposals/${proposalId}/operations/${finding.id}`, { node: { title: editedTitle }, idempotencyKey: "activation-a3-edit" });
  // Reject one edge (or, if none, the attach/link op) and accept the rest.
  const rejectable = view.operations.find((o: any) => o.id !== finding.id && (o.op.kind === "add_edge" || o.op.kind === "attach_source"));
  expect(rejectable, "a second operation to reject").toBeTruthy();
  await page.goto(`/proposals/${proposalId}`);
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: `${out}/A3-review.png` });
  const decided = await send(request, "post", `/proposals/${proposalId}/decisions`, {
    accept: view.operations.filter((o: any) => o.id !== rejectable.id).map((o: any) => o.id),
    reject: [rejectable.id],
    includeDependencies: false,
    idempotencyKey: "act-a3-decide",
  });
  seqs.a3 = decided.revision.seq;
  const after = await proposal(request, proposalId);
  const statusOf = (id: string) => after.operations.find((o: any) => o.id === id)?.status;
  expect(statusOf(rejectable.id)).toBe("rejected");
  expect(statusOf(finding.id)).toBe("accepted");
  expect(findNode((await graph(request)).nodes, editedTitle), "the edited title is what was committed").toBeTruthy();
  record("A3", { proposalId, revisionSeq: seqs.a3, edited: finding.id, rejected: { opId: rejectable.id, kind: rejectable.op.kind }, statuses: after.operations.map((o: any) => o.status) });
});

test("A4 manual editing without AI: a manual node and a manual link are manual revisions", async ({ request }) => {
  const before = await head(request);
  const { node } = await send(request, "post", "/nodes", { type: "experiment", title: "Measure retry latency with and without fresh context", domain: "Agent harness reliability" });
  await send(request, "post", "/edges", { sourceId: node.id, targetId: ids.h1, type: "supports" });
  const revs = await get(request, `/revisions?limit=5`);
  const list: any[] = revs.revisions ?? revs.items ?? revs;
  const manual = list.filter((r) => r.seq > before);
  expect(manual.length).toBeGreaterThanOrEqual(2);
  expect(manual.every((r) => r.kind === "manual" && r.actorType !== "ai")).toBeTruthy();
  seqs.a4 = await head(request);
  record("A4", { manualRevisions: manual.map((r) => ({ seq: r.seq, kind: r.kind, actorType: r.actorType })) });
});

test("A5 frontier: the open frontier gets a next action; that is a revision", async ({ request }) => {
  const before = await head(request);
  const updated = await send(request, "put", `/nodes/${ids.frontier}/frontier`, { nextAction: "Run the 40 logged runs with tool output truncated at 2,000 characters", potential: "high" });
  expect(updated.frontier?.nextAction).toContain("2,000 characters");
  seqs.a5 = await head(request);
  expect(seqs.a5).toBeGreaterThan(before);
  record("A5", { frontierNodeId: ids.frontier, nextAction: updated.frontier.nextAction, revisionSeq: seqs.a5 });
});

test("A6 return: cursor acked, later change, since-last-visit shows only that change; cursor moves only on explicit ack", async ({ page, request }) => {
  await send(request, "post", "/cursors/last_seen/ack", { revisionSeq: seqs.a5 });
  expect((await get(request, "/cursors/last_seen")).revisionSeq).toBe(seqs.a5);
  // "Three weeks later" (simulated): another manual change lands after the cursor.
  await send(request, "patch", `/nodes/${ids.h1}`, { body: "Week 4: fresh-context retries recovered 9 of 12 replayed failures." });
  const latest = await head(request);
  expect(latest).toBeGreaterThan(seqs.a5);
  const since = await get(request, "/diff?from=last_seen&to=head");
  expect(since.from.seq).toBe(seqs.a5);
  expect(since.entries.length).toBeGreaterThanOrEqual(1);
  expect(since.entries.every((e: any) => e.entityId === ids.h1), "only the change after the cursor").toBeTruthy();
  await openMap(page);
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: `${out}/A6-return.png` });
  expect((await get(request, "/cursors/last_seen")).revisionSeq, "opening the app does not move the cursor").toBe(seqs.a5);
  await send(request, "post", "/cursors/last_seen/ack", { revisionSeq: latest });
  expect((await get(request, "/cursors/last_seen")).revisionSeq).toBe(latest);
  record("A6", { cursorBefore: seqs.a5, head: latest, sinceLastVisitEntries: since.entries.length, cursorAfterAck: latest });
});

test("A7 export: archive downloads and validates; restore into a clean instance is pending #16 Phase B", async ({ request }) => {
  const res = await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1");
  expect(res.ok()).toBeTruthy();
  const zip = await res.body();
  writeFileSync(`${out}/A7-archive.egf.zip`, zip);
  const validated = await (await request.post("/api/interchange/validate", { data: zip, headers: { "content-type": "application/zip" } })).json();
  expect(validated.valid, JSON.stringify(validated.diagnostics ?? [])).toBe(true);
  const again = await (await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1")).body();
  expect(Buffer.compare(zip, again), "deterministic export is byte-stable").toBe(0);
  record("A7-export", { bytes: zip.length, valid: validated.valid, level: validated.level, counts: validated.counts });
  record("A7-restore", { reason: "restore/import of an archive is #16 Phase B, not on main" }, "#16 Phase B (https://github.com/jerryleooo/explorer/issues/16)");
});
