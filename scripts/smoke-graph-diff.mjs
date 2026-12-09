#!/usr/bin/env node
/**
 * Local API smoke test for Versioned Graph Diff (#6).
 * Runs AC1 -> AC9 over HTTP against a running local dev server (Miniflare / D1).
 * The 1,200-node AC9 identity check lives in tests/graphDiffScale.test.ts; this script checks paging and filters on the live API.
 * Usage: node scripts/smoke-graph-diff.mjs http://localhost:5173
 */

const baseUrl = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const apiBase = `${baseUrl}/api`;
const runId = `smoke-${Date.now()}`;

let keys = 0;
async function req(method, path, body) {
  // Patch and refresh submissions require an idempotency key; each call here is a new submission.
  const keyed = method === "POST" && (path === "/patches" || path.endsWith("/refresh"));
  if (keyed) body = { idempotencyKey: `${runId}-auto-${++keys}`, ...body };
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const steps = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    steps.push({ name, ok: true });
  } catch (err) {
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    steps.push({ name, ok: false });
  }
}

let qId, hId, e1Id, rId, edgeQHId, seedHeadSeq, propBId;

// Seed Graph A via API
await step("Seed Graph A", async () => {
  const q = await req("POST", "/nodes", {
    type: "question",
    title: `[${runId}] Will HBM supply stay tight?`,
    domain: "Semiconductors",
    claimAttribution: { origin: "personal" },
    x: 100,
    y: 100,
  });
  assert(q.status === 201, `create Q failed: ${q.status}`);
  qId = q.body.node.id;

  const h = await req("POST", "/nodes", {
    type: "hypothesis",
    title: `[${runId}] CoWoS limits HBM ramp`,
    body: "Initial thesis",
    domain: "Semiconductors",
    claimAttribution: { origin: "personal" },
    parent: { nodeId: qId, edgeType: "led_to" },
    x: 300,
    y: 100,
  });
  assert(h.status === 201, `create H failed: ${h.status}`);
  hId = h.body.node.id;
  edgeQHId = h.body.edge.id;

  const e1Patch = await req("POST", "/patches", {
    source: { kind: "markdown", origin: "external", name: `${runId}-s1.md`, content: `> Analyst: Evidence: ${runId} CoWoS full` },
    domain: "Semiconductors",
    operations: [
      {
        opId: `${runId}-add-e1`,
        kind: "add_node",
        node: {
          id: `${runId}-e1`,
          type: "evidence",
          title: `${runId} CoWoS full`,
          generationType: "ai_extracted",
          claimAttribution: { origin: "external", speaker: "Analyst" },
          anchor: { lineStart: 1, lineEnd: 1, quote: `> Analyst: Evidence: ${runId} CoWoS full` },
        },
      },
    ],
  });
  assert(e1Patch.status === 201, `seed E1 patch failed: ${e1Patch.status}`);
  const dec = await req("POST", `/proposals/${e1Patch.body.proposal.id}/decisions`, {
    accept: "all",
    idempotencyKey: `${runId}-seed-e1`,
  });
  assert(dec.status === 200, `seed E1 commit failed: ${dec.status}`);
  e1Id = `${runId}-e1`;

  const e1h = await req("POST", "/edges", { sourceId: e1Id, targetId: hId, type: "supports" });
  assert(e1h.status === 201, `seed E1->H edge failed: ${e1h.status}`);

  const r = await req("POST", "/nodes", {
    type: "question",
    title: `[${runId}] Parked frontier node`,
    domain: "Semiconductors",
    x: 300,
    y: 280,
  });
  assert(r.status === 201, `create R failed: ${r.status}`);
  rId = r.body.node.id;
  await req("PATCH", `/nodes/${rId}`, { status: "parked", stopNote: "Waiting" });
  await req("PUT", `/nodes/${rId}/frontier`, { potential: "medium", uncertainty: "high", nextAction: "Wait for Q2" });

  const head = await req("GET", "/revisions/head");
  assert(head.status === 200, `getHead failed: ${head.status}`);
  seedHeadSeq = head.body.seq;
});

