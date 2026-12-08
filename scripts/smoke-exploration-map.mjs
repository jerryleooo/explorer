#!/usr/bin/env node
/**
 * Local API & Layout Invariant Smoke Test for Natural Exploration Map (#8).
 * Usage: node scripts/smoke-exploration-map.mjs http://localhost:5173
 */

const baseUrl = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const apiBase = `${baseUrl}/api`;
const runId = `map-smoke-${Date.now()}`;

async function req(method, path, body) {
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

const createdIds = [];
let pinnedId = null;

await step("Seed >105 nodes via HTTP /api/patches for chunked layout test", async () => {
  const ops = [];
  for (let i = 0; i < 105; i++) {
    const id = `${runId}-n-${i}`;
    createdIds.push(id);
    ops.push({
      opId: `${runId}-op-${i}`,
      kind: "add_node",
      node: {
        id,
        type: i % 2 === 0 ? "hypothesis" : "evidence",
        title: `[${runId}] 批量布局节点 #${i}`,
        domain: i % 3 === 0 ? "AI Infrastructure" : i % 3 === 1 ? "Product Strategy" : "",
      },
    });
  }
  const p = await req("POST", "/patches", { domain: "AI Infrastructure", operations: ops });
  assert(p.status === 201, `POST /patches failed: ${p.status} ${JSON.stringify(p.body)}`);
  const dec = await req("POST", `/proposals/${p.body.proposal.id}/decisions`, {
    accept: "all",
    idempotencyKey: `${runId}-commit`,
  });
  assert(dec.status === 200, `commit failed: ${dec.status}`);
});

await step("AC3: Pin first node and verify PATCH /api/layout respects pin and chunks >100 updates", async () => {
  pinnedId = createdIds[0];
  const pinRes = await req("PATCH", `/nodes/${pinnedId}`, { x: 1112, y: 2224, pinned: true });
  assert(pinRes.status === 200 && pinRes.body.pinned === true, `pin failed: ${pinRes.status}`);

  const headBefore = (await req("GET", "/revisions/head")).body.seq;

  const updates = createdIds.map((id, idx) => ({
    id,
    x: idx * 32,
    y: (idx % 12) * 100,
  }));
  const layoutRes = await req("PATCH", "/layout", { updates, respectPins: true });
  assert(layoutRes.status === 200, `PATCH /layout failed: ${layoutRes.status} ${JSON.stringify(layoutRes.body)}`);
  assert(layoutRes.body.updated === 104, `expected 104 updated (1 pinned skipped), got ${layoutRes.body.updated}`);

  const g = await req("GET", "/graph");
  const pinnedNode = g.body.nodes.find((n) => n.id === pinnedId);
  assert(pinnedNode.x === 1112 && pinnedNode.y === 2224 && pinnedNode.pinned === true, `pinned node moved: ${JSON.stringify(pinnedNode)}`);

  const headAfter = (await req("GET", "/revisions/head")).body.seq;
  assert(headAfter === headBefore, `AC6 violated: layout write incremented head seq (${headBefore} -> ${headAfter})`);
});

await step("AC6: Invalid layout payload returns 400", async () => {
  const bad = await req("PATCH", "/layout", { updates: [{ id: pinnedId, x: "NaN", y: 0 }] });
  assert(bad.status === 400, `expected 400, got ${bad.status}`);
});

const failed = steps.filter((s) => !s.ok);
console.log(`\nSummary: ${steps.length - failed.length}/${steps.length} passed`);
if (failed.length > 0) process.exit(1);
