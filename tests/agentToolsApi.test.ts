import { beforeAll, describe, expect, it } from "vitest";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
beforeAll(async () => {
  h = await toolsHarness();
}, 120_000);

const json = async (res: Response) => (await res.json()) as any;

describe("AC1 REST read tools through a local grant", () => {
  it("lists only the granted tools, with the grant revision", async () => {
    const { token, grant } = await h.mintLocal(["graph_search", "graph_get_nodes"]);
    const res = await h.request("GET", "/api/v1/tools", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.tools.map((t: any) => t.name)).toEqual(["graph_search", "graph_get_nodes"]);
    expect(body.revision).toEqual(grant.revision);
  });

  it("calls graph_search with the two-key revision projection and the pinned grant revision", async () => {
    const { token, grant } = await h.mintLocal();
    const res = await h.rest(token, "graph_search", { query: "withdrawal delay arbitrage spread", limit: 5 });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Object.keys(body.revision).sort()).toEqual(["revisionId", "seq"]);
    expect(body.revision).toEqual(grant.revision);
    expect(body.retrieval).toMatchObject({ resolvedFrom: "pinned", historyComplete: expect.any(Boolean) });
    expect(body.data.items.length).toBeGreaterThan(0);
    expect(body.toolCallId).toBeNull();
  });

  it("accepts the dotted alias, and a matching revision assertion; rejects another one", async () => {
    const { token, grant } = await h.mintLocal();
    const ok = await h.rest(token, "graph.get_nodes", { ids: ["hub"], revision: grant.revision });
    expect(ok.status).toBe(200);
    const bad = await h.rest(token, "graph_get_nodes", { ids: ["hub"], revision: { seq: grant.revision.seq, revisionId: "other" } });
    expect(bad.status).toBe(403);
    expect((await json(bad)).code).toBe("REVISION_NOT_GRANTED");
  });

  it("rejects unknown fields, limits above the maximum, and unavailable tools", async () => {
    const { token } = await h.mintLocal();
    const extra = await h.rest(token, "graph_search", { query: "x", workspaceId: "ws-b" });
    expect([extra.status, (await json(extra)).code]).toEqual([400, "INVALID_ARGS"]);
    const over = await h.rest(token, "graph_search", { query: "x", limit: 101 });
    expect([over.status, (await json(over)).code]).toEqual([422, "LIMIT_EXCEEDED"]);
    const commit = await h.rest(token, "graph_commit", {});
    expect([commit.status, (await json(commit)).code]).toEqual([404, "TOOL_NOT_AVAILABLE"]);
  });

  it("returns ids from another workspace as missing, like nonexistent ones", async () => {
    const { token } = await h.mintLocal();
    const res = await json(await h.rest(token, "graph_get_nodes", { ids: ["ws-b-node", "does-not-exist", "draft-only-node"] }));
    expect(res.data.nodes).toEqual([]);
    expect(res.missing.map((m: any) => m.id).sort()).toEqual(["does-not-exist", "draft-only-node", "ws-b-node"]);
  });
});

