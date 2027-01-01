/** #110 slice C2: the capture MCP endpoint (docs/spec-capture-persistent-connection.md §6, AC-C6..C9 and C7). */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { afterAll, describe, expect, it } from "vitest";
import { s256 } from "../src/capture/connect/pkce";
import { CAPTURE_TOOL_SCHEMA_MAX_BYTES, captureTool, captureToolInputSchema } from "../src/capture/connect/toolSchema";
import { EXCERPT_SPEAKERS, ITEM_KINDS, ITEM_ORIGINS } from "../src/capture/schema";
import { validateCapture } from "../src/capture/validate";
import { EDGE_TYPES, NODE_STATUSES } from "../src/domain/types";
import { createApp } from "../worker/app";
import { localIdentity } from "../worker/auth/localIdentity";
import { LOCAL_USER, localToolsOptions, membershipAuthorizer } from "../worker/auth/localTools";
import { D1Shim } from "./d1Shim";

const ORIGIN = "http://localhost";
const RESOURCE_PATH = "/capture-api/v1/mcp";
const REDIRECT = "http://localhost:33418/callback";
const VERIFIER = "v".repeat(64);
const HUMAN = { origin: ORIGIN, "x-explorer-intent": "capture-connect", "sec-fetch-site": "same-origin" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const fixture = (name: string) => readFileSync(join(process.cwd(), "tests/fixtures/capture", name), "utf8");
const minimal = () => JSON.parse(fixture("minimal.json")) as Record<string, any>;
/** A distinct memory: its own key and content. */
const memory = (n: number) => ({ ...minimal(), clientCaptureId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, title: `Memory ${n}` });

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

/** `databaseClock: "real"` leaves SQLite's own clock in place; by default it follows the test's, so a test can move both. */
async function harness({ databaseClock = "test", start = Date.parse("2026-12-11T10:00:00.000Z") }: { databaseClock?: "test" | "real"; start?: number } = {}) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  let t = start;
  /** How far the database's clock is behind the Worker's. */
  const clock = { lagMs: 0 };
  const now = () => new Date(t);
  if (databaseClock === "test") {
    shim.sqlite.function("strftime", { varargs: true }, (format, time, modifier) => {
      const offset = modifier === undefined ? 0 : /^(-?\d+) seconds$/.exec(String(modifier))?.[1];
      if (format !== "%Y-%m-%dT%H:%M:%fZ" || time !== "now" || offset === undefined) throw new Error("unexpected strftime call");
      return new Date(t - clock.lagMs + Number(offset) * 1000).toISOString();
    });
  }
  const advance = (ms: number) => void (t += ms);
  const switches = { connect: true };
  const authorizer = membershipAuthorizer({ [LOCAL_USER.principalId]: ["default"] });
  const app = createApp(localIdentity(), {
    tools: localToolsOptions(),
    capture: { enabled: () => true, connectEnabled: () => switches.connect, authorizer: () => authorizer, now },
  });
  /** A real HTTP listener in front of the Worker's `fetch`, as the SDK client speaks actual HTTP. */
  const requests: Array<{ method: string; path: string; status: number }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = chunks.length && req.method !== "GET" ? Buffer.concat(chunks) : undefined;
    const out = await app.request(`${ORIGIN}${req.url}`, { method: req.method, headers, body }, env);
    requests.push({ method: req.method!, path: req.url!, status: out.status });
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}${RESOURCE_PATH}`);

  const request = (method: string, path: string, body?: string, headers: Record<string, string> = {}) => app.request(`${ORIGIN}${path}`, { method, headers, body }, env);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await request(method, path, body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), body === undefined ? headers : { "content-type": "application/json", ...headers });
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
  };
  const form = (fields: Record<string, string>) => call("POST", "/capture-api/v1/oauth/token", new URLSearchParams(fields).toString(), { "content-type": "application/x-www-form-urlencoded" });
  const count = (sql: string, ...p: unknown[]) => (shim.sqlite.prepare(sql).get(...(p as never[])) as { n: number }).n;

  async function connect(label = "Laptop") {
    const client = (await call("POST", "/capture-api/v1/oauth/register", { client_name: "Claude Code (explorer-capture)", redirect_uris: [REDIRECT] })).body.client_id as string;
    const resource = `${ORIGIN}${RESOURCE_PATH}`;
    const approved = await call("POST", "/api/capture/connect/approve", { client_id: client, redirect_uri: REDIRECT, response_type: "code", state: "s", code_challenge: await s256(VERIFIER), code_challenge_method: "S256", resource, label }, HUMAN);
    const code = new URL(approved.body.redirectTo).searchParams.get("code")!;
    const tokens = (await form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client, code_verifier: VERIFIER, resource })).body;
    const self = {
      access: tokens.access_token as string,
      refreshToken: tokens.refresh_token as string,
      id: (shim.sqlite.prepare("SELECT id FROM capture_connections ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id,
      async refresh() {
        const next = (await form({ grant_type: "refresh_token", refresh_token: self.refreshToken, client_id: client, resource })).body;
        self.access = next.access_token;
        self.refreshToken = next.refresh_token;
      },
      bearer: () => ({ authorization: `Bearer ${self.access}` }),
    };
    return self;
  }

  async function sdk(token: string) {
    const client = new Client({ name: "claude-code", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  }
  const upload = async (client: Client, value: unknown) => {
    const res = await client.callTool({ name: "capture_upload", arguments: { memory: value } });
    expect(JSON.parse((res.content as any)[0].text)).toEqual(res.structuredContent);
    return { isError: res.isError === true, body: res.structuredContent as any };
  };
  let rpcId = 0;
  const rpc = (token: string | null, method: string, params?: unknown, headers: Record<string, string> = {}) =>
    call("POST", RESOURCE_PATH, { jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined ? { params } : {}) }, { accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers });
  return { shim, env, app, url, requests, request, call, rpc, count, connect, sdk, upload, advance, clock, switches, authorizer };
}

describe("AC-C6 upload through the real MCP SDK client", () => {
  it("receives one pending proposal; the accepted graph and head do not move", async () => {
    const h = await harness();
    await h.call("GET", "/api/revisions/head");
    const oracle = () => ({
      revisions: h.count("SELECT count(*) n FROM graph_revisions"),
      accepted: h.count("SELECT count(*) n FROM nodes WHERE proposal_id IS NULL"),
      lastSeen: h.count("SELECT COALESCE((SELECT revision_seq FROM graph_cursors WHERE name = 'last_seen'), 0) n"),
    });
    const before = oracle();
    const c = await h.connect("Work laptop");
    const client = await h.sdk(c.access);
    expect(client.getServerVersion()?.name).toBe("explorer-capture");
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: "capture_upload",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { "anthropic/requiresUserInteraction": true },
    });
    expect(tools[0]!.description!.slice(0, 60)).toMatch(/Explorer memory .*review/);

    const res = await h.upload(client, minimal());
    expect(res.isError).toBe(false);
    expect(res.body).toEqual({ receiptId: expect.any(String), captureId: expect.any(String), status: "received", inMap: false, duplicate: false, reviewUrl: `${ORIGIN}/?intent=capture&capture=${res.body.captureId}` });
    expect(h.count("SELECT count(*) n FROM proposals WHERE status = 'open'")).toBe(1);
    expect(oracle()).toEqual(before);
    expect(h.shim.sqlite.prepare("SELECT grant_key FROM capture_receipts").get()).toEqual({ grant_key: c.id });
    expect((await h.call("GET", "/api/capture/connections")).body.connections[0]).toMatchObject({ lastUploadAt: "2026-12-11T10:00:00.000Z", uploadsLast24h: 1 });
    const audit = h.shim.sqlite.prepare("SELECT transport, status FROM agent_tool_audit WHERE tool = 'capture_upload'").all();
    expect(audit).toEqual([{ transport: "mcp", status: "ok" }]);
    await client.ping();
    await client.close();
    // Last: this route runs on the real clock, so its lazy purge would drop the grants of this test's frozen date.
    expect((await h.call("GET", "/api/capture/captures")).body.captures[0].receipts[0]).toMatchObject({ grant: "agent", connectionLabel: "Work laptop" });
  });

  it("answers Claude Code's server/discover probe with a JSON-RPC error over HTTP 200, then initializes", async () => {
    const h = await harness();
    const c = await h.connect();
    const probe = await h.rpc(c.access, "server/discover", {}, { "mcp-protocol-version": "2026-07-28" });
    expect(probe.status).toBe(200);
    expect(probe.body.error.code).toBe(-32602);
    expect(probe.body.id).toEqual(expect.any(Number));
    expect((await h.rpc(c.access, "server/discover")).body.error.code).toBe(-32601);
    const init = await h.rpc(c.access, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.330" } });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "explorer-capture" } });
    const note = await h.request("POST", RESOURCE_PATH, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), c.bearer());
    expect([note.status, await note.text()]).toEqual([202, ""]);
    expect((await h.rpc(c.access, "tools/list")).body.result.tools).toHaveLength(1);
  });
});

describe("AC-C7 transport and route matrix", () => {
  it("a missing or dead token is 401 with the challenge, checked before the body", async () => {
    const h = await harness();
    const c = await h.connect();
    const challenge = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/capture-api/v1/mcp", scope="capture:upload"`;
    const none = await h.rpc(null, "tools/list");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(challenge);
    for (const token of ["egt_" + "a".repeat(43), "nonsense"]) {
      const bad = await h.rpc(token, "tools/list");
      expect(bad.status).toBe(401);
      expect(bad.headers.get("www-authenticate")).toBe(`${challenge}, error="invalid_token"`);
    }
    // A token anywhere but the Authorization header is refused, still as 401.
    expect((await h.call("POST", `${RESOURCE_PATH}?access_token=${c.access}`, {}, c.bearer())).status).toBe(401);
    // Unauthenticated and oversized: the answer is about the bearer, not the body.
    expect((await h.request("POST", RESOURCE_PATH, "x".repeat(400 * 1024))).status).toBe(401);
    h.advance(HOUR);
    expect((await h.rpc(c.access, "ping")).status).toBe(401);
    await c.refresh();
    expect((await h.rpc(c.access, "ping")).status).toBe(200);
    h.authorizer.members[LOCAL_USER.principalId] = [];
    expect((await h.rpc(c.access, "ping")).status).toBe(401);
  });

  it("refuses any Origin, other methods and both switches off, and never reads an Access assertion", async () => {
    const h = await harness();
    const c = await h.connect();
    for (const origin of [ORIGIN, "https://evil.example", "null"]) {
      const res = await h.rpc(c.access, "tools/list", undefined, { origin });
      expect(res.status, origin).toBe(403);
      expect(res.body.code).toBe("ORIGIN_NOT_ALLOWED");
    }
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await h.request(method, RESOURCE_PATH, undefined, c.bearer());
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect((await h.rpc(null, "tools/list", undefined, { "cf-access-jwt-assertion": "a.b.c" })).status).toBe(401);
    const insecure = await h.app.request(`http://explorer.example${RESOURCE_PATH}`, { method: "POST", headers: c.bearer(), body: "{}" }, h.env);
    expect(insecure.status).toBe(403);
    h.switches.connect = false;
    const off = await h.rpc(c.access, "tools/list");
    expect(off.status).toBe(503);
    expect(off.body.code).toBe("CAPTURE_DISABLED");
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
  });

  it("device and read grants are refused on the MCP route, and nothing is written", async () => {
    const h = await harness();
    await h.call("GET", "/api/revisions/head");
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex" } });
    const id = (await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).body.request.id;
    await h.call("POST", `/api/capture/device/${id}/approve`, { userCode: start.body.userCode }, { ...HUMAN, "x-explorer-intent": "capture-device" });
    h.advance(6_000);
    const device = (await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.accessToken as string;
    const read = (await h.call("POST", "/api/v1/grants", { tools: ["graph_search"] })).body.token as string;
    for (const token of [device, read]) {
      const res = await h.rpc(token, "tools/call", { name: "capture_upload", arguments: { memory: minimal() } });
      expect(res.status).toBe(401);
    }
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
  });

  it("protocol errors, other tools and extra arguments", async () => {
    const h = await harness();
    const c = await h.connect();
    const raw = async (body: string) => (await h.request("POST", RESOURCE_PATH, body, c.bearer())).json() as Promise<any>;
    expect((await raw("{nope")).error.code).toBe(-32700);
    expect((await raw("[]")).error.code).toBe(-32600);
    expect((await h.rpc(c.access, "resources/list")).body.error.code).toBe(-32601);
    expect((await h.rpc(c.access, "tools/call", { name: 5 })).body.error.code).toBe(-32602);
    expect((await h.rpc(c.access, "tools/call", { name: "graph_search", arguments: {} })).body.result.structuredContent.code).toBe("TOOL_NOT_AVAILABLE");
    for (const args of [{}, { memory: "text" }, { memory: minimal(), workspaceId: "other" }, { memory: { ...minimal(), workspaceId: "other" } }]) {
      const res = (await h.rpc(c.access, "tools/call", { name: "capture_upload", arguments: args })).body.result;
      expect(res.isError).toBe(true);
      expect(res.structuredContent.code).toBe("SCHEMA_INVALID");
    }
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
    const big = await h.request("POST", RESOURCE_PATH, "x".repeat(261 * 1024), c.bearer());
    expect(big.status).toBe(413);
    expect(((await big.json()) as any).code).toBe("INPUT_TOO_LARGE");
  });
});

