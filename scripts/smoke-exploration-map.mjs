#!/usr/bin/env node
/**
 * Local API smoke test for the Natural Exploration Map layout store (#8, slice 8B).
 * Seeds cards over HTTP, settles a >100-card batch through the chunked PATCH /api/layout, and checks the pin lock,
 * the STALE_LAYOUT / NODE_PINNED conflicts, the move -> delete ghost coordinate, and that layout writes never move
 * the #6 head. Exits non-zero on any failure. It deletes the cards it created.
 * Usage: node scripts/smoke-exploration-map.mjs http://localhost:5173
 */

const baseUrl = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const apiBase = `${baseUrl}/api`;
const runId = `map-smoke-${Date.now()}`;
const VIEW = "hybrid-map";
const SIZE = { width: 240, height: 92 };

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

const results = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    results.push(true);
  } catch (err) {
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    results.push(false);
  }
}

/** Walks every page of the placement read, the way the client collects its obstacle snapshot. */
async function snapshot() {
  const items = [];
  let first = null;
  let url = `/layout?viewId=${VIEW}&limit=100`;
  for (;;) {
    const page = await req("GET", url);
    assert(page.status === 200, `GET /layout -> ${page.status} ${JSON.stringify(page.body)}`);
    first ??= page.body;
    items.push(...page.body.items);
    if (!page.body.nextCursor) break;
    url = `/layout?viewId=${VIEW}&limit=100&cursor=${page.body.nextCursor}`;
  }
  return { token: first.snapshotToken, version: first.layoutVersion, items };
}

const target = (id, x, y, expectX = null, expectY = null) => ({ id, x, y, ...SIZE, expectX, expectY });
const headSeq = async () => (await req("GET", "/revisions/head")).body.seq;
const created = [];
const COUNT = 130;
let ids = [];
let pinned, mover, lone, head0;

await step(`seed ${COUNT} unplaced cards and two placed ones over HTTP`, async () => {
  for (let i = 0; i < COUNT; i++) {
    const res = await req("POST", "/nodes", { type: "question", title: `[${runId}] card ${i}`, domain: "Smoke" });
    assert(res.status === 201, `create ${i} -> ${res.status}`);
    assert(res.body.node.x === null && res.body.node.y === null, "a new card must be unplaced");
    created.push(res.body.node.id);
  }
  ids = [...created];
  for (const [name, x] of [["pinned", 10000], ["mover", 10400]]) {
    const res = await req("POST", "/nodes", { type: "question", title: `[${runId}] ${name}`, domain: "Smoke", x, y: 0 });
    assert(res.status === 201, `create ${name} -> ${res.status}`);
    created.push(res.body.node.id);
    if (name === "pinned") pinned = res.body.node.id;
    else mover = res.body.node.id;
  }
  const loneRes = await req("POST", "/nodes", { type: "question", title: `[${runId}] lone`, domain: "Smoke" });
  assert(loneRes.status === 201, `create lone -> ${loneRes.status}`);
  lone = loneRes.body.node.id;
  created.push(lone);
  // Every manual create above is a #6 revision; from here on only layout writes happen, plus one deliberate delete.
  head0 = await headSeq();
});

await step(`chunked incremental settle of ${COUNT} cards in one PATCH /api/layout`, async () => {
  const snap = await snapshot();
  assert(ids.every((id) => snap.items.find((i) => i.id === id)?.x === null), "cards should be unplaced in the snapshot");
  const res = await req("PATCH", "/layout", {
    viewId: VIEW,
    snapshotToken: snap.token,
    mode: "incremental",
    targets: ids.map((id, i) => target(id, (i % 13) * 300, 400 + Math.floor(i / 13) * 140)),
  });
  assert(res.status === 200, `PATCH /layout -> ${res.status} ${JSON.stringify(res.body)}`);
  assert(res.body.updatedIds.length === COUNT, `updated ${res.body.updatedIds.length}`);
  assert(res.body.layoutVersion === snap.version + 1, "layout version should advance by one");
  const after = await snapshot();
  assert(ids.every((id) => after.items.find((i) => i.id === id)?.width === 240), "envelopes should be saved");
});

await step("stale snapshot token -> 409 STALE_LAYOUT and nothing is written", async () => {
  const snap = await snapshot();
  const drag = await req("PATCH", `/nodes/${mover}/layout`, { x: 10410, y: 8, expect: { x: 10400, y: 0, pinned: false } });
  assert(drag.status === 200, `drag -> ${drag.status}`);
  const res = await req("PATCH", "/layout", {
    viewId: VIEW,
    snapshotToken: snap.token,
    mode: "tidy_full",
    targets: [target(ids[0], 4, 404, 0, 400)],
  });
  assert(res.status === 409 && res.body.code === "STALE_LAYOUT", `expected 409 STALE_LAYOUT, got ${res.status} ${JSON.stringify(res.body)}`);
  const fresh = await snapshot();
  const card = fresh.items.find((i) => i.id === ids[0]);
  assert(card.x === 0 && card.y === 400, "the stale Tidy must not have moved the card");
});