describe("grant authentication and the §7.1 codes", () => {
  it("TOKEN_MISSING / TOKEN_LOCATION_INVALID / TOKEN_INVALID", async () => {
    const { token } = await h.mintLocal();
    const none = await h.rest(null, "graph_search", { query: "x" });
    expect([none.status, (await json(none)).code]).toEqual([401, "TOKEN_MISSING"]);
    expect(none.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    const query = await h.request("POST", `/api/v1/tools/graph_search?token=${token}`, { body: { query: "x" } });
    expect((await json(query)).code).toBe("TOKEN_LOCATION_INVALID");
    const inBody = await h.request("POST", "/api/v1/tools/graph_search", { body: { query: "x", token } });
    expect((await json(inBody)).code).toBe("TOKEN_LOCATION_INVALID");
    const bad = await h.rest("egt_" + "a".repeat(43), "graph_search", { query: "x" });
    expect((await json(bad)).code).toBe("TOKEN_INVALID");
    const malformed = await h.rest("nope", "graph_search", { query: "x" });
    expect((await json(malformed)).code).toBe("TOKEN_INVALID");
  });

  it("expired, revoked, tool not granted, workspace access removed, revision gone", async () => {
    const a = await h.mintLocal(["graph_search"], { ttlSeconds: 60 });
    expect((await h.rest(a.token, "graph_get_nodes", { ids: ["hub"] })).status).toBe(403);
    expect((await json(await h.rest(a.token, "graph_get_nodes", { ids: ["hub"] }))).code).toBe("TOOL_NOT_GRANTED");
    h.clock.advance(61_000);
    expect((await json(await h.rest(a.token, "graph_search", { query: "x" }))).code).toBe("GRANT_EXPIRED");

    const b = await h.mintLocal();
    expect((await h.request("POST", `/api/v1/grants/${b.grant.id}/revoke`)).status).toBe(200);
    expect((await json(await h.rest(b.token, "graph_search", { query: "x" }))).code).toBe("GRANT_REVOKED");
    expect((await h.request("POST", `/api/v1/grants/${b.grant.id}/revoke`)).status).toBe(200); // idempotent

    const c = await h.mintLocal();
    const members = h.authorizer.members;
    const saved = members[Object.keys(members)[0]!]!;
    members[Object.keys(members)[0]!] = [];
    const denied = await h.rest(c.token, "graph_search", { query: "x" });
    expect([denied.status, (await json(denied)).code]).toEqual([403, "WORKSPACE_FORBIDDEN"]);
    members[Object.keys(members)[0]!] = saved;
    expect((await h.rest(c.token, "graph_search", { query: "x" })).status).toBe(200);
  });

  it("a local grant needs its owner's user assertion on every call, and no X-Agentaab headers", async () => {
    const { token } = await h.mintLocal();
    const service = await h.rest(token, "graph_search", { query: "x" }, { "x-local-caller": "service" });
    expect([service.status, (await json(service)).code]).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    const other = await h.rest(token, "graph_search", { query: "x" }, { "x-local-principal": "someone-else@x" });
    expect((await json(other)).code).toBe("GRANT_PRINCIPAL_MISMATCH");
    const headers = await h.rest(token, "graph_search", { query: "x" }, { "x-agentaab-run-id": "r" });
    expect((await json(headers)).code).toBe("INVALID_ARGS");
    const discovery = await h.request("GET", "/api/v1/tools", { headers: { authorization: `Bearer ${token}`, "x-local-caller": "service" } });
    expect((await json(discovery)).code).toBe("GRANT_PRINCIPAL_MISMATCH");
  });

  it("oversized bodies get 413 before parsing; other methods get 405", async () => {
    const { token } = await h.mintLocal();
    const big = await h.request("POST", "/api/v1/tools/graph_search", { headers: { authorization: `Bearer ${token}` }, raw: JSON.stringify({ query: "a".repeat(17_000) }) });
    expect([big.status, (await json(big)).code]).toEqual([413, "INPUT_TOO_LARGE"]);
    expect((await h.request("PUT", "/api/v1/tools/graph_search", { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await h.request("DELETE", "/api/v1/tools")).status).toBe(405);
  });
});

describe("AC2 audit and zero knowledge writes", () => {
  it("returned_refs equals the IDs in each response; the token is nowhere in audit", async () => {
    const { token, grant } = await h.mintLocal();
    const before = h.tableHashes();
    const res = await json(await h.rest(token, "graph_get_nodes", { ids: ["hub", "t00-root"], evidencePerNode: 2 }));
    const audit = await json(await h.request("GET", `/api/v1/grants/${grant.id}/audit`));
    expect(audit.calls).toHaveLength(1);
    const call = audit.calls[0];
    expect(call.status).toBe("ok");
    expect(call.refs.nodes.sort()).toEqual(res.data.nodes.map((n: any) => n.id).sort());
    const wantEvidence = res.data.nodes.flatMap((n: any) => n.evidence.map((e: any) => `${e.ref.nodeId}|${e.lineStart}|${e.lineEnd}`)).sort();
    expect((call.refs.evidence ?? []).map((e: any) => `${e.nodeId}|${e.lineStart}|${e.lineEnd}`).sort()).toEqual(wantEvidence);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(h.db.db.prepare("SELECT * FROM agent_tool_audit").all())).not.toContain(token);
    expect(h.tableHashes()).toEqual(before);
  });

  it("another user's grant metadata and audit are 404, like a nonexistent ID", async () => {
    const other = await h.store.mint({ workspaceId: "ws-b", principalId: "user-b@explorer.invalid", tools: ["graph_search"], runRef: { issuer: "local" } });
    expect((await h.request("GET", `/api/v1/grants/${other.grant.id}`)).status).toBe(404);
    expect((await h.request("GET", `/api/v1/grants/${other.grant.id}/audit`)).status).toBe(404);
    expect((await h.request("POST", `/api/v1/grants/${other.grant.id}/revoke`)).status).toBe(404);
    expect((await h.request("GET", "/api/v1/grants/grt_nonexistent")).status).toBe(404);
  });

  it("mints a local grant over the human route and never returns the token again", async () => {
    const res = await h.request("POST", "/api/v1/grants", { body: { tools: ["graph_search"], ttlSeconds: 120 } });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.token).toMatch(/^egt_[A-Za-z0-9_-]{43}$/);
    const meta = await json(await h.request("GET", `/api/v1/grants/${body.grantId}`));
    expect(JSON.stringify(meta)).not.toContain(body.token);
    expect(meta.tokenHash).toBeUndefined();
    expect((await h.request("POST", "/api/v1/grants", { body: { tools: ["graph_search"], principalId: "x" } })).status).toBe(400);
    expect((await h.request("POST", "/api/v1/grants", { body: { tools: ["graph_commit"] } })).status).toBe(404);
    expect((await h.request("POST", "/api/v1/grants", { body: { tools: ["graph_search"], ttlSeconds: 3601 } })).status).toBe(400);
  });
});

describe("budgets, slots and settlement (§7.2)", () => {
  it("counts calls and answers GRANT_BUDGET_EXHAUSTED", async () => {
    const { token, grant } = await h.mintLocal(undefined, { limits: { maxCalls: 2 } });
    expect((await h.rest(token, "graph_get_nodes", { ids: ["hub"] })).status).toBe(200);
    expect((await h.rest(token, "graph_get_nodes", { ids: ["hub"] })).status).toBe(200);
    const third = await h.rest(token, "graph_get_nodes", { ids: ["hub"] });
    expect([third.status, (await json(third)).code]).toEqual([429, "GRANT_BUDGET_EXHAUSTED"]);
    expect((await h.store.getById(grant.id))!.usage.calls).toBe(2);
  });

  it("exactly maxParallelCalls are admitted when released together; the rest get PARALLEL_LIMIT", async () => {
    const hh = await toolsHarness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let admitted = 0;
    const gated = await toolsHarness({ service: { betweenAdmitAndSettle: async () => { admitted++; await gate; } } });
    const { token } = await gated.mintLocal(undefined, { limits: { maxParallelCalls: 2 } });
    const calls = Array.from({ length: 4 }, () => gated.rest(token, "graph_get_nodes", { ids: ["hub"] }));
    await new Promise((r) => setTimeout(r, 150));
    release();
    const results = await Promise.all(calls);
    const codes = await Promise.all(results.map(async (r) => (r.status === 200 ? "ok" : (await json(r)).code)));
    expect(codes.filter((c) => c === "ok")).toHaveLength(2);
    expect(codes.filter((c) => c === "PARALLEL_LIMIT")).toHaveLength(2);
    expect(admitted).toBe(2);
    void hh;
  });

  it("two responses that each fit the remaining bytes alone but not together: one delivered, one GRANT_BUDGET_EXHAUSTED", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const g = await toolsHarness({ service: { betweenAdmitAndSettle: async () => void (await gate) } });
    // Measure one response, then allow 1.5 responses.
    const probe = await g.mintLocal();
    release();
    const size = (await (await g.rest(probe.token, "graph_get_nodes", { ids: ["hub"] })).text()).length;
    const g2Gate = (() => { let r!: () => void; const p = new Promise<void>((x) => (r = x)); return { p, r }; })();
    const g2 = await toolsHarness({ service: { betweenAdmitAndSettle: async () => void (await g2Gate.p) } });
    const { token, grant } = await g2.mintLocal(undefined, { limits: { maxParallelCalls: 2, maxResponseBytesTotal: Math.floor(size * 1.5) } });
    const both = [g2.rest(token, "graph_get_nodes", { ids: ["hub"] }), g2.rest(token, "graph_get_nodes", { ids: ["hub"] })];
    await new Promise((r) => setTimeout(r, 150));
    g2Gate.r();
    const res = await Promise.all(both);
    const statuses = res.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 429]);
    const loser = res.find((r) => r.status === 429)!;
    expect((await json(loser)).code).toBe("GRANT_BUDGET_EXHAUSTED");
    const rows = g2.db.db.prepare("SELECT status, returned_refs, response_bytes FROM agent_tool_audit WHERE grant_id = ? ORDER BY status").all(grant.id) as any[];
    expect(rows.map((r) => r.status).sort()).toEqual(["GRANT_BUDGET_EXHAUSTED", "ok"]);
    expect(rows.find((r) => r.status === "GRANT_BUDGET_EXHAUSTED").returned_refs).toBe("{}");
    expect((await g2.store.getById(grant.id))!.usage.responseBytes).toBeLessThanOrEqual(Math.floor(size * 1.5));
  });

  it("revoked between admission and settlement: no response, GRANT_REVOKED, no refs", async () => {
    let grantId = "";
    const g = await toolsHarness({ service: { betweenAdmitAndSettle: async () => void (await g0.store.revoke(grantId)) } });
    const g0 = g;
    const { token, grant } = await g.mintLocal();
    grantId = grant.id;
    const res = await g.rest(token, "graph_get_nodes", { ids: ["hub"] });
    expect([res.status, (await json(res)).code]).toEqual([401, "GRANT_REVOKED"]);
    const row = g.db.db.prepare("SELECT status, returned_refs FROM agent_tool_audit WHERE grant_id = ?").get(grant.id) as any;
    expect(row).toMatchObject({ status: "GRANT_REVOKED", returned_refs: "{}" });
  });

  it("a Worker killed after admission leaves a slot running until its lease; the next admission reclaims it as CALL_TIMEOUT", async () => {
    const g = await toolsHarness();
    const { token, grant } = await g.mintLocal(undefined, { limits: { maxParallelCalls: 1, maxCallMs: 1000 } });
    // Simulate the dead Worker: an admitted slot that never settles.
    await g.store.admit(grant, { callId: "cal_dead", toolCallId: null, caller: { kind: "user", principalId: grant.principalId }, transport: "rest", tool: "graph_get_nodes", argsDigest: "x", runId: null });
    const blocked = await g.rest(token, "graph_get_nodes", { ids: ["hub"] });
    expect([blocked.status, (await json(blocked)).code]).toEqual([503, "PARALLEL_LIMIT"]);
    expect(blocked.headers.get("retry-after")).toBe("1");
    g.clock.advance(1000 + 5000 + 1);
    expect((await g.rest(token, "graph_get_nodes", { ids: ["hub"] })).status).toBe(200);
    expect((g.db.db.prepare("SELECT status FROM agent_tool_audit WHERE id = 'cal_dead'").get() as any).status).toBe("CALL_TIMEOUT");
    // A late settlement of the dead slot is refused.
    const late = await g.store.settle(grant, { callId: "cal_dead", toolCallId: null, caller: { kind: "user", principalId: grant.principalId }, transport: "rest", tool: "x", argsDigest: "x", runId: null }, { bytes: 10, refs: {}, resultCount: 0, latencyMs: 1 });
    expect(late).toBe("CALL_TIMEOUT");
  });

  it("an over-cap response is RESULT_TOO_LARGE with zero bytes charged, and does not exhaust the grant", async () => {
    const g = await toolsHarness({ service: { perCallResponseBytes: 500 } });
    const { token, grant } = await g.mintLocal();
    const res = await g.rest(token, "graph_get_nodes", { ids: ["hub"] });
    expect([res.status, (await json(res)).code]).toEqual([422, "RESULT_TOO_LARGE"]);
    const cur = (await g.store.getById(grant.id))!;
    expect(cur.usage.responseBytes).toBe(0);
    expect(cur.usage.calls).toBe(1);
  });
});

