#!/usr/bin/env node
/**
 * Local API smoke test for agent capture (#42 S1): manual upload, receipt, replay, duplicate receipts, secret rejection,
 * and "receiving never changes the accepted map". Runs against a local `pnpm dev` server (dev entry, local D1), never a deployed
 * Worker, and makes no model call. Usage: node scripts/smoke-capture.mjs http://localhost:5173
 */
const baseUrl = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const api = `${baseUrl}/api`;
const run = `smk${Date.now().toString(36)}`;

async function req(method, path, body, headers = {}) {
  const res = await fetch(`${api}${path}`, { method, headers: body === undefined ? headers : { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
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

const envelope = (over = {}) => ({
  format: "explorer-capture",
  formatVersion: "1.0",
  clientCaptureId: `${run}-${Math.random().toString(36).slice(2, 10)}-0001`,
  title: `Smoke capture ${run}`,
  client: { name: "smoke-script", kind: "other" },
  excerpts: [{ id: "x1", speaker: "user", text: `I think ${run} is the bottleneck.` }],
  items: [
    { id: "i1", kind: "hypothesis", title: `${run} is the bottleneck`, origin: "personal", anchors: [{ excerptId: "x1", quote: `${run} is the bottleneck` }] },
    { id: "i2", kind: "question", title: `Why is ${run} the bottleneck?`, origin: "ai", relations: [{ type: "led_to", to: "i1" }] },
  ],
  ...over,
});
const accepted = async () => {
  const [graph, head, cursor] = await Promise.all([req("GET", "/graph"), req("GET", "/revisions/head"), req("GET", "/cursors/last_seen")]);
  return JSON.stringify({ nodes: graph.body.nodes.length, edges: graph.body.edges.length, head: head.body.seq, cursor: cursor.body.revisionSeq });
};

const first = envelope();
let captureId;
const before = await accepted();

await step("upload returns a receipt that says received, not saved", async () => {
  const res = await req("POST", "/capture/manual", first);
  assert(res.status === 202, `status ${res.status} ${JSON.stringify(res.body)}`);
  assert(res.body.receipt.status === "received" && res.body.receipt.inMap === false, "receipt must say received and not in the map");
  captureId = res.body.capture.id;
  // The response does not wait for processing; follow the capture until it settles.
  let capture = res.body.capture;
  for (let i = 0; i < 40 && (capture.status === "received" || capture.status === "processing"); i++) {
    await new Promise((r) => setTimeout(r, 250));
    capture = (await req("GET", `/capture/captures/${captureId}`)).body.capture;
  }
  assert(capture.status === "ready" && capture.proposal?.status === "open", `capture ${capture.status}`);
});
await step("receiving a capture leaves the accepted map and the cursor untouched", async () => assert((await accepted()) === before, "accepted state changed"));
await step("the same body replays: same receipt, no second capture", async () => {
  const res = await req("POST", "/capture/manual", first);
  assert(res.status === 200 && res.body.receipt.replayed === true, `status ${res.status}`);
  assert(res.body.capture.id === captureId, "capture id changed");
});
await step("the same content under a new key is a duplicate receipt on the same capture", async () => {
  const res = await req("POST", "/capture/manual", envelope({ ...first, clientCaptureId: `${run}-second-0002`, client: { name: "second-client", kind: "other" } }));
  assert(res.body.receipt.duplicate === true && res.body.capture.id === captureId, "expected a duplicate on the same capture");
  assert(res.body.capture.receipts.length === 2, "expected two receipts with their own provenance");
});
await step("the same key with different content is rejected", async () => {
  const res = await req("POST", "/capture/manual", { ...first, title: `${first.title} (edited)` });
  assert(res.status === 409 && res.body.code === "IDEMPOTENCY_KEY_REUSED", `status ${res.status}`);
});
await step("a possible secret is rejected by location only and nothing is stored", async () => {
  const count = (await req("GET", "/capture/captures")).body.captures.length;
  const secret = ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
  const res = await req("POST", "/capture/manual", envelope({ title: `Secret ${run}`, items: [{ id: "i1", kind: "finding", title: "A finding", body: `use ${secret}`, origin: "ai" }] }));
  assert(res.status === 422 && res.body.code === "POSSIBLE_SECRET", `status ${res.status}`);
  assert(!JSON.stringify(res.body).includes("ghp_"), "the secret was echoed");
  assert((await req("GET", "/capture/captures")).body.captures.length === count, "a rejected capture was stored");
});
await step("a field that could name a workspace is refused", async () => {
  const res = await req("POST", "/capture/manual", { ...envelope({ title: `Forged ${run}` }), workspaceId: "other" });
  assert(res.status === 422 && res.body.code === "SCHEMA_INVALID", `status ${res.status}`);
});
await step("reviewing the draft through the ordinary proposal endpoint is the only way in", async () => {
  const cap = (await req("GET", `/capture/captures/${captureId}`)).body.capture;
  const accept = await req("POST", `/proposals/${cap.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${run}-accept`, includeDependencies: true });
  assert(accept.status === 200, `accept ${accept.status}`);
  assert((await accepted()) !== before, "accepting did not change the map");
});

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `\n${failed} step(s) failed` : "\nAll capture smoke steps passed");
process.exit(failed ? 1 : 0);
