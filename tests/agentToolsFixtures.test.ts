import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildRunToolBinding, releaseSlot, type BindingTransport } from "../src/agentTools/binding";
import { isReadTool } from "../src/agentTools/catalog";
import { TOOL_ERROR_CODES, TOOL_ERROR_STATUS, type ToolErrorCode } from "../src/agentTools/errors";
import { revisionMatches } from "../src/agentTools/revision";
import { createApp } from "../worker/app";
import { accessAuth } from "../worker/auth/access";
import { deployedToolsOptions } from "../worker/auth/deployedTools";
import { localIdentity } from "../worker/auth/localIdentity";
import { BindBody, VerifyBody } from "../worker/tools";
import { toolsHarness, APP_SLUG, type Harness } from "./fixtures/toolsHarness";

/**
 * §10.5: shared wire fixtures for agentaab's #1477 parser tests. Every file is generated here from the real handlers
 * and compared with the checked-in copy. Regenerate with `UPDATE_FIXTURES=1 pnpm vitest run tests/agentToolsFixtures.test.ts`.
 */
const DIR = join(import.meta.dirname, "..", "capability", "fixtures", "run-tool-binding.v1");
const UPDATE = process.env.UPDATE_FIXTURES === "1";
const ORIGIN = "https://explorer.example";

const generated = new Map<string, unknown>();
const revisionIds = new Set<string>();

function norm(v: unknown): unknown {
  if (typeof v === "string") {
    // `content[0].text` of an MCP result is JSON: normalize inside it, so volatile fields there are placeholders too.
    if (v.startsWith("{") && v.endsWith("}")) {
      try {
        return JSON.stringify(norm(JSON.parse(v)));
      } catch {
        /* plain text */
      }
    }
    let s = v
      .replace(/egt_[A-Za-z0-9_-]{20,}/g, "<token>")
      .replace(/egb_[A-Za-z0-9_-]{20,}/g, "<bind_secret>")
      .replace(/grt_[A-Za-z0-9_-]{10,}/g, "<grant_id>")
      .replace(/\bcal_[0-9a-f]{32}\b/g, "<call_id>")
      .replace(/\bcrid_[A-Za-z0-9_]+/g, "<client_run_id>")
      .replace(/\brun_[A-Za-z0-9]{8,}/g, "<run_id>")
      .replace(/sha256:[0-9a-f]{64}/g, "<digest>")
      .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z\b/g, "<timestamp>");
    if (/^[0-9a-f]{64}$/.test(s)) s = "<hash>";
    for (const id of revisionIds) if (s === id) s = "<revision_id>";
    return s;
  }
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "trace" ? "<trace>" : norm(x)]));
  }
  return v;
}

function expectFixture(name: string, value: unknown) {
  const body = norm(JSON.parse(JSON.stringify(value)));
  generated.set(name, body);
  const file = join(DIR, name);
  if (UPDATE) {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  } else {
    expect(existsSync(file), `${name} is missing: run UPDATE_FIXTURES=1`).toBe(true);
    expect(body, name).toEqual(JSON.parse(readFileSync(file, "utf8")));
  }
}

interface Req { method: string; path: string; headers?: Record<string, string>; body?: unknown; raw?: string }
type Sender = (req: Req) => Promise<Response>;
const appSender = (app: { request: Harness["app"]["request"] }, env: Env): Sender => async (r) =>
  app.request(`http://localhost${r.path}`, { method: r.method, headers: { ...(r.body !== undefined || r.raw !== undefined ? { "content-type": "application/json" } : {}), ...r.headers }, body: r.raw ?? (r.body === undefined ? undefined : JSON.stringify(r.body)) }, env);
const sender = (hx: Harness): Sender => appSender(hx.app, hx.env);
const wire = (r: Req) => ({
  method: r.method,
  path: r.path,
  headers: Object.fromEntries(Object.entries(r.headers ?? {}).filter(([k]) => !k.startsWith("x-local-")).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, k === "authorization" ? "Bearer <token>" : v])),
  ...(r.body !== undefined ? { body: r.body } : {}),
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function capture(res: Response): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* 202 */
  }
  const headers: Record<string, string> = {};
  for (const k of ["content-type", "www-authenticate", "retry-after", "allow"]) if (res.headers.get(k)) headers[k] = res.headers.get(k)!;
  return { status: res.status, headers, body };
}
const placeOf = (c: { status: number; body: any }) => (c.status !== 200 ? "http" : c.body?.error ? "jsonrpc_error" : c.body?.result?.isError ? "tool_result" : "ok");