describe("review of #56: scoped cursors, escaped bearers, internal failures, delivered lines", () => {
  it("a search cursor from one grant is CURSOR_INVALID for another grant at the same revision", async () => {
    const a = await h.mintLocal();
    const b = await h.mintLocal();
    const first = await json(await h.rest(a.token, "graph_search", { query: "withdrawal delay arbitrage spread", limit: 1 }));
    const next = first.page?.nextCursor;
    expect(typeof next).toBe("string");
    expect((await h.rest(a.token, "graph_search", { query: "withdrawal delay arbitrage spread", limit: 1, cursor: next })).status).toBe(200);
    const cross = await h.rest(b.token, "graph_search", { query: "withdrawal delay arbitrage spread", limit: 1, cursor: next });
    expect([cross.status, (await json(cross)).code]).toEqual([400, "CURSOR_INVALID"]);
  });

  it("a bearer written with a JSON Unicode escape is TOKEN_LOCATION_INVALID, with or without an Authorization header", async () => {
    const { token } = await h.mintLocal();
    const escaped = "\\u0065" + token.slice(1);
    const raw = `{"ids":["${escaped}"]}`;
    const res = await h.request("POST", "/api/v1/tools/graph_get_nodes", { headers: { authorization: `Bearer ${token}` }, raw });
    expect([res.status, (await json(res)).code]).toEqual([401, "TOKEN_LOCATION_INVALID"]);
    const noHeader = await h.request("POST", "/api/v1/tools/graph_get_nodes", { raw });
    expect([noHeader.status, (await json(noHeader)).code]).toEqual([401, "TOKEN_LOCATION_INVALID"]);
  });

  it("an unexpected failure frees the slot with a sanitized status; the next call is not blocked", async () => {
    let boom = true;
    const g = await toolsHarness({ service: { betweenAdmitAndSettle: async () => { if (boom) { boom = false; throw new Error("kaboom secret"); } } } });
    const { token, grant } = await g.mintLocal(undefined, { limits: { maxParallelCalls: 1 } });
    const failed = await g.rest(token, "graph_get_nodes", { ids: ["hub"] });
    expect(failed.status).toBe(500);
    const row = g.db.db.prepare("SELECT status, finished_at FROM agent_tool_audit WHERE grant_id = ?").get(grant.id) as any;
    expect(row.status).toBe("INTERNAL_ERROR");
    expect(row.finished_at).not.toBeNull();
    expect((await g.rest(token, "graph_get_nodes", { ids: ["hub"] })).status).toBe(200);
  });
});

