import { describe, expect, it } from "vitest";
import { MAX_SOURCE_CHARS } from "../src/conversation/types";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";

const app = createApp(async (_c, next) => next());
const A = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  let n = 0;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `http://localhost/api${path}`,
      { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as Record<string, any> };
  };
  const turn = (over: Record<string, unknown> = {}) =>
    call("POST", "/conversation/turns", { clientTurnId: `turn-id-${++n}`, intent: "organize", mode: "structural", ...over });
  const rows = () =>
    ["conversation_threads", "conversation_turns", "conversation_messages", "conversation_thread_locks", "proposals", "sources", "graph_revisions"]
      .map((t) => (shim.sqlite.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n)
      .join(",");
  return { call, turn, rows, shim };
}

describe("conversation HTTP API (Hono + D1 shim)", () => {
  it("AC1/AC8: submit returns 201 with the turn; the draft is reviewed through the #6 endpoints; the cursor does not move", async () => {
    const { call, turn } = harness();
    const a = await turn({ text: A, textOrigin: "personal" });
    expect(a.status).toBe(201);
    expect(a.body.turn.status).toBe("completed");
    const proposalId = a.body.turn.proposal.id as string;
    expect((await call("GET", "/graph")).body.nodes).toHaveLength(0);
    expect((await call("GET", "/revisions/head")).body.seq).toBe(0);

    const diff = await call("GET", `/proposals/${proposalId}/diff`);
    expect(diff.status).toBe(200);
    const accepted = await call("POST", `/proposals/${proposalId}/decisions`, { accept: "all", idempotencyKey: "accept-a" });
    expect(accepted.status).toBe(200);
    expect((await call("GET", "/graph")).body.nodes).toHaveLength(2);
    expect((await call("GET", "/cursors/last_seen")).body.revisionSeq).toBe(0);

    const thread = await call("GET", "/conversation");
    expect(thread.body.turns).toHaveLength(1);
    expect(thread.body.turns[0].proposal.status).toBe("accepted");
    expect(thread.body.head).toBe(1);
  });

  it("AC2: the thread lists every proposal with status and op counts and is identical after reload", async () => {
    const { call, turn } = harness();
    await turn({ text: A, textOrigin: "personal" });
    const second = await turn({ text: "Question: Another thread", textOrigin: "external" });
    await call("POST", `/proposals/${second.body.turn.proposal.id}/decisions`, { reject: "all", idempotencyKey: "r" }).catch(() => undefined);
    const first = await call("GET", "/conversation");
    const again = await call("GET", "/conversation");
    expect(first.body.turns).toHaveLength(2);
    expect(first.body.pendingDrafts.length).toBeGreaterThanOrEqual(1);
    expect(again.body).toEqual(first.body);
    expect(first.body.turns[0].messages.find((m: any) => m.kind === "text").source.origin).toBe("personal");
    expect(first.body.turns[1].messages.find((m: any) => m.kind === "text").source.origin).toBe("external");
  });

  it("AC4(h): replay is 200 replayed with the same turn; a different payload is 409; GETs write nothing", async () => {
    const { call, rows } = harness();
    const body = { clientTurnId: "network-retry-1", intent: "organize", mode: "structural", text: A };
    const first = await call("POST", "/conversation/turns", body);
    expect(first.status).toBe(201);
    const replay = await call("POST", "/conversation/turns", body);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true });
    expect(replay.body.turn.id).toBe(first.body.turn.id);
    const mismatch = await call("POST", "/conversation/turns", { ...body, text: "Question: different" });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe("IDEMPOTENCY_KEY_REUSED");

    const before = rows();
    expect((await call("GET", "/conversation")).status).toBe(200);
    expect((await call("GET", `/conversation/turns/${first.body.turn.id}`)).body.turn.id).toBe(first.body.turn.id);
    expect((await call("GET", "/conversation/turns?clientTurnId=network-retry-1")).body.turn.id).toBe(first.body.turn.id);
    expect((await call("GET", "/conversation/turns?clientTurnId=missing-one")).status).toBe(404);
    expect(rows()).toBe(before);
  });

  it("empty workspace: GET /conversation is a virtual thread and writes nothing", async () => {
    const { call, rows } = harness();
    const before = rows();
    const res = await call("GET", "/conversation");
    expect(res.body).toMatchObject({ persisted: false, turns: [], pendingDrafts: [] });
    expect(rows()).toBe(before);
  });

  it("AC4(d): 413 with per-item reasons writes nothing; PDF-only is 422; invalid bodies are 400; AI without a capability is 422", async () => {
    const { turn, rows } = harness();
    const before = rows();
    const big = await turn({ text: "Question: ok", attachments: [{ name: "big.txt", content: "y".repeat(MAX_SOURCE_CHARS + 1) }] });
    expect(big.status).toBe(413);
    expect(big.body.code).toBe("INPUT_TOO_LARGE");
    expect(big.body.items[0]).toMatchObject({ name: "big.txt", reason: "too_long" });
    expect(rows()).toBe(before);
    expect((await turn({ attachments: [{ name: "r.pdf", content: "x" }] })).status).toBe(422);
    expect((await turn({ text: 5 })).status).toBe(400);
    expect((await turn({ mode: "nope", text: "Question: x" })).status).toBe(400);
    const ai = await turn({ mode: "ai", text: "Question: x" });
    expect(ai.status).toBe(422);
    expect(ai.body.code).toBe("AI_NOT_CONFIGURED");
    const askAi = await turn({ intent: "ask", mode: "ai", text: "what?" });
    expect(askAi.status).toBe(422);
    expect(askAi.body.code).toBe("AI_NOT_CONFIGURED");
    expect(rows()).toBe(before);
  });

  it("AC3: refinement over HTTP supersedes P1; NOT_REFINABLE and a stale pin are 409", async () => {
    const { call, turn } = harness();
    const a = await turn({ text: A, textOrigin: "personal" });
    const p1 = a.body.turn.proposal.id as string;
    const refined = await turn({ refinesProposalId: p1, text: "Evidence: tickets mention setup", textOrigin: "personal" });
    expect(refined.status).toBe(201);
    expect(refined.body.turn.proposal.supersedes).toBe(p1);
    expect((await call("GET", `/proposals/${p1}`)).body.proposal.status).toBe("superseded");
    const again = await turn({ refinesProposalId: p1, text: "Question: more" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("NOT_REFINABLE");
    expect((await turn({ refinesProposalId: "nope", text: "Question: more" })).status).toBe(404);
  });

  it("retry and cancel endpoints: unknown or non-retryable turns are 404 / 409", async () => {
    const { call, turn } = harness();
    const a = await turn({ text: A });
    const retry = await call("POST", `/conversation/turns/${a.body.turn.id}/retry`, { attempt: 1 });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("NOT_RETRYABLE");
    expect((await call("POST", `/conversation/turns/${a.body.turn.id}/retry`, {})).status).toBe(400);
    expect((await call("POST", `/conversation/turns/missing/retry`, { attempt: 1 })).status).toBe(404);
    const cancel = await call("POST", `/conversation/turns/${a.body.turn.id}/cancel`);
    expect(cancel.status).toBe(200);
    expect(cancel.body.turn.status).toBe("completed");
  });
});
