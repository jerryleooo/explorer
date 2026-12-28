#!/usr/bin/env node
/**
 * Local API smoke test for the open graph format (#16, Phases A1-A2: Snapshot and Workspace Archive export, validation).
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

// ---- Workspace Archive (A2)
async function archive(query) {
  const res = await fetch(`${api}/interchange/archive${query}`);
  return { status: res.status, type: res.headers.get("content-type"), bytes: new Uint8Array(await res.arrayBuffer()), json: res.headers.get("content-type")?.includes("json") };
}
const noAck = await archive("");
check("archive export needs the sensitive-content acknowledgement (400)", noAck.status === 400);
const z1 = await archive("?acknowledgeSensitive=1&deterministic=1");
const z2 = await archive("?acknowledgeSensitive=1&deterministic=1");
check("archive export returns a ZIP", z1.status === 200 && z1.type === "application/zip" && z1.bytes[0] === 0x50 && z1.bytes[1] === 0x4b, String(z1.status));
check("deterministic archives are byte-identical", z1.bytes.length === z2.bytes.length && z1.bytes.every((b, i) => b === z2.bytes[i]));
const zv = await fetch(`${api}/interchange/validate`, { method: "POST", headers: { "content-type": "application/zip" }, body: z1.bytes });
const zbody = await zv.json();
check("validate accepts the exported archive (full)", zv.status === 200 && zbody.valid === true && zbody.kind === "archive-manifest" && zbody.level === "full", JSON.stringify(zbody.diagnostics));
check("archive counts include the hand-made nodes", zbody.counts?.nodes >= 2);
const damaged = z1.bytes.slice();
damaged[Math.floor(damaged.length / 2)] ^= 0xff;
const dv = await fetch(`${api}/interchange/validate`, { method: "POST", headers: { "content-type": "application/zip" }, body: damaged });
check("a damaged archive is reported invalid, not accepted", (await dv.json()).valid === false);

// Restore: the local database already holds this archive's rows, so the request must be refused, and refused cleanly.
const noConfirm = await fetch(`${api}/interchange/restores`, { method: "POST", headers: { "content-type": "application/zip", "idempotency-key": `${run}-restore` }, body: z1.bytes });
check("restore needs the confirmation (400)", noConfirm.status === 400, String(noConfirm.status));
const restoreHere = await fetch(`${api}/interchange/restores?confirm=restore-into-empty-workspace`, { method: "POST", headers: { "content-type": "application/zip", "idempotency-key": `${run}-restore` }, body: z1.bytes });
const restoreBody = await restoreHere.json();
check("restore into a workspace that has data is refused (409 WORKSPACE_NOT_EMPTY)", restoreHere.status === 409 && restoreBody.code === "WORKSPACE_NOT_EMPTY", `${restoreHere.status} ${restoreBody.code}`);
const restoreDamaged = await fetch(`${api}/interchange/restores?confirm=restore-into-empty-workspace`, { method: "POST", headers: { "content-type": "application/zip", "idempotency-key": `${run}-damaged` }, body: damaged });
check("restore of a damaged archive is refused with diagnostics (422) and writes nothing", restoreDamaged.status === 422 && Array.isArray((await restoreDamaged.json()).errors));

const importAgain = await fetch(`${api}/interchange/imports`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": `${run}-import` }, body: a.text });
const importBody = await importAgain.json();
check("re-importing this workspace's own snapshot creates a no_change proposal and accepts nothing (Phase C2)", importAgain.status === 201 && importBody.job?.status === "no_change" && importBody.counts?.operations === 0, `${importAgain.status} ${importBody.job?.status}`);
const importTampered = await fetch(`${api}/interchange/imports`, { method: "POST", headers: { "content-type": "application/json" }, body: a.text.replace(run, `${run}-x`) });
check("a tampered snapshot is refused (422) before anything is written", importTampered.status === 422);

const after = {
  graph: JSON.stringify((await req("GET", "/graph")).body),
  head: JSON.stringify((await req("GET", "/revisions/head")).body),
  cursor: JSON.stringify((await req("GET", "/cursors/last_seen")).body),
};
check("export and validation changed no graph, revision or cursor", before.graph === after.graph && before.head === after.head && before.cursor === after.cursor);

console.log(failures === 0 ? "\nAll interchange smoke checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