// AC1
await step("AC1: preview Input B without mutating accepted Graph A", async () => {
  const graphBefore = await req("GET", "/graph");
  const patchRes = await req("POST", "/patches", {
    source: {
      kind: "markdown",
      origin: "external",
      name: `${runId}-b.md`,
      content: `> SupplyChain: Evidence: ${runId} TSMC +20%\n> SupplyChain: ${runId} CoWoS booked`,
    },
    domain: "Semiconductors",
    operations: [
      {
        opId: `${runId}-op-e2`,
        kind: "add_node",
        node: {
          id: `${runId}-e2`,
          type: "evidence",
          title: `${runId} TSMC +20%`,
          generationType: "ai_extracted",
          claimAttribution: { origin: "external", speaker: "SupplyChain" },
          anchor: { lineStart: 1, lineEnd: 1, quote: `> SupplyChain: Evidence: ${runId} TSMC +20%` },
        },
      },
      {
        opId: `${runId}-op-e2h`,
        kind: "add_edge",
        edge: { id: `${runId}-edge-e2h`, sourceId: `${runId}-e2`, targetId: hId, type: "supports", generationType: "ai_extracted" },
        dependsOn: [`${runId}-op-e2`],
      },
      {
        opId: `${runId}-op-qe1`,
        kind: "add_edge",
        edge: { id: `${runId}-edge-qe1`, sourceId: qId, targetId: e1Id, type: "led_to", generationType: "ai_extracted" },
      },
      {
        opId: `${runId}-op-h`,
        kind: "update_node",
        nodeId: hId,
        set: { body: "Updated thesis", confidence: 0.85 },
      },
      {
        opId: `${runId}-op-r-st`,
        kind: "set_status",
        nodeId: rId,
        status: "open",
        stopNote: null,
      },
      {
        opId: `${runId}-op-r-fr`,
        kind: "set_frontier",
        nodeId: rId,
        set: { potential: "high", uncertainty: "medium", nextAction: "Check Q2", blockedBy: null, reopenCondition: null },
      },
      {
        opId: `${runId}-op-att`,
        kind: "attach_source",
        nodeId: e1Id,
        anchor: { lineStart: 2, lineEnd: 2, quote: `> SupplyChain: ${runId} CoWoS booked` },
        claimAttribution: { origin: "external", speaker: "SupplyChain" },
      },
    ],
  });
  assert(patchRes.status === 201, `POST /patches failed: ${patchRes.status} ${JSON.stringify(patchRes.body)}`);
  propBId = patchRes.body.proposal.id;

  const diff = await req("GET", `/proposals/${propBId}/diff`);
  assert(diff.status === 200, `GET /proposals/:id/diff failed: ${diff.status}`);
  const s = diff.body.preview.summary;
  assert(
    s.nodesAdded === 1 && s.edgesAdded === 2 && s.linksBetweenExisting === 1 && s.nodesChanged === 1 && s.frontierReopened === 1 && s.sourcesAttached === 1,
    `unexpected preview summary: ${JSON.stringify(s)}`,
  );

  const graphAfter = await req("GET", "/graph");
  assert(JSON.stringify(graphAfter.body) === JSON.stringify(graphBefore.body), "accepted graph mutated before approval");
});

// AC2
await step("AC2: dependency check + selective accept + reject + historical diff", async () => {
  const bad = await req("POST", `/proposals/${propBId}/decisions`, {
    accept: [`${runId}-op-e2h`],
    idempotencyKey: `${runId}-bad-dep`,
  });
  assert(bad.status === 422 && bad.body.code === "DEPENDENCY_REQUIRED", `expected 422 DEPENDENCY_REQUIRED, got ${bad.status}`);

  const ok = await req("POST", `/proposals/${propBId}/decisions`, {
    accept: [`${runId}-op-e2h`, `${runId}-op-h`],
    reject: [`${runId}-op-qe1`],
    includeDependencies: true,
    idempotencyKey: `${runId}-ac2`,
  });
  assert(ok.status === 200 && ok.body.revision.seq === seedHeadSeq + 1, `selective accept failed: ${ok.status}`);

  const d = await req("GET", `/diff?from=${seedHeadSeq}&to=${ok.body.revision.seq}`);
  assert(d.status === 200 && d.body.summary.nodesAdded === 1 && d.body.summary.nodesChanged === 1, `unexpected diff: ${JSON.stringify(d.body)}`);
});

