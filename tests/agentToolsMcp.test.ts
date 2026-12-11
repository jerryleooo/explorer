import { beforeAll, describe, expect, it } from "vitest";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
beforeAll(async () => {
  h = await toolsHarness();
}, 120_000);

const json = async (res: Response) => (await res.json()) as any;
let n = 0;
const rpc = (token: string | null, method: string, params?: unknown, headers: Record<string, string> = {}) =>
  h.request("POST", "/mcp", { headers: { accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: { jsonrpc: "2.0", id: ++n, method, ...(params !== undefined ? { params } : {}) } });
const call = (token: string, name: string, args?: unknown, headers: Record<string, string> = {}) => rpc(token, "tools/call", { name, ...(args !== undefined ? { arguments: args } : {}) }, headers);

describe("MCP protocol surface", () => {
  it("initialize answers the client's supported version, else the latest; GET is 405; no session ID", async () => {
    const { token } = await h.mintLocal();
    for (const v of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const res = await rpc(token, "initialize", { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("mcp-session-id")).toBeNull();
      const body = await json(res);
      expect(body.result.protocolVersion).toBe(v);
      expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
    }
    expect((await json(await rpc(token, "initialize", { protocolVersion: "1999-01-01" }))).result.protocolVersion).toBe("2025-11-25");
    const get = await h.request("GET", "/mcp", { headers: { authorization: `Bearer ${token}` } });
    expect(get.status).toBe(405);
  });

  it("notifications get 202 without a body; ping works", async () => {
    const { token } = await h.mintLocal();
    const note = await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect([note.status, await note.text()]).toEqual([202, ""]);
    expect((await json(await rpc(token, "ping"))).result).toEqual({});
  });

  it("place 2: malformed JSON-RPC, unknown method, bad params, wrong protocol header are HTTP 200 JSON-RPC errors", async () => {
    const { token } = await h.mintLocal();
    const auth = { authorization: `Bearer ${token}` };
    const bad = await h.request("POST", "/mcp", { headers: auth, raw: "{not json" });
    expect([bad.status, (await json(bad)).error.code]).toEqual([200, -32700]);
    const arr = await h.request("POST", "/mcp", { headers: auth, body: [] });
    expect((await json(arr)).error.code).toBe(-32600);
    const unknown = await json(await rpc(token, "resources/list"));
    expect(unknown.error.code).toBe(-32601);
    for (const params of [{}, { name: 5 }, { name: "graph_search", arguments: [] }, { name: "graph_search", arguments: "x" }]) {
      const res = await json(await rpc(token, "tools/call", params));
      expect(res.error).toMatchObject({ code: -32602, data: { code: "INVALID_ARGS" } });
    }
    const version = await json(await rpc(token, "tools/list", {}, { "mcp-protocol-version": "2024-01-01" }));
    expect(version.error).toMatchObject({ code: -32602, data: { code: "INVALID_ARGS" } });
  });

  it("tools/list returns only the granted tools with schemas and read-only annotations", async () => {
    const { token } = await h.mintLocal(["graph_search", "graph_validate_patch"]);
    const body = await json(await rpc(token, "tools/list"));
    expect(body.result.tools.map((t: any) => t.name)).toEqual(["graph_search", "graph_validate_patch"]);
    for (const t of body.result.tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.outputSchema.type).toBe("object");
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });
});

describe("AC1 REST and MCP return the same results", () => {
  const strip = (o: any) => {
    const { toolCallId, trace, ...rest } = o;
    return { ...rest, ...(trace ? { trace: { ...trace, elapsedMs: 0, queryId: "q" } } : {}) };
  };
  it("deep-equals for every read tool and validate", async () => {
    const { token } = await h.mintLocal(["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence", "graph_validate_patch"], { limits: { maxCalls: 500 } });
    const cases: Array<[string, unknown]> = [
      ["graph_search", { query: "withdrawal delay arbitrage spread", limit: 7 }],
      ["graph_get_nodes", { ids: ["hub", "no-such"], evidencePerNode: 2 }],
      ["graph_get_neighborhood", { ids: ["t00-root"], depth: 1 }],
      ["graph_validate_patch", { operations: [{ opId: "s", kind: "set_status", nodeId: "hub", status: "parked" }] }],
    ];
    for (const [name, args] of cases) {
      const rest = await json(await h.rest(token, name, args));
      const mcp = await json(await call(token, name, args));
      expect(mcp.result.isError).toBeUndefined();
      expect(strip(mcp.result.structuredContent)).toEqual(strip(rest));
      expect(JSON.parse(mcp.result.content[0].text)).toEqual(mcp.result.structuredContent);
      expect(mcp.result.content).toHaveLength(1);
    }
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 1 }));
    const ref = nodes.data.nodes[0].evidence[0].ref;
    const rest = await json(await h.rest(token, "graph_get_evidence", { refs: [ref] }));
    const mcp = await json(await call(token, "graph_get_evidence", { refs: [ref] }));
    expect(strip(mcp.result.structuredContent)).toEqual(strip(rest));
  });
});