await step("pin lock: manual drag -> 409 NODE_PINNED, Tidy of a pinned card -> 409 STALE_LAYOUT, legacy route too", async () => {
  const pin = await req("PATCH", `/nodes/${pinned}/layout`, { pinned: true, expect: { x: 10000, y: 0, pinned: false } });
  assert(pin.status === 200, `pin -> ${pin.status}`);
  const drag = await req("PATCH", `/nodes/${pinned}/layout`, { x: 1, y: 1, expect: { x: 10000, y: 0, pinned: true } });
  assert(drag.status === 409 && drag.body.code === "NODE_PINNED", `drag pinned -> ${drag.status} ${JSON.stringify(drag.body)}`);
  const legacy = await req("PATCH", `/nodes/${pinned}`, { x: 1, y: 1 });
  assert(legacy.status === 409 && legacy.body.code === "NODE_PINNED", `legacy drag pinned -> ${legacy.status}`);
  const snap = await snapshot();
  const tidy = await req("PATCH", "/layout", { viewId: VIEW, snapshotToken: snap.token, mode: "tidy_full", targets: [target(pinned, 0, 0, 10000, 0)] });
  assert(tidy.status === 409 && tidy.body.code === "STALE_LAYOUT", `tidy pinned -> ${tidy.status} ${JSON.stringify(tidy.body)}`);
  const body = { viewId: VIEW, snapshotToken: snap.token, mode: "tidy_full", pinned: false, targets: [target(ids[0], 4, 404, 0, 400)] };
  assert((await req("PATCH", "/layout", body)).status === 400, "a pinned field must be a 400");
  const card = (await snapshot()).items.find((i) => i.id === pinned);
  assert(card.x === 10000 && card.y === 0 && card.pinned === true, "the pinned card must not move");
});

await step("unpositioned card cannot be pinned (422 CANNOT_PIN_UNPOSITIONED)", async () => {
  const res = await req("PATCH", `/nodes/${lone}/layout`, { pinned: true, expect: { x: null, y: null, pinned: false } });
  assert(res.status === 422 && res.body.code === "CANNOT_PIN_UNPOSITIONED", `got ${res.status} ${JSON.stringify(res.body)}`);
});

await step("move then delete: the revision locator and the retained placement keep the dragged coordinate", async () => {
  const before = await headSeq();
  const drag = await req("PATCH", `/nodes/${mover}/layout`, { x: 777, y: 888, expect: { x: 10410, y: 8, pinned: false } });
  assert(drag.status === 200, `drag -> ${drag.status}`);
  assert((await headSeq()) === before, "a drag must not move the graph head");
  const del = await req("DELETE", `/nodes/${mover}`);
  assert(del.status === 204, `delete -> ${del.status}`);
  const head = await headSeq();
  const detail = await req("GET", `/revisions/${head}`);
  const row = detail.body.changes.find((c) => c.entityType === "node" && c.entityId === mover);
  assert(row && row.before.x === 777 && row.before.y === 888, `locator should hold the dragged position: ${JSON.stringify(row?.before)}`);
  const late = await req("PATCH", `/nodes/${mover}/layout`, { x: 1, y: 1, expect: { x: 777, y: 888, pinned: false } });
  assert(late.status === 409 && late.body.code === "STALE_LAYOUT", `drag after delete -> ${late.status} ${JSON.stringify(late.body)}`);
  created.splice(created.indexOf(mover), 1);
});

await step("layout and pin writes never advance GET /api/revisions/head", async () => {
  // Everything above, except the deliberate delete, wrote layout only: head moved exactly once (the delete).
  const head = await headSeq();
  assert(head === head0 + 1, `head ${head} should be ${head0 + 1}: layout writes must not create revisions`);
});

await step("shared projection (#8C): bounded pages cover every entity, and reading writes nothing", async () => {
  const head = await headSeq();
  const cap = await req("GET", "/capabilities");
  const ws = cap.body.workspaceId;
  assert(typeof ws === "string" && ws, "capabilities must name the workspace");
  const graph = await req("GET", "/graph");
  const overview = await req("GET", `/workspaces/${ws}/projection?scope=overview`);
  assert(overview.status === 200, `overview -> ${overview.status}`);
  const seen = new Set();
  for (const group of overview.body.groups) {
    let cursor = "";
    do {
      const page = await req("GET", `/workspaces/${ws}/projection?scope=overview&group=${encodeURIComponent(group.key)}${cursor}`);
      assert(page.status === 200, `group page -> ${page.status}`);
      assert(page.body.entities.length <= 120 && page.body.edges.length <= 240, "response caps");
      for (const e of page.body.entities) seen.add(e.id);
      cursor = page.body.page.nextCursor ? `&cursor=${encodeURIComponent(page.body.page.nextCursor)}` : "";
    } while (cursor);
  }
  assert(seen.size === graph.body.nodes.length, `pages cover ${seen.size} of ${graph.body.nodes.length} entities`);
  const foreign = await req("GET", "/workspaces/someone-else/projection?scope=overview");
  assert(foreign.status === 404, `foreign workspace -> ${foreign.status}`);
  assert((await headSeq()) === head, "reads must not move the head");
});

// Leave the dev database as it was found.
for (const id of created) await req("DELETE", `/nodes/${id}`).catch(() => undefined);

const failed = results.filter((ok) => !ok).length;
console.log(failed === 0 ? `\nAll ${results.length} smoke steps passed.` : `\n${failed} of ${results.length} smoke steps FAILED.`);
process.exit(failed === 0 ? 0 : 1);
