#!/usr/bin/env node
/**
 * Local API smoke for the agent capture network class (#42 S3): device request, human approval, one-time exchange, upload,
 * replay, status and revoke. Runs against a local `pnpm dev` server (dev entry, local D1); never against a deployed Worker.
 * Usage: node scripts/smoke-capture-api.mjs http://localhost:5173
 */
const base = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const run = `smk${Date.now().toString(36)}`;
const results = [];
const assert = (c, m) => {
  if (!c) throw new Error(m);
};
async function req(method, path, { body, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}
async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    results.push(true);
  } catch (e) {
    console.error(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`);
    results.push(false);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const human = { origin: base, "x-explorer-intent": "capture-device", "sec-fetch-site": "same-origin" };
const envelope = { format: "explorer-capture", formatVersion: "1.0", clientCaptureId: `${run}-0001`, title: `Smoke ${run}`, items: [{ id: "i1", kind: "question", title: `Does ${run} pass?`, origin: "unknown" }] };

let start;
let bearer;
let captureId;
const before = async () => JSON.stringify([(await req("GET", "/api/graph")).body.nodes.length, (await req("GET", "/api/revisions/head")).body.seq]);
const map0 = await before();

await step("limits are public and static", async () => {
  const r = await req("GET", "/capture-api/v1/limits");
  assert(r.status === 200 && r.body.limits.items === 200, JSON.stringify(r.body));
});
await step("a device request waits for a human", async () => {
  start = (await req("POST", "/capture-api/v1/device", { body: { client: { name: `smoke-${run}`, kind: "other" } } })).body;
  assert(/^edc_/.test(start.deviceCode) && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(start.userCode), "device response");
  const t = await req("POST", "/capture-api/v1/token", { body: { deviceCode: start.deviceCode } });
  assert(t.body.error.code === "authorization_pending", JSON.stringify(t.body));
});
await step("the person approves with the typed code; approval mints nothing", async () => {
  const found = await req("POST", "/api/capture/device/lookup", { body: { userCode: start.userCode } });
  assert(found.status === 200, JSON.stringify(found.body));
  const bad = await req("POST", `/api/capture/device/${found.body.request.id}/approve`, { body: { userCode: start.userCode } });
  assert(bad.status === 403, "approval without the intent header must be refused");
  const ok = await req("POST", `/api/capture/device/${found.body.request.id}/approve`, { body: { userCode: start.userCode, maxUploads: 2 }, headers: human });
  assert(ok.status === 200 && ok.body.request.status === "approved", JSON.stringify(ok.body));
});
await step("the token is delivered once", async () => {
  await sleep(5200);
  const t = await req("POST", "/capture-api/v1/token", { body: { deviceCode: start.deviceCode } });
  assert(t.status === 200 && /^egt_/.test(t.body.accessToken) && t.body.tools[0] === "capture_upload", JSON.stringify(t.body));
  bearer = { authorization: `Bearer ${t.body.accessToken}` };
  const again = await req("POST", "/capture-api/v1/token", { body: { deviceCode: start.deviceCode } });
  assert(again.status === 409 && again.body.error.code === "already_issued", JSON.stringify(again.body));
});
await step("upload returns a receipt that says received, not in the map", async () => {
  const r = await req("POST", "/capture-api/v1/captures", { body: envelope, headers: bearer });
  assert(r.status === 202 && r.body.status === "received" && r.body.inMap === false, JSON.stringify(r.body));
  captureId = r.body.captureId;
});
await step("the same body replays; a different body under the same key is refused", async () => {
  const r = await req("POST", "/capture-api/v1/captures", { body: envelope, headers: bearer });
  assert(r.status === 200 && r.body.replayed === true, JSON.stringify(r.body));
  const c = await req("POST", "/capture-api/v1/captures", { body: { ...envelope, title: "other" }, headers: bearer });
  assert(c.status === 409 && c.body.error.code === "IDEMPOTENCY_KEY_REUSED", JSON.stringify(c.body));
});
await step("status shows only this grant's receipt and never claims the map changed", async () => {
  const s = await req("GET", `/capture-api/v1/captures/${captureId}`, { headers: bearer });
  assert(s.status === 200 && s.body.inMap === false && s.body.receipts.length === 1, JSON.stringify(s.body));
});
await step("the capture grant opens no other route", async () => {
  assert((await req("GET", "/api/v1/tools", { headers: bearer })).status === 403, "tools route accepted a capture grant");
});
await step("receiving changed nothing in the accepted map", async () => {
  assert((await before()) === map0, "the map moved");
});
await step("the agent ends its grant", async () => {
  assert((await req("DELETE", "/capture-api/v1/grant", { headers: bearer })).status === 200, "revoke");
  const r = await req("POST", "/capture-api/v1/captures", { body: { ...envelope, clientCaptureId: `${run}-0002`, title: "again" }, headers: bearer });
  assert(r.status === 401 && r.body.error.code === "GRANT_REVOKED", JSON.stringify(r.body));
});

const failed = results.filter((r) => !r).length;
if (failed) {
  console.error(`\n${failed} step(s) failed`);
  process.exit(1);
}
console.log("\nAll capture API smoke steps passed");