const rest = (token: string | null, name: string, args: unknown, headers: Record<string, string> = {}): Req => ({ method: "POST", path: `/api/v1/tools/${name}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: args });
const mcp = (token: string | null, name: string, args: unknown, headers: Record<string, string> = {}): Req => ({ method: "POST", path: "/mcp", headers: { accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
const restList = (token: string, headers: Record<string, string> = {}): Req => ({ method: "GET", path: "/api/v1/tools", headers: { authorization: `Bearer ${token}`, ...headers } });
const mcpList = (token: string, headers: Record<string, string> = {}): Req => ({ method: "POST", path: "/mcp", headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });

/** Where the MCP twin of each §7.1 code lives (§6.2). */
const MCP_PLACE: Record<ToolErrorCode, "http" | "tool_result" | "none"> = {
  AGENT_API_DISABLED: "http", AUTH_NOT_CONFIGURED: "http", TOKEN_MISSING: "http", TOKEN_INVALID: "http", TOKEN_LOCATION_INVALID: "http", GRANT_EXPIRED: "http", GRANT_REVOKED: "http",
  GRANT_NOT_BOUND: "http", GRANT_RUN_MISMATCH: "http", GRANT_PRINCIPAL_MISMATCH: "http", INPUT_TOO_LARGE: "http",
  GRANT_BINDING_PROOF_INVALID: "none", GRANT_BINDING_EXPIRED: "none", GRANT_ALREADY_BOUND: "none",
  WORKSPACE_FORBIDDEN: "tool_result", TOOL_NOT_GRANTED: "tool_result", REVISION_NOT_GRANTED: "tool_result", REVISION_MISMATCH: "tool_result", REVISION_UNAVAILABLE: "tool_result",
  GRANT_BUDGET_EXHAUSTED: "tool_result", INVALID_ARGS: "tool_result", CURSOR_INVALID: "tool_result", LIMIT_EXCEEDED: "tool_result", RESULT_TOO_LARGE: "tool_result",
  TOOL_NOT_AVAILABLE: "tool_result", PARALLEL_LIMIT: "tool_result", SEARCH_INDEX_UNAVAILABLE: "tool_result", CALL_TIMEOUT: "tool_result",
};

/** #1477 handling per §7.1's last column. `bindingFate` and `retry` are transcribed from that table, not computed by agentaab's code. */
const HANDLING: Record<ToolErrorCode, { bindingFate: string; retry: "none" | "one_bounded" }> = {
  AGENT_API_DISABLED: { bindingFate: "stop_fail_closed", retry: "none" }, AUTH_NOT_CONFIGURED: { bindingFate: "stop_fail_closed", retry: "none" },
  TOKEN_MISSING: { bindingFate: "poison", retry: "none" }, TOKEN_INVALID: { bindingFate: "poison", retry: "none" }, TOKEN_LOCATION_INVALID: { bindingFate: "poison", retry: "none" },
  GRANT_EXPIRED: { bindingFate: "poison_durable_may_rebind", retry: "none" }, GRANT_REVOKED: { bindingFate: "poison_durable_may_rebind", retry: "none" },
  GRANT_NOT_BOUND: { bindingFate: "poison_terminal", retry: "none" }, GRANT_RUN_MISMATCH: { bindingFate: "poison_terminal", retry: "none" }, GRANT_PRINCIPAL_MISMATCH: { bindingFate: "poison_terminal", retry: "none" },
  GRANT_BINDING_PROOF_INVALID: { bindingFate: "fail_before_turn_1", retry: "none" }, GRANT_BINDING_EXPIRED: { bindingFate: "fail_before_turn_1", retry: "none" }, GRANT_ALREADY_BOUND: { bindingFate: "fail_before_turn_1", retry: "none" },
  WORKSPACE_FORBIDDEN: { bindingFate: "poison_terminal", retry: "none" }, TOOL_NOT_GRANTED: { bindingFate: "poison", retry: "none" }, REVISION_NOT_GRANTED: { bindingFate: "poison", retry: "none" },
  REVISION_MISMATCH: { bindingFate: "terminal_never_head_fallback", retry: "none" }, REVISION_UNAVAILABLE: { bindingFate: "terminal_never_head_fallback", retry: "none" },
  GRANT_BUDGET_EXHAUSTED: { bindingFate: "poison_stop", retry: "none" },
  INVALID_ARGS: { bindingFate: "model_may_correct", retry: "none" }, CURSOR_INVALID: { bindingFate: "model_may_correct", retry: "none" }, LIMIT_EXCEEDED: { bindingFate: "model_may_correct", retry: "none" },
  INPUT_TOO_LARGE: { bindingFate: "model_may_correct", retry: "none" }, RESULT_TOO_LARGE: { bindingFate: "model_may_correct", retry: "none" },
  TOOL_NOT_AVAILABLE: { bindingFate: "typed_error_to_model", retry: "none" },
  PARALLEL_LIMIT: { bindingFate: "opaque_upstream_error", retry: "one_bounded" }, SEARCH_INDEX_UNAVAILABLE: { bindingFate: "opaque_upstream_error", retry: "one_bounded" },
  CALL_TIMEOUT: { bindingFate: "not_poisoning", retry: "one_bounded" },
};

interface Scenario { code: ToolErrorCode; send: Sender; rest: Req; mcp?: Req; restList?: Req; mcpList?: Req }

let h: Harness;
let hSmall: Harness;
let hSlow: Harness;
let hOff: Harness;
let hUnconfigured: Harness;
const scenarios: Scenario[] = [];

async function prebound(hx: Harness, opts: Parameters<Harness["mintAgentaab"]>[1] = {}) {
  const g = await hx.mintAgentaab("prebound", opts);
  return { g, headers: { ...g.headers, "x-agentaab-tool-call-id": "tc_0001" } as Record<string, string> };
}
const ARGS = { ids: ["hub"], evidencePerNode: 0 };

beforeAll(async () => {
  h = await toolsHarness();
  hSmall = await toolsHarness({ service: { perCallResponseBytes: 500 } });
  hSlow = await toolsHarness({ service: { duringCall: () => new Promise((r) => setTimeout(r, 40)) } });
  hOff = await toolsHarness();
  hOff.app = createApp(localIdentity());
  hUnconfigured = await toolsHarness();
  hUnconfigured.app = createApp(accessAuth(), { tools: deployedToolsOptions() });
  hUnconfigured.env = { DB: h.env.DB, AGENT_API_ENABLED: "1" } as unknown as Env;
  const s = sender(h);
  const add = (sc: Scenario) => void scenarios.push(sc);
  const probe = await h.mintLocal();
  revisionIds.add(probe.grant.revision.revisionId);

  add({ code: "AGENT_API_DISABLED", send: sender(hOff), rest: rest("egt_" + "a".repeat(40), "graph_get_nodes", ARGS), mcp: mcp("egt_" + "a".repeat(40), "graph_get_nodes", ARGS) });
  add({ code: "AUTH_NOT_CONFIGURED", send: sender(hUnconfigured), rest: rest("egt_" + "a".repeat(40), "graph_get_nodes", ARGS), mcp: mcp("egt_" + "a".repeat(40), "graph_get_nodes", ARGS) });
  add({ code: "TOKEN_MISSING", send: s, rest: rest(null, "graph_get_nodes", ARGS), mcp: mcp(null, "graph_get_nodes", ARGS) });
  add({ code: "TOKEN_INVALID", send: s, rest: rest("egt_" + "z".repeat(43), "graph_get_nodes", ARGS), mcp: mcp("egt_" + "z".repeat(43), "graph_get_nodes", ARGS) });
  const loc = await h.mintLocal();
  add({ code: "TOKEN_LOCATION_INVALID", send: s, rest: { ...rest(loc.token, "graph_get_nodes", ARGS), path: `/api/v1/tools/graph_get_nodes?token=${loc.token}` }, mcp: { ...mcp(loc.token, "graph_get_nodes", ARGS), path: `/mcp?token=${loc.token}` } });
  const rev = await h.mintLocal();
  await h.store.revoke(rev.grant.id);
  add({ code: "GRANT_REVOKED", send: s, rest: rest(rev.token, "graph_get_nodes", ARGS), mcp: mcp(rev.token, "graph_get_nodes", ARGS) });
  const unbound = await h.mintAgentaab("bind");
  const unboundHeaders = { ...unbound.headers, "x-agentaab-tool-call-id": "tc_0001" };
  add({ code: "GRANT_NOT_BOUND", send: s, rest: rest(unbound.minted.token, "graph_get_nodes", ARGS, unboundHeaders), mcp: mcp(unbound.minted.token, "graph_get_nodes", ARGS, unboundHeaders) });
  const p1 = await prebound(h);
  add({ code: "GRANT_RUN_MISMATCH", send: s, rest: rest(p1.g.minted.token, "graph_get_nodes", ARGS, { ...p1.headers, "x-agentaab-run-id": "run_other00000" }), mcp: mcp(p1.g.minted.token, "graph_get_nodes", ARGS, { ...p1.headers, "x-agentaab-run-id": "run_other00000" }) });
  add({ code: "GRANT_PRINCIPAL_MISMATCH", send: s, rest: rest(p1.g.minted.token, "graph_get_nodes", ARGS, { ...p1.headers, "x-agentaab-user-hash": "f".repeat(64) }), mcp: mcp(p1.g.minted.token, "graph_get_nodes", ARGS, { ...p1.headers, "x-agentaab-user-hash": "f".repeat(64) }) });
  // Bind protocol codes (REST grant routes only).
  const bindReq = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, over: Record<string, unknown> = {}): Req => ({
    method: "POST", path: `/api/v1/grants/${g.minted.grant.id}/bind`, headers: { ...g.headers, authorization: `Bearer ${g.minted.token}` },
    body: { run_id: g.runId, client_run_id: g.minted.grant.clientRunId, bind_secret: g.minted.bindSecret, app_slug: APP_SLUG, runtime_user_hash: g.userHash, ...over },
  });
  const wrongProof = await h.mintAgentaab("bind");
  add({ code: "GRANT_BINDING_PROOF_INVALID", send: s, rest: bindReq(wrongProof, { bind_secret: "egb_" + "w".repeat(43) }) });
  const done = await h.mintAgentaab("bind");
  expect((await s(bindReq(done))).status).toBe(200);
  add({ code: "GRANT_ALREADY_BOUND", send: s, rest: bindReq(done) });
  add({ code: "TOOL_NOT_GRANTED", send: s, rest: rest(loc.token, "graph_validate_patch", { operations: [] }), mcp: mcp(loc.token, "graph_validate_patch", { operations: [] }) });
  add({ code: "REVISION_NOT_GRANTED", send: s, rest: rest(loc.token, "graph_get_nodes", { ...ARGS, revision: { seq: loc.grant.revision.seq, revisionId: "other" } }), mcp: mcp(loc.token, "graph_get_nodes", { ...ARGS, revision: { seq: loc.grant.revision.seq, revisionId: "other" } }) });
  const mm = await h.mintLocal();
  h.db.db.prepare("UPDATE agent_tool_grants SET revision_id = 'reset' WHERE id = ?").run(mm.grant.id);
  add({ code: "REVISION_MISMATCH", send: s, rest: rest(mm.token, "graph_get_nodes", ARGS), mcp: mcp(mm.token, "graph_get_nodes", ARGS), restList: restList(mm.token), mcpList: mcpList(mm.token) });
  const un = await h.mintLocal();
  h.db.db.prepare("UPDATE agent_tool_grants SET revision_seq = 99999 WHERE id = ?").run(un.grant.id);
  add({ code: "REVISION_UNAVAILABLE", send: s, rest: rest(un.token, "graph_get_nodes", ARGS), mcp: mcp(un.token, "graph_get_nodes", ARGS), restList: restList(un.token), mcpList: mcpList(un.token) });
  const bud = await h.mintLocal(undefined, { limits: { maxCalls: 1 } });
  expect((await s(rest(bud.token, "graph_get_nodes", ARGS))).status).toBe(200);
  add({ code: "GRANT_BUDGET_EXHAUSTED", send: s, rest: rest(bud.token, "graph_get_nodes", ARGS), mcp: mcp(bud.token, "graph_get_nodes", ARGS) });
  add({ code: "INVALID_ARGS", send: s, rest: rest(loc.token, "graph_search", { query: "x", workspaceId: "ws-b" }), mcp: mcp(loc.token, "graph_search", { query: "x", workspaceId: "ws-b" }) });
  add({ code: "CURSOR_INVALID", send: s, rest: rest(loc.token, "graph_search", { query: "x", cursor: "garbage" }), mcp: mcp(loc.token, "graph_search", { query: "x", cursor: "garbage" }) });
  add({ code: "LIMIT_EXCEEDED", send: s, rest: rest(loc.token, "graph_search", { query: "x", limit: 101 }), mcp: mcp(loc.token, "graph_search", { query: "x", limit: 101 }) });
  add({ code: "INPUT_TOO_LARGE", send: s, rest: { ...rest(loc.token, "graph_get_nodes", ARGS), body: undefined, raw: JSON.stringify({ ids: ["x".repeat(20_000)] }) }, mcp: { ...mcp(loc.token, "graph_get_nodes", ARGS), body: undefined, raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "graph_get_nodes", arguments: { ids: ["x".repeat(20_000)] } } }) } });
  const small = await hSmall.mintLocal();
  add({ code: "RESULT_TOO_LARGE", send: sender(hSmall), rest: rest(small.token, "graph_get_nodes", ARGS), mcp: mcp(small.token, "graph_get_nodes", ARGS) });
  add({ code: "TOOL_NOT_AVAILABLE", send: s, rest: rest(loc.token, "graph_commit", {}), mcp: mcp(loc.token, "graph_commit", {}) });
  const par = await h.mintLocal(undefined, { limits: { maxParallelCalls: 1 } });
  await h.store.admit(par.grant, { callId: "cal_" + "0".repeat(32), toolCallId: null, caller: { kind: "user", principalId: par.grant.principalId }, transport: "rest", tool: "graph_get_nodes", argsDigest: "x", runId: null });
  add({ code: "PARALLEL_LIMIT", send: s, rest: rest(par.token, "graph_get_nodes", ARGS), mcp: mcp(par.token, "graph_get_nodes", ARGS) });
  const idx = await toolsHarness();
  idx.db.db.prepare("UPDATE graph_search_index_state SET status = 'building'").run();
  const ix = await idx.mintLocal();
  add({ code: "SEARCH_INDEX_UNAVAILABLE", send: sender(idx), rest: rest(ix.token, "graph_search", { query: "withdrawal" }), mcp: mcp(ix.token, "graph_search", { query: "withdrawal" }) });
  const slow = await hSlow.mintLocal(undefined, { limits: { maxCallMs: 1 } });
  add({ code: "CALL_TIMEOUT", send: sender(hSlow), rest: rest(slow.token, "graph_get_nodes", ARGS), mcp: mcp(slow.token, "graph_get_nodes", ARGS) });
  const hWf = await toolsHarness();
  const wf = await hWf.mintLocal();
  hWf.authorizer.members[Object.keys(hWf.authorizer.members)[0]!] = [];
  add({ code: "WORKSPACE_FORBIDDEN", send: sender(hWf), rest: rest(wf.token, "graph_get_nodes", ARGS), mcp: mcp(wf.token, "graph_get_nodes", ARGS), restList: restList(wf.token), mcpList: mcpList(wf.token) });
}, 180_000);

describe("§10.5 error fixtures: every §7.1 code in its §6.2 place", () => {
  it("covers every code", () => {
    expect(scenarios.map((x) => x.code).sort()).toEqual(expect.arrayContaining([...TOOL_ERROR_CODES].filter((c) => !["GRANT_EXPIRED", "GRANT_BINDING_EXPIRED"].includes(c)).sort()));
  });

  for (const code of TOOL_ERROR_CODES.filter((c) => !["GRANT_EXPIRED", "GRANT_BINDING_EXPIRED"].includes(c))) {
    it(code, async () => {
      const sc = scenarios.find((x) => x.code === code)!;
      expect(sc, code).toBeDefined();
      const restRes = await capture(await sc.send(sc.rest));
      expect([restRes.status, restRes.body.code], `REST ${code}`).toEqual([TOOL_ERROR_STATUS[code], code]);
      expect(Object.keys(restRes.body).every((k) => ["error", "code", "retryAfterSeconds"].includes(k))).toBe(true);
      expectFixture(`rest.error.${code}.json`, { code, request: wire(sc.rest), response: restRes });
      if (sc.restList) {
        const r = await capture(await sc.send(sc.restList));
        expect([r.status, r.body.code]).toEqual([TOOL_ERROR_STATUS[code], code]);
        expectFixture(`rest.discovery.error.${code}.json`, { code, request: wire(sc.restList), response: r });
      }
      const place = MCP_PLACE[code];
      if (place === "none") return;
      const m = await capture(await sc.send(sc.mcp!));
      expect(placeOf(m), `MCP ${code}`).toBe(place);
      if (place === "http") expect([m.status, m.body.code]).toEqual([TOOL_ERROR_STATUS[code], code]);
      else {
        expect(m.body.result.structuredContent.code).toBe(code);
        expect(JSON.parse(m.body.result.content[0].text)).toEqual(m.body.result.structuredContent);
        expect(m.body.result.content).toHaveLength(1);
        expect(JSON.stringify(m.body.result.structuredContent).length).toBeLessThan(1024);
        // Same code and the same message as the REST twin.
        expect(m.body.result.structuredContent.error).toBe(restRes.body.error);
      }
      expectFixture(`mcp.error.${code}.json`, { code, place, request: wire(sc.mcp!), response: m });
      if (sc.mcpList) {
        const l = await capture(await sc.send(sc.mcpList));
        expect([l.status, l.body.code]).toEqual([TOOL_ERROR_STATUS[code], code]);
        expectFixture(`mcp.discovery.error.${code}.json`, { code, place: "http", request: wire(sc.mcpList), response: l });
      }
    });
  }

  it("GRANT_EXPIRED and GRANT_BINDING_EXPIRED (clock-dependent)", async () => {
    const g = await toolsHarness();
    const s = sender(g);
    const exp = await g.mintLocal(undefined, { ttlSeconds: 1 });
    const bind = await g.mintAgentaab("bind");
    const bindReq: Req = { method: "POST", path: `/api/v1/grants/${bind.minted.grant.id}/bind`, headers: { ...bind.headers, authorization: `Bearer ${bind.minted.token}` }, body: { run_id: bind.runId, client_run_id: bind.minted.grant.clientRunId, bind_secret: bind.minted.bindSecret, app_slug: APP_SLUG, runtime_user_hash: bind.userHash } };
    g.clock.advance(61_000);
    for (const [code, req, mreq] of [["GRANT_EXPIRED", rest(exp.token, "graph_get_nodes", ARGS), mcp(exp.token, "graph_get_nodes", ARGS)], ["GRANT_BINDING_EXPIRED", bindReq, undefined]] as const) {
      const r = await capture(await s(req));
      expect([r.status, r.body.code]).toEqual([TOOL_ERROR_STATUS[code], code]);
      expectFixture(`rest.error.${code}.json`, { code, request: wire(req), response: r });
      if (mreq) {
        const m = await capture(await s(mreq));
        expect(placeOf(m)).toBe("http");
        expect([m.status, m.body.code]).toEqual([401, code]);
        expectFixture(`mcp.error.${code}.json`, { code, place: "http", request: wire(mreq), response: m });
      }
    }
  });

  it("MCP JSON-RPC errors (place 2)", async () => {
    const t = await h.mintLocal();
    const bad: Req = { method: "POST", path: "/mcp", headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${t.token}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: {} } } };
    const r = await capture(await sender(h)(bad));
    expect(placeOf(r)).toBe("jsonrpc_error");
    expect(r.body.error).toMatchObject({ code: -32602, data: { code: "INVALID_ARGS" } });
    expectFixture("mcp.error.INVALID_ARGS.jsonrpc.json", { code: "INVALID_ARGS", place: "jsonrpc_error", request: wire(bad), response: r });
    const unknown: Req = { ...bad, body: { jsonrpc: "2.0", id: 2, method: "resources/list" } };
    const u = await capture(await sender(h)(unknown));
    expect(u.body.error).toMatchObject({ code: -32601, data: { code: "INVALID_ARGS" } });
    expectFixture("mcp.error.method_not_found.jsonrpc.json", { place: "jsonrpc_error", request: wire(unknown), response: u });
  });
});

const BINDING_TOOLS = ["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence", "graph_validate_patch"] as const;

describe("§10.5 binding, bind, verify, read and validate fixtures", () => {
  it("binding entries for both modes and both transports, with the matching Release slot", async () => {
    const g = await toolsHarness();
    const tools = BINDING_TOOLS;
    const pre = await g.mintAgentaab("prebound", { tools: [...tools] });
    const exp = await g.mintAgentaab("bind", { tools: [...tools] });
    for (const [name, minted] of [["binding.prebound.json", pre.minted], ["binding.explicit.json", exp.minted]] as const) {
      const entries: Record<string, unknown> = {};
      const slots: Record<string, unknown> = {};
      for (const transport of ["mcp_streamable_http", "rest_v1"] as BindingTransport[]) {
        const entry = buildRunToolBinding(minted, { origin: ORIGIN, transport });
        expect(entry.tool_source).toBe(transport === "mcp_streamable_http" ? `${ORIGIN}/mcp` : `${ORIGIN}/api/v1/tools`);
        expect(entry.binding_proof.mode).toBe(name === "binding.prebound.json" ? "prebound_run_id" : "explicit_bind_proof");
        entries[transport] = entry;
        slots[transport] = releaseSlot(ORIGIN, transport, minted.grant.tools.filter(isReadTool));
      }
      revisionIds.add(minted.grant.revision.revisionId);
      expectFixture(name, { schema_version: "agentaab.run-tool-binding.v1", entries, release_slots: slots });
    }
  });

  it("bind and verify: request and receipt", async () => {
    const g = await toolsHarness();
    // Same tool set as binding.*.json: the example must be one self-consistent grant (agentaab refuses a
    // claimed tool the issuer's receipt does not certify: run_tool_scope_mismatch).
    const b = await g.mintAgentaab("bind", { tools: [...BINDING_TOOLS] });
    revisionIds.add(b.minted.grant.revision.revisionId);
    const bindReq: Req = { method: "POST", path: `/api/v1/grants/${b.minted.grant.id}/bind`, headers: { ...b.headers, authorization: `Bearer ${b.minted.token}` }, body: { run_id: b.runId, client_run_id: b.minted.grant.clientRunId, bind_secret: b.minted.bindSecret, app_slug: APP_SLUG, runtime_user_hash: b.userHash } };
    expect(() => BindBody.parse(bindReq.body)).not.toThrow();
    const bound = await capture(await sender(g)(bindReq));
    expect(bound.status).toBe(200);
    expect(bound.body).toMatchObject({ bound: true, audience: "explorer-tools/v1", allowed_tool_ids: expect.any(Array) });
    expectFixture("bind.request.json", wire(bindReq));
    expectFixture("bind.receipt.json", bound);
    const verifyReq: Req = { method: "POST", path: `/api/v1/grants/${b.minted.grant.id}/verify`, headers: { ...b.headers, authorization: `Bearer ${b.minted.token}` }, body: { run_id: b.runId, app_slug: APP_SLUG, runtime_user_hash: b.userHash } };
    expect(() => VerifyBody.parse(verifyReq.body)).not.toThrow();
    const verified = await capture(await sender(g)(verifyReq));
    expect(verified.body).toMatchObject({ verified: true });
    expect({ ...verified.body, verified: undefined, bound: undefined }).toEqual({ ...bound.body, verified: undefined, bound: undefined });
    for (const receipt of [bound.body, verified.body]) expect([...(receipt.allowed_tool_ids as string[])].sort()).toEqual([...BINDING_TOOLS].sort());
    const entry = buildRunToolBinding(b.minted, { origin: ORIGIN, transport: "rest_v1" });
    expect([...entry.allowed_tool_ids].sort()).toEqual([...(bound.body.allowed_tool_ids as string[])].sort());
    expectFixture("verify.request.json", wire(verifyReq));
    expectFixture("verify.receipt.json", verified);
  });

  it("successful read and validate responses over REST and MCP, with the two-key revision", async () => {
    const g = await toolsHarness();
    const { token, grant } = await g.mintLocal(["graph_get_nodes", "graph_validate_patch"]);
    revisionIds.add(grant.revision.revisionId);
    const s = sender(g);
    const hdr = {};
    const validate = { operations: [{ opId: "s", kind: "set_status", nodeId: "hub", status: "parked" }] };
    for (const [file, req] of [
      ["rest.read.ok.json", rest(token, "graph_get_nodes", ARGS)], ["mcp.read.ok.json", mcp(token, "graph_get_nodes", ARGS)],
      ["rest.validate.ok.json", rest(token, "graph_validate_patch", validate)], ["mcp.validate.ok.json", mcp(token, "graph_validate_patch", validate)],
    ] as const) {
      const res = await capture(await s({ ...req, headers: { ...req.headers, ...hdr } }));
      expect(res.status).toBe(200);
      const out = file.startsWith("mcp") ? res.body.result.structuredContent : res.body;
      const rev = out.revision ?? out.baseRevision;
      expect(revisionMatches(grant.revision, rev)).toBe(true);
      if (file.includes("read")) expect(out.retrieval).toMatchObject({ resolvedFrom: "pinned" });
      expectFixture(file, { request: wire({ ...req, headers: { ...req.headers, ...hdr } }), response: res });
    }
  });

  it("revision.mismatch.json: the comparison rule rejects each negative case", async () => {
    const pin = { seq: 7, revisionId: "rev-abc" };
    const cases = [
      { name: "extra key createdAt", revision: { seq: 7, revisionId: "rev-abc", createdAt: "2026-12-10T00:00:00.000Z" } },
      { name: "missing revisionId", revision: { seq: 7 } },
      { name: "missing seq", revision: { revisionId: "rev-abc" } },
      { name: "string seq", revision: { seq: "7", revisionId: "rev-abc" } },
      { name: "different seq", revision: { seq: 8, revisionId: "rev-abc" } },
      { name: "different revisionId", revision: { seq: 7, revisionId: "rev-xyz" } },
      { name: "fractional seq", revision: { seq: 7.5, revisionId: "rev-abc" } },
      { name: "null", revision: null },
      { name: "array", revision: [7, "rev-abc"] },
    ];
    for (const c of cases) expect(revisionMatches(pin, c.revision), c.name).toBe(false);
    expect(revisionMatches(pin, { revisionId: "rev-abc", seq: 7 })).toBe(true);
    expectFixture("revision.mismatch.json", { pinned: pin, accepted: [{ seq: 7, revisionId: "rev-abc" }], rejected: cases });
  });

  it("classifier.expected.json: place, status and #1477 handling for every fixture error", async () => {
    const rows: unknown[] = [];
    for (const code of TOOL_ERROR_CODES) {
      const rf = generated.get(`rest.error.${code}.json`) as any;
      const mf = generated.get(`mcp.error.${code}.json`) as any;
      expect(rf, `rest.error.${code}.json`).toBeDefined();
      rows.push({
        code,
        rest: { fixture: `rest.error.${code}.json`, place: "http", status: rf.response.status, ...HANDLING[code] },
        mcp: mf ? { fixture: `mcp.error.${code}.json`, place: mf.place, status: mf.response.status, ...HANDLING[code] } : { place: "not_applicable", reason: "grant protocol route, no MCP twin" },
      });
    }
    const timeout = rows.find((r: any) => r.code === "CALL_TIMEOUT") as any;
    timeout.rest.agentaabInternal = "run_tool_transport_failed";
    timeout.mcp.agentaabInternal = "run_tool_upstream_error";
    timeout.mcp.retry = "none";
    expectFixture("classifier.expected.json", {
      source: "docs/spec-graph-tool-api-mcp.md §7.1 (the 'agentaab handling' column) and §6.2",
      note: "bindingFate and retry are transcribed from the agreed §7.1 table. Only CALL_TIMEOUT names #1477's internal codes there; the other internal codes are for agentaab's parser tests to fill in. Explorer's tests assert place, status and code.",
      discovery: "tools/list and GET /api/v1/tools failures are non-2xx { error, code } bodies (rest.discovery.error.*, mcp.discovery.error.*)",
      errors: rows,
    });
  });

  it("the checked-in directory has no stale or unexpected file", () => {
    if (UPDATE) return;
    const onDisk = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
    expect(onDisk).toEqual([...generated.keys()].sort());
  });
});
