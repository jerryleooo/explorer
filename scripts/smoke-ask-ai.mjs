#!/usr/bin/env node
/**
 * One real AI question against a local Explorer, with synthetic content (docs/connect-answer.md).
 * Usage: node scripts/smoke-ask-ai.mjs http://localhost:5199 [--ask]
 * Without --ask it only checks the configuration: nothing is written and no model is called.
 * With --ask it adds and accepts a small synthetic note, then asks ONE AI question. That is one paid model call when the
 * server points at the real agentaab. It never retries. Use a throw-away EXPLORER_PERSIST_DIR.
 */
const base = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "http://localhost:5199";
const url = new URL(base);
if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname)) {
  console.error("Only a local server is allowed.");
  process.exit(2);
}
const run = `ask${Date.now().toString(36)}`;

async function req(method, path, body) {
  const res = await fetch(new URL(`/api${path}`, url), {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
function check(ok, label, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) process.exit(1);
}

const caps = (await req("GET", "/capabilities")).body;
check(caps?.aiAnswer === true, "AI answers are configured", `aiAnswer=${caps?.aiAnswer}`);
if (!process.argv.includes("--ask")) {
  console.log("Nothing was called. Add --ask to make one AI call.");
  process.exit(0);
}

const claim = `Onboarding ${run} is too long`;
const evidence = `40% of ${run} users quit during step 3`;
const seed = await req("POST", "/conversation/turns", {
  clientTurnId: `${run}-seed`, intent: "organize", mode: "structural", textOrigin: "personal",
  text: `Question: Why does retention drop for ${run} users?\nHypothesis: ${claim}\nEvidence: ${evidence}`,
});
check(seed.status === 201 && seed.body.turn.status === "completed", "synthetic note organized without AI");
const accepted = await req("POST", `/proposals/${seed.body.turn.proposal.id}/decisions`, { accept: "all", idempotencyKey: `${run}-accept` });
check(accepted.status === 200, "synthetic note accepted");
const head = (await req("GET", "/revisions/head")).body.seq;

const started = Date.now();
const asked = await req("POST", "/conversation/turns", {
  clientTurnId: `${run}-ask`, intent: "ask", mode: "ai", text: `Is onboarding ${run} too long, and how many ${run} users quit during step 3?`,
});
const turn = asked.body?.turn;
console.log(JSON.stringify({ status: turn?.status, seconds: Math.round((Date.now() - started) / 1000), producer: turn?.producer, error: turn?.error ?? asked.body?.error }, null, 2));
check(asked.status === 201 && turn?.status === "answered", "AI question answered", `HTTP ${asked.status}`);
check(turn.producer?.capabilityId === "answer-from-graph", "the answer came from answer-from-graph");
check(!!turn.producer.capabilityVersion && !!turn.producer.traceId, "release and trace id recorded");
const answer = turn.messages.find((m) => m.kind === "answer")?.payload;
console.log(JSON.stringify(answer?.segments?.map((s) => ({ kind: s.kind, text: s.quote?.text ?? s.text })), null, 2));
const quoted = (answer?.segments ?? []).filter((s) => s.kind === "retrieved").map((s) => s.quote.text);
check(quoted.length > 0, "at least one verified quote from the map", `${quoted.length}`);
check((await req("GET", "/revisions/head")).body.seq === head, "asking changed nothing on the map");