describe("review of #56: the audit records delivered lines only", () => {
  it("returnedRefs uses deliveredLineEnd for a truncated excerpt and the stored range otherwise", async () => {
    const { returnedRefs } = await import("../src/agentTools/readTools");
    const ref = { nodeId: "n", anchorId: "a", sourceId: "s" };
    const out = { data: { nodes: [{ id: "n", evidence: [{ ref, lineStart: 10, lineEnd: 20, deliveredLineEnd: 10 }, { ref: { ...ref, anchorId: "b" }, lineStart: 30, lineEnd: 32 }] }] } };
    expect(returnedRefs(out).evidence).toEqual([
      { nodeId: "n", anchorId: "a", sourceId: "s", lineStart: 10, lineEnd: 10 },
      { nodeId: "n", anchorId: "b", sourceId: "s", lineStart: 30, lineEnd: 32 },
    ]);
  });

  it("a char-truncated excerpt reports the last delivered line", async () => {
    const { token } = await h.mintLocal();
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 1 }));
    const refs = [nodes.data.nodes[0].evidence[0].ref];
    const full = await json(await h.rest(token, "graph_get_evidence", { refs, maxChars: 4000 }));
    const item = full.data.items[0];
    expect(item.deliveredLineEnd).toBeUndefined();
    const cut = await json(await h.rest(token, "graph_get_evidence", { refs, maxChars: 5 }));
    expect(cut.data.items[0].quoteTruncated).toBe(true);
    expect(cut.data.items[0].deliveredLineEnd).toBe(item.lineStart);
  });
});