describe("AC-C8 replay, rejections and limits", () => {
  it("a retry after a token refresh is a replay with no debit; the same id with another body is refused", async () => {
    const h = await harness();
    const c = await h.connect();
    const first = await h.upload(await h.sdk(c.access), minimal());
    await c.refresh();
    const client = await h.sdk(c.access);
    const again = await h.upload(client, minimal());
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect(h.count("SELECT sum(calls_used) n FROM agent_tool_grants")).toBe(1);
    const other = await h.upload(client, { ...minimal(), title: "Something else" });
    expect(other).toMatchObject({ isError: true, body: { code: "IDEMPOTENCY_KEY_REUSED" } });
    expect(h.count("SELECT count(*) n FROM capture_receipts")).toBe(1);
  });

  it("a planted secret and an oversized memory are refused with paths only", async () => {
    const h = await harness();
    const c = await h.connect();
    const client = await h.sdk(c.access);
    const leaky = minimal();
    leaky.items[0].body = "use ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" + " here";
    const secret = await h.upload(client, leaky);
    expect(secret).toMatchObject({ isError: true, body: { code: "POSSIBLE_SECRET", details: [{ path: "items[0].body" }] } });
    expect(JSON.stringify(secret.body)).not.toContain("ghp_");
    const big = { ...minimal(), markdown: "word ".repeat(53_000) };
    expect(await h.upload(client, big)).toMatchObject({ isError: true, body: { code: "INPUT_TOO_LARGE" } });
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
    expect(h.count("SELECT sum(calls_used) n FROM agent_tool_grants")).toBe(0);
  });

  it("the 11th upload in an hour and the 41st in a day wait exactly as long as it takes; replays stay free", async () => {
    const h = await harness();
    const c = await h.connect();
    let client = await h.sdk(c.access);
    let n = 0;
    const next = () => h.upload(client, memory(++n));
    for (let i = 0; i < 10; i++) {
      expect((await next()).isError).toBe(false);
      h.advance(MINUTE);
    }
    const eleventh = await next();
    // The first of the ten leaves the hour 60 min after it arrived; 10 min have passed.
    expect(eleventh).toMatchObject({ isError: true, body: { code: "RATE_LIMITED", retryAfterSeconds: 3000 } });
    expect((await h.upload(client, memory(1))).body.replayed).toBe(true);
    h.advance(2999_000);
    await c.refresh();
    client = await h.sdk(c.access);
    expect((await h.upload(client, memory(11))).body.retryAfterSeconds).toBe(1);
    h.advance(1_000);
    expect((await h.upload(client, memory(11))).isError).toBe(false);
    n = 11;

    // Fill up to 40 within the day, an hour and more apart.
    for (let batch = 0; batch < 3; batch++) {
      h.advance(2 * HOUR);
      await c.refresh();
      client = await h.sdk(c.access);
      for (let i = 0; i < (batch === 2 ? 9 : 10); i++) expect((await next()).isError, `upload ${n}`).toBe(false);
    }
    expect(h.count("SELECT count(*) n FROM capture_receipts")).toBe(40);
    h.advance(2 * HOUR);
    await c.refresh();
    client = await h.sdk(c.access);
    const last = await next();
    const elapsed = (Date.parse((h.shim.sqlite.prepare("SELECT max(last_refreshed_at) t FROM capture_connections").get() as { t: string }).t) - Date.parse("2026-12-11T10:00:00.000Z")) / 1000;
    expect(last).toMatchObject({ isError: true, body: { code: "RATE_LIMITED", retryAfterSeconds: 86_400 - elapsed } });
    expect((await h.call("GET", "/api/capture/connections")).body.connections[0].uploadsLast24h).toBe(40);
    // Another connection has its own limit.
    const other = await h.connect("Other");
    expect((await h.upload(await h.sdk(other.access), memory(999))).isError).toBe(false);
    h.advance((86_400 - elapsed) * 1000);
    await c.refresh();
    expect((await h.upload(await h.sdk(c.access), memory(1000))).isError).toBe(false);
  });

  /** Holds the first batch that matches until released, so a second request runs inside the first one's window. */
  function gate(h: Awaited<ReturnType<typeof harness>>, sql: RegExp) {
    let release!: () => void;
    let entered!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (entered = r));
    let held = false;
    h.shim.beforeBatch = async (statements) => {
      if (held || !statements.some((s) => sql.test(s.sql))) return;
      held = true;
      entered();
      await open;
    };
    return { reached, release };
  }

  /** A connection with `used` receipts and two access tokens that are both still valid. */
  async function twoTokens(used: number) {
    const h = await harness();
    const c = await h.connect();
    let client = await h.sdk(c.access);
    for (let n = 1; n <= used; n++) {
      if (n > 1 && (n - 1) % 10 === 0) {
        h.advance(2 * HOUR);
        await c.refresh();
        client = await h.sdk(c.access);
      }
      expect((await h.upload(client, memory(n))).isError, `upload ${n}`).toBe(false);
    }
    if (used >= 39) {
      h.advance(2 * HOUR);
      await c.refresh();
    }
    const first = await h.sdk(c.access);
    await c.refresh();
    const second = await h.sdk(c.access);
    return { h, c, first, second };
  }

  const receipts = "SELECT count(*) n FROM capture_receipts";
  const running = "SELECT count(*) n FROM agent_tool_audit WHERE status = 'running'";
  const debited = "SELECT sum(calls_used) n FROM agent_tool_grants";

  it.each([
    ["hourly", 9, 10],
    ["daily", 39, 40],
  ])("the %s limit holds when two grants of one connection upload at once", async (_name, used, max) => {
    const { h, first, second } = await twoTokens(used);
    const held = gate(h, /INSERT INTO capture_receipts/);
    const winner = h.upload(first, memory(100));
    await held.reached;
    expect(await h.upload(second, memory(101))).toMatchObject({ isError: true, body: { code: "PARALLEL_LIMIT", retryAfterSeconds: 1 } });
    held.release();
    expect((await winner).isError).toBe(false);
    expect(await h.upload(second, memory(101))).toMatchObject({ isError: true, body: { code: "RATE_LIMITED" } });
    expect(h.count(receipts)).toBe(max);
    expect(h.count(debited)).toBe(max);
    expect(h.count(running)).toBe(0);
    expect(h.count("SELECT count(*) n FROM agent_tool_audit WHERE status = 'INTERNAL_ERROR'")).toBe(0);
  });

  const LEASE = 16_000;
  const stored = ["captures", "capture_receipts", "sources", "conversation_turns"].map((table) => `SELECT count(*) n FROM ${table}`);
  /** `memory(1)`'s content under a new key: stored as one more receipt on the existing capture, the other write path. */
  const duplicate = () => ({ ...memory(1), clientCaptureId: memory(500).clientCaptureId });

  it.each([
    ["hourly", "new", 9, 10],
    ["hourly", "duplicate", 9, 10],
    ["daily", "new", 39, 40],
    ["daily", "duplicate", 39, 40],
  ])("the %s limit holds when a %s write commits after its lease was taken over", async (_window, path, used, max) => {
    const { h, first, second } = await twoTokens(used);
    // Held inside the write itself: the slot and the limits were already checked.
    const held = gate(h, /INSERT INTO capture_receipts/);
    const stale = h.upload(first, path === "new" ? memory(100) : duplicate());
    await held.reached;
    h.advance(LEASE);
    expect((await h.upload(second, memory(101))).isError).toBe(false);
    const after = stored.map((sql) => h.count(sql));
    held.release();
    expect(await stale).toMatchObject({ isError: true, body: { code: "RATE_LIMITED" } });
    expect(stored.map((sql) => h.count(sql))).toEqual(after);
    expect(h.count(receipts)).toBe(max);
    expect(h.count(debited)).toBe(max);
    expect(h.count(running)).toBe(0);
  });

  it.each(["new", "duplicate"])("a request that outlived its lease stores no %s receipt, even under the limit", async (path) => {
    const { h, first } = await twoTokens(1);
    const before = stored.map((sql) => h.count(sql));
    const held = gate(h, /calls_used = calls_used \+ 1/);
    const stale = h.upload(first, path === "new" ? memory(100) : duplicate());
    await held.reached;
    h.advance(LEASE);
    held.release();
    expect(await stale).toMatchObject({ isError: true, body: { code: "CALL_TIMEOUT" } });
    expect(stored.map((sql) => h.count(sql))).toEqual(before);
    expect(h.count(debited)).toBe(1);
    expect(h.count(running)).toBe(0);
  });

  /** Under both limits, so only the lease can refuse; the time passes after the statement and its values were built. */
  it.each(["new", "duplicate"])("a %s write that reaches the database after its lease expired stores nothing, with room to spare", async (path) => {
    const { h, first, second } = await twoTokens(1);
    const before = stored.map((sql) => h.count(sql));
    const held = gate(h, /INSERT INTO capture_receipts/);
    const value = path === "new" ? memory(100) : duplicate();
    const stale = h.upload(first, value);
    await held.reached;
    h.advance(LEASE);
    held.release();
    expect(await stale).toMatchObject({ isError: true, body: { code: "CALL_TIMEOUT" } });
    expect(stored.map((sql) => h.count(sql))).toEqual(before);
    expect(h.count(debited)).toBe(1);
    expect(h.count(running)).toBe(0);
    expect((await h.upload(second, value)).isError).toBe(false);
  });

  it.each(["new", "duplicate"])("a %s write the database refuses for the limit is RATE_LIMITED and free, though the Worker's clock sees room", async (path) => {
    const { h, c } = await twoTokens(10);
    h.clock.lagMs = 1_000;
    h.advance(HOUR + 500);
    await c.refresh();
    const res = await h.upload(await h.sdk(c.access), path === "new" ? memory(100) : duplicate());
    expect(res).toMatchObject({ isError: true, body: { code: "RATE_LIMITED", retryAfterSeconds: 1 } });
    expect(h.count(receipts)).toBe(10);
    expect(h.count(debited)).toBe(10);
    expect(h.count("SELECT count(*) n FROM agent_tool_audit WHERE status = 'INTERNAL_ERROR'")).toBe(0);
  });

  it.each(["new", "duplicate"])("a refused %s write whose window frees before the reason is read is still RATE_LIMITED and free", async (path) => {
    const { h, first } = await twoTokens(9);
    const exec = h.shim.sqlite.exec.bind(h.shim.sqlite);
    h.shim.beforeBatch = (statements) => {
      if (!statements.some((s) => /INSERT INTO capture_receipts/.test(s.sql))) return;
      h.shim.beforeBatch = undefined;
      // Another receipt takes the last place just before the write, and has left the window again right after it.
      exec(`INSERT INTO capture_receipts (id, capture_id, workspace_id, grant_key, client_capture_id, request_hash, client, transfer, limitations, received_at)
            SELECT 'racer', capture_id, workspace_id, grant_key, 'racer', request_hash, client, transfer, limitations, received_at FROM capture_receipts LIMIT 1`);
      h.shim.sqlite.exec = (sql: string) => {
        exec(sql);
        if (sql === "ROLLBACK") exec("DELETE FROM capture_receipts WHERE id = 'racer'");
      };
    };
    expect(await h.upload(first, path === "new" ? memory(100) : duplicate())).toMatchObject({ isError: true, body: { code: "RATE_LIMITED", retryAfterSeconds: 1 } });
    expect(h.count(debited)).toBe(9);
    expect(h.count(running)).toBe(0);
    expect((await h.upload(first, memory(101))).isError).toBe(false);
  });

  it("uses the database's own clock for the lease and the receipt time", async () => {
    const upload = async (behindMs: number) => {
      const h = await harness({ databaseClock: "real", start: Date.now() - behindMs });
      const c = await h.connect();
      return { h, res: await h.upload(await h.sdk(c.access), minimal()) };
    };
    const before = new Date().toISOString();
    const ok = await upload(0);
    expect(ok.res.isError).toBe(false);
    const { received_at } = ok.h.shim.sqlite.prepare("SELECT received_at FROM capture_receipts").get() as { received_at: string };
    expect(received_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(received_at >= before && received_at <= new Date().toISOString()).toBe(true);
    // A Worker clock a minute behind writes a lease the database already sees as over.
    const late = await upload(MINUTE);
    expect(late.res).toMatchObject({ isError: true, body: { code: "CALL_TIMEOUT" } });
    expect(late.h.count(receipts)).toBe(0);
  });

  it("a retry whose original lands first is still a free replay at the limit", async () => {
    const { h, first, second } = await twoTokens(9);
    const held = gate(h, /calls_used = calls_used \+ 1/);
    const retry = h.upload(second, memory(100));
    await held.reached;
    expect((await h.upload(first, memory(100))).isError).toBe(false);
    held.release();
    expect(await retry).toMatchObject({ isError: false, body: { replayed: true } });
    expect(h.count(receipts)).toBe(10);
    expect(h.count(debited)).toBe(10);
    expect(h.count(running)).toBe(0);
  });

  it("the 20-per-minute rejected cap counts across the connection's hourly grants", async () => {
    const h = await harness();
    const c = await h.connect();
    let client = await h.sdk(c.access);
    for (let i = 0; i < 10; i++) expect((await h.upload(client, { nope: i })).body.code).toBe("SCHEMA_INVALID");
    await c.refresh();
    client = await h.sdk(c.access);
    for (let i = 0; i < 10; i++) expect((await h.upload(client, { nope: i })).body.code).toBe("SCHEMA_INVALID");
    expect(await h.upload(client, memory(1))).toMatchObject({ isError: true, body: { code: "RATE_LIMITED", retryAfterSeconds: 30 } });
    h.advance(MINUTE + 1);
    expect((await h.upload(client, memory(1))).isError).toBe(false);
  });

  it("one upload at a time per access token", async () => {
    const h = await harness();
    const c = await h.connect();
    const g = h.shim.sqlite.prepare("SELECT id, workspace_id w FROM agent_tool_grants").get() as { id: string; w: string };
    h.shim.sqlite
      .prepare(
        `INSERT INTO agent_tool_audit (id, grant_id, workspace_id, caller_kind, caller_id, transport, tool, args_digest, status, response_bytes, latency_ms, lease_until, created_at)
         VALUES ('inflight', ?, ?, 'service', 'p', 'mcp', 'capture_upload', 'd', 'running', 0, 0, '2026-12-11T10:01:00.000Z', '2026-12-11T10:00:00.000Z')`,
      )
      .run(g.id, g.w);
    const res = await h.upload(await h.sdk(c.access), minimal());
    expect(res).toMatchObject({ isError: true, body: { code: "PARALLEL_LIMIT", retryAfterSeconds: 1 } });
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
  });

  it("revoked mid-session: the next call is a 401 and nothing more is stored", async () => {
    const h = await harness();
    const c = await h.connect();
    const client = await h.sdk(c.access);
    expect((await h.upload(client, memory(1))).isError).toBe(false);
    await h.call("POST", `/api/capture/connections/${c.id}/revoke`, {}, HUMAN);
    await expect(client.callTool({ name: "capture_upload", arguments: { memory: memory(2) } })).rejects.toThrow(/401|GRANT_REVOKED|invalid_token|nauthorized/);
    expect(h.requests.at(-1)).toMatchObject({ method: "POST", status: 401 });
    expect(h.count("SELECT count(*) n FROM captures")).toBe(1);
  });
});