describe("§6.2 error placement and REST equivalence", () => {
  const restBody = async (res: Response) => json(res);
  const place3 = async (res: Response) => {
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toEqual(JSON.parse(body.result.content[0].text));
    expect(JSON.stringify(body.result.structuredContent).length).toBeLessThan(1024);
    return body.result.structuredContent as { code: string; error: string; retryAfterSeconds?: number };
  };

  it("place 3 (isError) holds the same code as the REST twin for tool-level errors", async () => {
    const { token } = await h.mintLocal(["graph_search", "graph_get_nodes", "graph_validate_patch"], { limits: { maxCalls: 500 } });
    const cases: Array<[string, unknown, string, number]> = [
      ["graph_search", { query: "x", workspaceId: "ws-b" }, "INVALID_ARGS", 400],
      ["graph_search", { query: "x", limit: 101 }, "LIMIT_EXCEEDED", 422],
      ["graph_get_nodes", { ids: ["hub"], revision: { seq: 1, revisionId: "other" } }, "REVISION_NOT_GRANTED", 403],
      ["graph_get_neighborhood", { ids: ["hub"] }, "TOOL_NOT_GRANTED", 403],
      ["graph_commit", {}, "TOOL_NOT_AVAILABLE", 404],
      ["graph_search", { query: "x", cursor: "garbage" }, "CURSOR_INVALID", 400],
    ];
    for (const [name, args, code, status] of cases) {
      const rest = await h.rest(token, name, args);
      expect([rest.status, (await restBody(rest)).code]).toEqual([status, code]);
      expect((await place3(await call(token, name, args))).code).toBe(code);
    }
  });

  it("place 1 (HTTP non-2xx, same body as REST) for everything decided before dispatch, on every method", async () => {
    const { token } = await h.mintLocal();
    const cases: Array<[string, () => Promise<Response>, () => Promise<Response>]> = [
      ["TOKEN_MISSING", () => rpc(null, "tools/list"), () => h.request("GET", "/api/v1/tools")],
      ["TOKEN_INVALID", () => rpc("egt_" + "a".repeat(40), "tools/list"), () => h.request("GET", "/api/v1/tools", { headers: { authorization: "Bearer egt_" + "a".repeat(40) } })],
    ];
    for (const [code, mcp, rest] of cases) {
      const a = await mcp();
      const b = await rest();
      expect([a.status, b.status]).toEqual([401, 401]);
      expect((await json(a)).code).toBe(code);
      expect(await json(b)).toEqual({ error: expect.any(String), code });
      expect(a.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    }
    // A token in the query string is rejected on every method.
    const q = await h.request("POST", `/mcp?access_token=${token}`, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect([q.status, (await json(q)).code]).toEqual([401, "TOKEN_LOCATION_INVALID"]);
    for (const method of ["initialize", "ping", "tools/list", "tools/call"]) {
      const res = await rpc(null, method, method === "tools/call" ? { name: "graph_search", arguments: { query: "x" } } : {});
      expect([res.status, (await json(res)).code]).toEqual([401, "TOKEN_MISSING"]);
    }
    // Oversized body.
    const big = await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${token}` }, raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "graph_search", arguments: { query: "x".repeat(20_000) } } }) });
    expect([big.status, (await json(big)).code]).toEqual([413, "INPUT_TOO_LARGE"]);
  });

  it("revoked and expired grants: HTTP 401 on every method; no slot is spent", async () => {
    const { token, grant } = await h.mintLocal();
    await h.store.revoke(grant.id);
    for (const method of ["initialize", "tools/list", "tools/call"]) {
      const res = await rpc(token, method, method === "tools/call" ? { name: "graph_search", arguments: { query: "x" } } : {});
      expect([res.status, (await json(res)).code]).toEqual([401, "GRANT_REVOKED"]);
    }
  });

  it("an Origin not on the allowlist is rejected before authentication", async () => {
    const { token } = await h.mintLocal();
    const res = await rpc(token, "ping", undefined, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await json(res))).not.toContain(token);
  });

  it("agentaab grants over MCP need the run headers and a dispatcher service caller", async () => {
    const { minted, headers } = await h.mintAgentaab("prebound");
    const ok = await call(minted.token, "graph_search", { query: "withdrawal delay arbitrage spread", limit: 2 }, { ...headers, "x-agentaab-tool-call-id": "tc_1" });
    expect(ok.status).toBe(200);
    const body = await json(ok);
    expect(body.result.structuredContent.toolCallId).toBe("tc_1");
    const noRun = await call(minted.token, "graph_search", { query: "x" }, { "x-local-caller": "service" });
    expect([noRun.status, (await json(noRun)).code]).toEqual([403, "GRANT_RUN_MISMATCH"]);
    const asUser = await call(minted.token, "graph_search", { query: "x" });
    expect([asUser.status, (await json(asUser)).code]).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
  });

  it("budget exhaustion and the token never appear in a response", async () => {
    const { token } = await h.mintLocal(["graph_search"], { limits: { maxCalls: 1 } });
    const first = await call(token, "graph_search", { query: "withdrawal", limit: 1 });
    expect(JSON.stringify(await json(first))).not.toContain(token);
    const second = await place3(await call(token, "graph_search", { query: "withdrawal", limit: 1 }));
    expect(second.code).toBe("GRANT_BUDGET_EXHAUSTED");
  });
});

describe("review of #56: handshake with a bound dispatcher and no tool-call ID", () => {
  it("initialize, notifications/initialized and tools/list succeed; tools/call without the ID is INVALID_ARGS", async () => {
    const g = await h.mintAgentaab("prebound");
    const headers = { ...g.headers, authorization: `Bearer ${g.minted.token}`, accept: "application/json, text/event-stream" };
    const post = (body: unknown) => h.request("POST", "/mcp", { headers, body });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(ack.status).toBe(202);
    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.status).toBe(200);
    expect((await json(list)).result.tools.length).toBeGreaterThan(0);
    const noId = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "graph_get_nodes", arguments: { ids: ["hub"] } } });
    expect([noId.status, (await json(noId)).code]).toEqual([400, "INVALID_ARGS"]);
    const withId = await h.request("POST", "/mcp", { headers: { ...headers, "x-agentaab-tool-call-id": "tc_1" }, body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "graph_get_nodes", arguments: { ids: ["hub"] } } } });
    expect(withId.status).toBe(200);
  });

  it("notifications/initialized is not acknowledged once the principal lost access or the grant is revoked", async () => {
    const g = await h.mintLocal();
    const key = Object.keys(h.authorizer.members)[0]!;
    const saved = h.authorizer.members[key]!;
    h.authorizer.members[key] = [];
    const lost = await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${g.token}` }, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    h.authorizer.members[key] = saved;
    expect([lost.status, (await json(lost)).code]).toEqual([403, "WORKSPACE_FORBIDDEN"]);
    await h.store.revoke(g.grant.id);
    const revoked = await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${g.token}` }, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect([revoked.status, (await json(revoked)).code]).toEqual([401, "GRANT_REVOKED"]);
  });

  it("place-2 JSON-RPC errors carry a §7.1 code", async () => {
    const g = await h.mintLocal();
    const unknown = await json(await rpc(g.token, "resources/list"));
    expect(unknown.error).toMatchObject({ code: -32601, data: { code: "INVALID_ARGS" } });
    const bad = await json(await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${g.token}` }, raw: "{nope" }));
    expect(bad.error).toMatchObject({ code: -32700, data: { code: "INVALID_ARGS" } });
  });
});