// AC3
await step("AC3: no-op reimport and external claim guard", async () => {
  const doc = `> Analyst (External): Evidence: ${runId} unique claim for no-op test`;
  const imp1 = await req("POST", "/imports", { kind: "markdown", origin: "external", name: `${runId}-imp.md`, content: doc, extractor: "structural" });
  assert(imp1.status === 201 && imp1.body.status === "open", `first import failed: ${imp1.status}`);
  await req("POST", `/proposals/${imp1.body.id}/accept`);

  const imp2 = await req("POST", "/imports", { kind: "markdown", origin: "external", name: `${runId}-imp2.md`, content: doc, extractor: "structural" });
  assert(imp2.status === 201 && imp2.body.status === "no_change", `expected no_change, got ${imp2.status} ${imp2.body?.status}`);

  const blocked = await req("POST", "/patches", {
    producingClaimOrigin: "external",
    operations: [{ kind: "update_node", nodeId: hId, set: { body: "Illegal overwrite" } }],
  });
  assert(blocked.status === 422, `expected 422 for conflicting claim origin, got ${blocked.status}`);
});

// AC4
await step("AC4: visual-only move creates no revision; retype edge & remove node keep historical before", async () => {
  const head1 = (await req("GET", "/revisions/head")).body.seq;
  await req("PATCH", `/nodes/${hId}`, { x: 900, y: 700, pinned: true });
  const head2 = (await req("GET", "/revisions/head")).body.seq;
  assert(head1 === head2, `layout-only move created a revision (${head1} -> ${head2})`);

  await req("PATCH", `/edges/${edgeQHId}`, { type: "derived_from" });
  await req("DELETE", `/nodes/${rId}`);
  const head3 = (await req("GET", "/revisions/head")).body.seq;
  const diff = await req("GET", `/diff?from=${head1}&to=${head3}`);
  assert(diff.body.summary.edgesChanged === 1 && diff.body.summary.nodesRemoved === 1, `unexpected AC4 summary: ${JSON.stringify(diff.body.summary)}`);
});

// AC5
await step("AC5: stale conflict + refresh + idempotent replay", async () => {
  const p1 = await req("POST", "/patches", {
    operations: [{ opId: `${runId}-c1`, kind: "update_node", nodeId: hId, set: { body: "Conflict A" } }],
  });
  const p2 = await req("POST", "/patches", {
    operations: [{ opId: `${runId}-c2`, kind: "update_node", nodeId: hId, set: { body: "Conflict B" } }],
  });
  const r1 = await req("POST", `/proposals/${p1.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${runId}-c1-key` });
  assert(r1.status === 200, `P1 commit failed: ${r1.status}`);

  const replay = await req("POST", `/proposals/${p1.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${runId}-c1-key` });
  assert(replay.status === 200 && replay.body.replayed === true, `expected replayed: true`);

  const conflict = await req("POST", `/proposals/${p2.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${runId}-c2-key` });
  assert(conflict.status === 409 && conflict.body.code === "STALE_CONFLICT", `expected 409 STALE_CONFLICT, got ${conflict.status}`);

  const refreshed = await req("POST", `/proposals/${p2.body.proposal.id}/refresh`);
  assert(refreshed.status === 200 && refreshed.body.conflicts.length === 1, `refresh failed`);
});

// AC6
await step("AC6: last_seen cursor read never advances; forward-only ack enforced", async () => {
  const cBefore = await req("GET", "/cursors/last_seen");
  assert(cBefore.status === 200, `get cursor failed: ${cBefore.status}`);
  const head = cBefore.body.head;
  await req("GET", "/diff?from=last_seen&to=head");
  const cAfterRead = await req("GET", "/cursors/last_seen");
  assert(cAfterRead.body.revisionSeq === cBefore.body.revisionSeq, "reading diff advanced last_seen cursor");

  const ackOk = await req("POST", "/cursors/last_seen/ack", { revisionSeq: head });
  assert(ackOk.status === 200 && ackOk.body.revisionSeq === head, `ack failed: ${ackOk.status}`);

  if (head > 0) {
    const ackBack = await req("POST", "/cursors/last_seen/ack", { revisionSeq: head - 1 });
    assert(ackBack.status === 422, `expected 422 on backward ack, got ${ackBack.status}`);
  }
});