describe("AC-C9 compact input schema", () => {
  const schema = captureToolInputSchema("https://explorer.example.com");
  const validate = new AjvJsonSchemaValidator().getValidator(schema as never);

  it("is under 5,000 bytes and points at the full one", () => {
    expect(new TextEncoder().encode(JSON.stringify(schema)).byteLength).toBeLessThan(CAPTURE_TOOL_SCHEMA_MAX_BYTES);
    expect(JSON.stringify(schema)).toContain("https://explorer.example.com/agents/capture/v1/memory.schema.json");
    expect(captureTool().inputSchema).toEqual(captureToolInputSchema());
  });

  it("publishes top-level fields, required fields and enums as the Zod schema has them", () => {
    const memorySchema = (schema as any).properties.memory;
    const full = JSON.parse(readFileSync(join(process.cwd(), "public/agents/capture/v1/memory.schema.json"), "utf8"));
    expect(Object.keys(memorySchema.properties)).toEqual(Object.keys(full.properties));
    expect(memorySchema.required).toEqual(full.required);
    const item = memorySchema.properties.items.items;
    expect(item.required).toEqual(full.properties.items.items.required);
    expect(Object.keys(item.properties)).toEqual(Object.keys(full.properties.items.items.properties));
    expect(item.properties.kind.enum).toEqual([...ITEM_KINDS]);
    expect(item.properties.origin.enum).toEqual([...ITEM_ORIGINS]);
    expect(item.properties.status.enum).toEqual([...NODE_STATUSES]);
    expect(item.properties.relations.items.properties.type.enum).toEqual([...EDGE_TYPES]);
    expect(memorySchema.properties.excerpts.items.properties.speaker.enum).toEqual([...EXCERPT_SPEAKERS]);
  });

  it("accepts every valid fixture and example the full validator accepts, and is nowhere stricter", async () => {
    const examples = join(process.cwd(), "public/agents/capture/v1/examples");
    const { readdirSync } = await import("node:fs");
    const bodies = [fixture("minimal.json"), fixture("full.json"), ...readdirSync(examples).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(examples, f), "utf8"))];
    let accepted = 0;
    for (const body of bodies) {
      if (!(await validateCapture(body).then(() => true, () => false))) continue;
      accepted++;
      const result = validate({ memory: JSON.parse(body) });
      expect(result.valid, result.errorMessage).toBe(true);
    }
    expect(accepted).toBeGreaterThanOrEqual(2);
    // Nested objects are not closed in the compact form, so it cannot reject what the full one allows there.
    expect(JSON.stringify(schema).match(/additionalProperties/g)).toHaveLength(1);
  });
});
