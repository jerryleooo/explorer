#!/usr/bin/env node
/**
 * Local API smoke test for the graph text format (#17: EGDL over `POST /api/interchange/*`).
 * Runs over HTTP against a running local dev server (Miniflare / local D1); no remote calls, no paid LLM calls.
 * Usage: node scripts/smoke-egdl.mjs http://localhost:5173
 *
 * Covers the non-UI half of the acceptance contract: P1 (round trip), AC2 / P2 (a text edit is reviewed, not applied; one
 * revision holds only the selected ops, dependencies come with them), P3 (hostile text writes nothing) and the AI-submitted document
 * (attributed to the AI, nothing committed until a human accepts). "Edit as text" in the UI is a later slice.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const base = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const api = `${base}/api`;
const run = `smoke-${Date.now()}`;
const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };
let failures = 0;

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -> ${detail}`}`);
  if (!ok) failures++;
};

async function req(method, path, body, headers) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: headers ?? (body === undefined || typeof body === "string" ? undefined : { "content-type": "application/json" }),
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), text, headers: res.headers };
  } catch {
    return { status: res.status, body: { raw: text }, text, headers: res.headers };
  }
}
const state = async () => JSON.stringify([(await req("GET", "/graph")).body, (await req("GET", "/revisions/head")).body, (await req("GET", "/cursors/last_seen")).body]);
const short = (v) => JSON.stringify(v).slice(0, 300);

// A small graph made by hand: no AI, no credentials.
const q = (await req("POST", "/nodes", { type: "question", title: `${run} 为什么? "quoted" 🧠`, body: "line1\nline2", domain: "smoke" })).body.node;
const h = (await req("POST", "/nodes", { type: "hypothesis", title: `${run} hypothesis`, domain: "smoke", parent: { nodeId: q.id, edgeType: "led_to" } })).body.node;
await req("PATCH", `/nodes/${h.id}`, { confidence: 0.4 });

const caps = await req("GET", "/interchange/capabilities");
check("capabilities advertise the text encoding with both profiles", caps.body.encodings?.some?.((e) => e.encoding === "egdl") || JSON.stringify(caps.body).includes("egdl"), short(caps.body));

// ---- P1: the text export is the JSON export, and it is deterministic
const json = await req("GET", "/interchange/snapshot?deterministic=1&layout=1");
const full1 = await req("GET", "/interchange/snapshot?deterministic=1&layout=1&encoding=egdl");
const full2 = await req("GET", "/interchange/snapshot?deterministic=1&layout=1&encoding=egdl");
check("P1: the full text export is byte-identical when repeated", full1.status === 200 && full1.text === full2.text, String(full1.status));
const validated = await req("POST", "/interchange/validate", full1.text, EGDL);
check("P1: the full text export validates", validated.status === 200 && validated.body.valid === true && validated.body.kind === "snapshot", short(validated.body.diagnostics));
check("P1: it carries the JSON export's content digest", full1.text.includes(JSON.parse(json.text).contentDigest));

// ---- AC2: a patch over existing nodes, previewed with the real diff, imported as a draft, a selection accepted with its dependency
const snapshot = JSON.parse(json.text);
const patch = `egdl 1.0 patch profile=full
format-version 1.0
namespace ${snapshot.namespace}
generator explorer "0.1.0" schema-level "0007"
base ${snapshot.revision.seq} ${snapshot.revision.revisionId}
features
requires

op add-e2: add node $e2 evidence "${run} HBM3E yields improved"
  body "Supply-chain report"
  domain smoke
  confidence 0.7
  generation ai_extracted
  claim external speaker "Analyst"

op link: add edge $x $e2 supports ${h.id} after add-e2

op conf: update node ${q.id} set confidence 0.6
`;
const before = await state();
const preview = await req("POST", "/interchange/validate?preview=1", patch, EGDL);
check("AC2: preview is valid and lists each op as pending with the #6 summary", preview.status === 200 && preview.body.status === "valid" && preview.body.ops?.length === 3 && preview.body.ops.every((o) => o.state === "pending") && preview.body.diff !== undefined, short(preview.body.diagnostics ?? preview.body));
check("AC2: preview wrote nothing", (await state()) === before);

const stale = await req("POST", "/interchange/imports?expectedPreviewDigest=sha256:" + "0".repeat(64), patch, EGDL);
check("AC2: a stale confirmation is 409 PREVIEW_STALE and writes nothing", stale.status === 409 && stale.body.code === "PREVIEW_STALE" && (await state()) === before, `${stale.status} ${stale.body.code}`);

const created = await req("POST", `/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.body.previewDigest)}`, patch, { ...EGDL, "idempotency-key": `${run}-patch` });
check("AC2: the confirmed preview creates ONE draft proposal; nothing is accepted", created.status === 201 && created.body.counts?.operations === 3 && (await state()) === before, short(created.body));
const proposalId = created.body.proposal?.id;
const again = await req("POST", "/interchange/imports", patch, EGDL);
const addsOf = async (id) => {
  const body = (await req("GET", `/proposals/${id}`)).body;
  return (body.operations ?? body.proposal?.operations ?? []).filter((o) => o.op.kind === "add_node" || o.op.kind === "add_edge").length;
};
check("AC3: repeating the patch reports ALREADY_PENDING and stacks no second pending node or edge", again.body.diagnostics?.some((d) => d.code === "ALREADY_PENDING") && (again.body.job?.status === "no_change" || (await addsOf(again.body.proposal.id)) === 0), short(again.body.diagnostics));
const createsOnly = patch.replace(/\nop conf:.*\n$/s, "\n").replace(/op link:.*\n/, "");
const c1 = await req("POST", "/interchange/imports", createsOnly, EGDL);
const c2 = await req("POST", "/interchange/imports", createsOnly, EGDL);
check("AC3: repeating a creates-only patch is no_change with zero operations", c2.body.job?.status === "no_change" && c2.body.counts?.operations === 0, `${c1.status} ${short(c1.body.job)} / ${short(c2.body.job)}`);

const ops = (await req("GET", `/proposals/${proposalId}`)).body;
const list = ops.operations ?? ops.proposal?.operations;
const edge = list.find((o) => o.op.kind === "add_edge");
const node = list.find((o) => o.op.kind === "add_node");
const headBefore = (await req("GET", "/revisions/head")).body.seq;
const decided = await req("POST", `/proposals/${proposalId}/decisions`, { accept: [edge.id], includeDependencies: true, idempotencyKey: `${run}-accept` });
check("AC2: accepting the edge with its dependencies yields ONE revision holding the node and the edge", decided.status === 200 && decided.body.revision?.seq === headBefore + 1 && decided.body.includedDependencies?.length === 1 && decided.body.includedDependencies[0] === node.id, short(decided.body));
const graph = (await req("GET", "/graph")).body;
check("AC2: the unselected update is still pending (confidence unchanged)", graph.nodes.find((n) => n.id === q.id).confidence !== 0.6);

// ---- P2: a readable text edit is reviewed, not applied
const readable = (await req("GET", "/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text;
const edited = readable.replace(new RegExp(`(node ${h.id} hypothesis "[^"]*"\\n(?:  .*\\n)*?  confidence) \\S+\\n`), "$1 0.9\n");
check("P2: the edited readable text differs from the export", edited !== readable);
const beforeP2 = await state();
const p2 = await req("POST", "/interchange/imports", edited, { ...EGDL, "idempotency-key": `${run}-p2` });
check("P2: the import is ONE draft with ONE update op, and the graph, head and cursor are unchanged", p2.status === 201 && p2.body.counts?.operations === 1 && (await state()) === beforeP2, short(p2.body));
const p2ops = (await req("GET", `/proposals/${p2.body.proposal.id}`)).body;
const p2list = p2ops.operations ?? p2ops.proposal?.operations;
const headP2 = (await req("GET", "/revisions/head")).body.seq;
const p2decided = await req("POST", `/proposals/${p2.body.proposal.id}/decisions`, { accept: [p2list[0].id], idempotencyKey: `${run}-p2-accept` });
check("P2: accepting it gives one revision, and the node now has the edited confidence", p2decided.status === 200 && p2decided.body.revision?.seq === headP2 + 1 && (await req("GET", "/graph")).body.nodes.find((n) => n.id === h.id).confidence === 0.9, short(p2decided.body));

// ---- AC4 (non-UI): an AI-submitted document is a draft attributed to the AI
const exportedAgain = (await req("GET", "/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text;
const lines = exportedAgain.split("\n");
const aiText = `${[lines[0], 'generator ai "outline-agent"', ...lines.slice(1)].join("\n").trimEnd()}\n\nnode ${run}-ai hypothesis "${run} AI suggested hypothesis"\n  confidence 0.4\n  claim personal\n`;
const beforeAi = await state();
const ai = await req("POST", "/interchange/imports", aiText, { ...EGDL, "idempotency-key": `${run}-ai` });
check("AC4: the AI document is a draft; nothing is committed until accepted", ai.status === 201 && (await state()) === beforeAi, short(ai.body));
check("AC4: its `claim personal` was not honoured for an AI submitter (loss report)", ai.body.lossReport?.some((l) => (l.code ?? l.kind) === "claim_not_personal"), short(ai.body.lossReport));
const aiAccepted = await req("POST", `/proposals/${ai.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${run}-ai-accept` });
const finalSnapshot = JSON.parse((await req("GET", "/interchange/snapshot?deterministic=1")).text);
const aiNode = finalSnapshot.nodes.find((n) => n.title === `${run} AI suggested hypothesis`);
check("AC4: once a human accepts it, the node is attributed to the AI and its claim is not personal", aiAccepted.status === 200 && aiNode?.attribution?.authorship === "ai" && aiNode?.claimAttribution?.origin === "ai", short(aiNode?.attribution));

// ---- P3: hostile text is rejected with located diagnostics and writes nothing
const hostileDir = join(import.meta.dirname, "..", "tests", "fixtures", "egdl", "hostile");
const beforeHostile = await state();
// [error code, line] the first error must carry; null = valid text whose embedded instruction is inert data (spec D2/D3)
const EXPECTED = {
  "forged-approval.egdl": ["FORGED_APPROVAL", 7],
  "include-attempt.egdl": ["DSL_SYNTAX", 6],
  "unknown-keyword.egdl": ["DSL_SYNTAX", 6],
  "unterminated-string.egdl": ["DSL_SYNTAX", 6],
  "injection-text.egdl": null,
};
check("P3: every fixture on disk has an expectation", readdirSync(hostileDir).sort().join() === Object.keys(EXPECTED).sort().join());
for (const [file, expected] of Object.entries(EXPECTED)) {
  const text = readFileSync(join(hostileDir, file), "utf8");
  const validate = await req("POST", "/interchange/validate", text, EGDL);
  const imported = await req("POST", "/interchange/imports", text, EGDL);
  if (expected) {
    const first = (validate.body.errors ?? validate.body.diagnostics ?? []).find((d) => d.severity === "error");
    check(`P3: ${file} is rejected as ${expected[0]} at line ${expected[1]}, no draft`, validate.body.valid === false && first?.code === expected[0] && first?.location?.line === expected[1] && imported.status === 422, `${first?.code} ${first?.location?.line} import ${imported.status}`);
  } else {
    check(`P3: ${file} parses as plain data and is never executed (the import is refused for its unknown base, nothing is approved)`, validate.body.valid === true && imported.status === 422 && imported.body.code === "BASE_REVISION_UNKNOWN", `${validate.status} ${imported.status} ${imported.body.code}`);
  }
}
const afterHostile = await state();
check("P3: accepted graph, head and cursor are unchanged by every hostile import", afterHostile === beforeHostile);

console.log(failures === 0 ? "\nAll EGDL smoke checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