await step("AC8: time boundary and non-adjacent coalescing", async () => {
  const head = (await req("GET", "/revisions/head")).body;
  const at = await req("GET", `/revisions/at?time=${encodeURIComponent(head.revision.createdAt)}`);
  assert(at.status === 200 && at.body.available === true, `time resolution failed: ${JSON.stringify(at.body)}`);
  const early = await req("GET", "/revisions/at?time=2000-01-01T00:00:00.000Z");
  assert(early.status === 200, `early time failed: ${early.status}`);
  const added = await req("POST", "/patches", {
    idempotencyKey: `${runId}-ac8-add`,
    operations: [{ opId: `${runId}-x`, kind: "add_node", node: { id: `${runId}-x`, type: "evidence", title: "Transient", domain: "Semiconductors" } }],
  });
  assert(added.status === 201, `AC8 add failed: ${added.status}`);
  await req("POST", `/proposals/${added.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${runId}-ac8-add-ok` });
  const removed = await req("POST", "/patches", {
    operations: [{ opId: `${runId}-rx`, kind: "remove_node", nodeId: `${runId}-x` }],
  });
  await req("POST", `/proposals/${removed.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${runId}-ac8-rm-ok` });
  const from = head.seq;
  const to = (await req("GET", "/revisions/head")).body.seq;
  const diff = await req("GET", `/diff?from=${from}&to=${to}`);
  assert(!diff.body.entries.some((e) => e.entityId === `${runId}-x`), `add-then-remove was not coalesced`);
});

await step("AC9: paging preserves change identity and filters keep the total", async () => {
  const head = (await req("GET", "/revisions/head")).body.seq;
  const full = await req("GET", `/diff?from=0&to=${head}`);
  assert(full.status === 200, `full diff failed: ${full.status}`);
  const page = await req("GET", `/diff?from=0&to=${head}&limit=2`);
  assert(page.status === 200 && page.body.page.limit === 2, `page failed: ${JSON.stringify(page.body.page)}`);
  if (page.body.page.nextCursor) {
    const next = await req("GET", `/diff?from=0&to=${head}&limit=2&cursor=${encodeURIComponent(page.body.page.nextCursor)}`);
    assert(next.body.entries[0]?.changeId !== page.body.entries[0]?.changeId, "cursor repeated the first page");
  }
  const filtered = await req("GET", `/diff?from=0&to=${head}&domain=Semiconductors`);
  assert(filtered.body.totalSummary.nodesAdded === full.body.totalSummary.nodesAdded, "filter changed the authoritative total");
});

await step("Direct editing: hand edits create manual revisions; no-ops and layout create none", async () => {
  const head = async () => (await req("GET", "/revisions/head")).body.seq;
  const start = await head();
  const a = await req("POST", "/nodes", { type: "question", title: `${runId} direct A` });
  const b = await req("POST", "/nodes", { type: "question", title: `${runId} direct B` });
  const aId = a.body.node.id;
  const bId = b.body.node.id;
  const edge = await req("POST", "/edges", { sourceId: aId, targetId: bId, type: "led_to" });
  await req("PUT", `/nodes/${aId}/frontier`, { nextAction: "look" });
  await req("PATCH", `/nodes/${aId}`, { title: `${runId} direct A2`, status: "parked" });
  await req("POST", `/nodes/${bId}/merge`, { intoId: aId });
  assert((await head()) === start + 6, `expected 6 manual revisions, got ${(await head()) - start}`);
  await req("PATCH", `/nodes/${aId}`, { title: `${runId} direct A2` });
  await req("PATCH", `/nodes/${aId}`, { x: 1, y: 2 });
  assert((await head()) === start + 6, "a no-op or layout edit created a revision");
  const diff = await req("GET", `/diff?from=${start}&to=head`);
  assert(!diff.body.entries.some((e) => e.entityId === bId || e.entityId === edge.body.id), "add-then-merge was not coalesced");
  await req("DELETE", `/nodes/${aId}`);
});

await step("Hand edits inside a draft stay acceptable", async () => {
  const draft = await req("POST", "/patches", {
    operations: [{ opId: `${runId}-hand`, kind: "add_node", node: { id: `${runId}-draft`, type: "question", title: `${runId} draft` } }],
  });
  const child = await req("POST", "/nodes", { type: "question", title: `${runId} by hand`, parent: { nodeId: `${runId}-draft`, edgeType: "led_to" } });
  const accepted = await req("POST", `/proposals/${draft.body.proposal.id}/accept`);
  assert(accepted.status === 200 && accepted.body.status === "accepted", `accept failed: ${accepted.status}`);
  const graph = await req("GET", "/graph");
  assert(graph.body.nodes.some((n) => n.id === child.body.node.id), "hand-added draft node was dropped");
});

const failed = steps.filter((s) => !s.ok);
console.log(`\nSummary: ${steps.length - failed.length}/${steps.length} passed`);
if (failed.length > 0) process.exit(1);
