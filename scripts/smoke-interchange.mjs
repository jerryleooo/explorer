#!/usr/bin/env node
/**
 * Local API smoke test for the open graph format (#16, Phase A1: Snapshot export and validation).
 * Runs over HTTP against a running local dev server (Miniflare / local D1); no remote calls.
 * Usage: node scripts/smoke-interchange.mjs http://localhost:5173
 */
const base = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const api = `${base}/api`;
const run = `smoke-${Date.now()}`;
let failures = 0;

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -> ${detail}`}`);
  if (!ok) failures++;
};

async function req(method, path, body, raw = false) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: body === undefined || typeof body === "string" ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  if (raw) return { status: res.status, text, headers: res.headers };
  try {
    return { status: res.status, body: JSON.parse(text), headers: res.headers };
  } catch {
    return { status: res.status, body: { raw: text }, headers: res.headers };
  }
}

const caps = await req("GET", "/interchange/capabilities");
check("capabilities lists explorer-graph 1.0 and the limits", caps.body.formats?.[0]?.versions?.includes("1.0") && caps.body.limits?.documentBytes > 0);

// A small graph made by hand: no AI, no credentials.
const q = (await req("POST", "/nodes", { type: "question", title: `${run} 为什么? "quoted" 🧠`, body: "line1\nline2", domain: "smoke" })).body.node;
const h = (await req("POST", "/nodes", { type: "hypothesis", title: `${run} hypothesis`, domain: "smoke", parent: { nodeId: q.id, edgeType: "led_to" } })).body.node;
await req("PATCH", `/nodes/${h.id}`, { confidence: 0.4 });

const before = {
  graph: JSON.stringify((await req("GET", "/graph")).body),
  head: JSON.stringify((await req("GET", "/revisions/head")).body),
  cursor: JSON.stringify((await req("GET", "/cursors/last_seen")).body),
};

const a = await req("GET", "/interchange/snapshot?deterministic=1&layout=1", undefined, true);
const b = await req("GET", "/interchange/snapshot?deterministic=1&layout=1", undefined, true);
check("snapshot export succeeds with a download name", a.status === 200 && /explorer-snapshot-r\d+\.egf\.json/.test(a.headers.get("content-disposition") ?? ""), String(a.status));
check("deterministic exports are byte-identical", a.text === b.text);

const snapshot = JSON.parse(a.text);
check("snapshot contains the hand-made nodes", [q.id, h.id].every((id) => snapshot.nodes.some((n) => n.id === id)));

const v = await req("POST", "/interchange/validate", a.text);
check("validate accepts the exported snapshot", v.status === 200 && v.body.valid === true && v.body.kind === "snapshot", JSON.stringify(v.body.diagnostics));

const tampered = JSON.parse(a.text);
tampered.nodes[0].title = "changed";
const t = await req("POST", "/interchange/validate", JSON.stringify(tampered));
check("validate rejects a tampered snapshot (DIGEST_MISMATCH)", t.body.valid === false && t.body.diagnostics.some((d) => d.code === "DIGEST_MISMATCH"));

const forged = {
  format: "explorer-graph", formatVersion: "1.0", kind: "patch", profile: "knowledge", namespace: snapshot.namespace, features: [], requires: [],
  generator: snapshot.generator, contentDigest: `sha256:${"0".repeat(64)}`,
  base: { namespace: snapshot.namespace, seq: snapshot.revision.seq, revisionId: snapshot.revision.revisionId }, sources: [],
  operations: [{ opId: "o1", dependsOn: [], status: "accepted", op: { kind: "set_status", nodeId: q.id, status: "validated" } }],
};
const f = await req("POST", "/interchange/validate", JSON.stringify(forged));
check("validate rejects a forged approval (FORGED_APPROVAL)", f.body.diagnostics?.some((d) => d.code === "FORGED_APPROVAL"));

const legacy = await req("GET", "/export");
const l = await req("POST", "/interchange/validate", JSON.stringify(legacy.body));
check("legacy GraphExport v1 validates with a loss report", l.body.valid === true && l.body.kind === "legacy_v1" && l.body.lossReport.length > 0);

const old = await req("GET", `/interchange/snapshot?revision=1&deterministic=1`, undefined, true);
check("a historical revision exports", old.status === 200 && JSON.parse(old.text).revision.seq === 1);
check("an unknown revision is 422", (await req("GET", "/interchange/snapshot?revision=999999")).status === 422);
check("an oversized body is 413", (await req("POST", "/interchange/validate", "x".repeat(caps.body.limits.documentBytes + 1))).status === 413);

const after = {
  graph: JSON.stringify((await req("GET", "/graph")).body),
  head: JSON.stringify((await req("GET", "/revisions/head")).body),
  cursor: JSON.stringify((await req("GET", "/cursors/last_seen")).body),
};
check("export and validation changed no graph, revision or cursor", before.graph === after.graph && before.head === after.head && before.cursor === after.cursor);

console.log(failures === 0 ? "\nAll interchange smoke checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
