import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../worker/app";
import { accessAuth } from "../worker/auth/access";
import { localIdentity } from "../worker/auth/localIdentity";
import { localToolsOptions } from "../worker/auth/localTools";
import { D1Shim } from "./d1Shim";

const fixture = (name: string) => readFileSync(join(process.cwd(), "tests/fixtures/capture", name), "utf8");
const json = (name: string) => JSON.parse(fixture(name)) as Record<string, any>;
const ORIGIN = "http://localhost";

/** One database, one controllable clock, the local entry with the capture class on (or off). */
function harness(opts: { enabled?: boolean } = {}) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  let t = Date.parse("2026-12-11T10:00:00.000Z");
  const now = () => new Date(t);
  const advance = (ms: number) => void (t += ms);
  const app = createApp(localIdentity(), { tools: localToolsOptions(), capture: { enabled: () => opts.enabled ?? true, now } });
  const raw = (method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) =>
    app.request(`${ORIGIN}${path}`, { method, headers: init.headers, body: init.body }, env);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const isString = typeof body === "string";
    const res = await raw(method, path, {
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : isString ? body : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as Record<string, any> };
  };
  const human = { origin: ORIGIN, "x-explorer-intent": "capture-device", "sec-fetch-site": "same-origin" };
  const count = (sql: string, ...p: unknown[]) => (shim.sqlite.prepare(sql).get(...(p as never[])) as { n: number }).n;
  const oracle = () => ({
    revisions: count("SELECT count(*) n FROM graph_revisions"),
    acceptedNodes: count("SELECT count(*) n FROM nodes WHERE proposal_id IS NULL"),
    lastSeen: count("SELECT COALESCE((SELECT revision_seq FROM graph_cursors WHERE name = 'last_seen'), 0) n"),
  });

  /** Runs the whole flow: start, approve as the human, exchange. */
  async function connect(approve: { ttlSeconds?: number; maxUploads?: number } = {}, client = { name: "codex", kind: "cli", version: "1.2.3" }) {
    const start = await call("POST", "/capture-api/v1/device", { client });
    expect(start.status).toBe(200);
    const lookup = await call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode });
    const id = lookup.body.request.id as string;
    const ok = await call("POST", `/api/capture/device/${id}/approve`, { userCode: start.body.userCode, ...approve }, human);
    expect(ok.status).toBe(200);
    advance(6_000);
    const token = await call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode });
    expect(token.status).toBe(200);
    const bearer = { authorization: `Bearer ${token.body.accessToken}` };
    return { bearer, token: token.body, start: start.body, id };
  }
  const upload = (bearer: Record<string, string>, body: unknown, headers: Record<string, string> = {}) =>
    call("POST", "/capture-api/v1/captures", body, { ...bearer, ...headers });
  const used = () => count("SELECT calls_used n FROM agent_tool_grants WHERE run_issuer = 'capture'");
  const warm = () => call("GET", "/api/revisions/head");
  return { call, raw, human, count, oracle, shim, advance, connect, upload, used, env, app, warm };
}

describe("device flow (#42 §5.3)", () => {
  it("is human-approved, mints at exchange only, and delivers the token exactly once", async () => {
    const h = harness();
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex", kind: "cli" } });
    expect(start.body).toMatchObject({ expiresIn: 600, interval: 5, verificationUri: `${ORIGIN}/?intent=capture` });
    expect(start.body.deviceCode).toMatch(/^edc_[0-9a-f]{64}$/);
    expect(start.body.userCode).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect(JSON.stringify(start.body.verificationUri)).not.toContain(start.body.userCode);
    // Nothing is stored in the clear and no grant exists before a human approves.
    expect(h.count("SELECT count(*) n FROM agent_tool_grants")).toBe(0);
    expect(JSON.stringify(h.shim.sqlite.prepare("SELECT * FROM capture_device_requests").all())).not.toContain(start.body.deviceCode);

    expect((await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.error.code).toBe("authorization_pending");
    expect((await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.error.code).toBe("slow_down");

    const lookup = await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode.toLowerCase().replace("-", " ") });
    expect(lookup.body.request).toMatchObject({ client: { name: "codex", verified: false }, status: "pending", defaults: { ttlSeconds: 1800, maxUploads: 5 } });
    const id = lookup.body.request.id as string;
    expect(h.count("SELECT count(*) n FROM agent_tool_grants")).toBe(0);

    const approve = await h.call("POST", `/api/capture/device/${id}/approve`, { userCode: start.body.userCode, ttlSeconds: 600, maxUploads: 2 }, h.human);
    expect(approve.body.request.status).toBe("approved");
    // Approval mints nothing (§5.3 step 3).
    expect(h.count("SELECT count(*) n FROM agent_tool_grants")).toBe(0);

    h.advance(6_000);
    const token = await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode });
    expect(token.status).toBe(200);
    expect(token.body).toMatchObject({ tools: ["capture_upload"], limits: { maxUploads: 2 } });
    expect(token.body.accessToken).toMatch(/^egt_/);
    expect(new Date(token.body.expiresAt).getTime() - Date.parse("2026-12-11T10:00:06.000Z")).toBe(600_000);
    const row = h.shim.sqlite.prepare("SELECT * FROM agent_tool_grants").get() as Record<string, any>;
    expect(row).toMatchObject({ run_issuer: "capture", audience: "explorer-capture/v1", tools: '["capture_upload"]', max_calls: 2, run_id: null, app_slug: null, principal_id: "local-dev@explorer.invalid" });
    expect(JSON.stringify(row)).not.toContain(token.body.accessToken);

    h.advance(6_000);
    const again = await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode });
    expect(again).toMatchObject({ status: 409 });
    expect(again.body.error.code).toBe("already_issued");
    expect(JSON.stringify(again.body)).not.toContain("egt_");
    expect(h.count("SELECT count(*) n FROM agent_tool_grants")).toBe(1);
  });

  it("two concurrent exchanges mint exactly one grant", async () => {
    const h = harness();
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex" } });
    const id = (await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).body.request.id;
    await h.call("POST", `/api/capture/device/${id}/approve`, { userCode: start.body.userCode }, h.human);
    h.advance(6_000);
    const [a, b] = await Promise.all([1, 2].map(() => h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })));
    const statuses = [a!.status, b!.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(JSON.stringify([a!.body, b!.body]).match(/egt_/g)).toHaveLength(1);
    expect(h.count("SELECT count(*) n FROM agent_tool_grants")).toBe(1);
  });

  it("approval needs the human intent, the app origin and the typed code; a wrong or expired code does nothing", async () => {
    const h = harness();
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex" } });
    const id = (await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).body.request.id;
    const body = { userCode: start.body.userCode };
    const attempt = (headers: Record<string, string>, b: unknown = body) => h.call("POST", `/api/capture/device/${id}/approve`, b, headers);
    expect((await attempt({})).body.code).toBe("CSRF_REJECTED");
    expect((await attempt({ ...h.human, origin: "https://evil.example" })).status).toBe(403);
    expect((await attempt({ ...h.human, "sec-fetch-site": "cross-site" })).status).toBe(403);
    const { "sec-fetch-site": _s, ...noSite } = h.human;
    expect((await attempt(noSite)).status).toBe(403);
    const { "x-explorer-intent": _x, ...noIntent } = h.human;
    expect((await attempt(noIntent)).status).toBe(403);
    expect((await attempt(h.human, { userCode: "ABCD-2345" })).status).toBe(404);
    expect((await attempt(h.human, {})).status).toBe(404);
    expect((await attempt(h.human, { ...body, maxUploads: 21 })).status).toBe(422);
    expect((await attempt(h.human, { ...body, ttlSeconds: 7200 })).status).toBe(422);
    expect(h.count("SELECT count(*) n FROM capture_device_requests WHERE status = 'approved'")).toBe(0);
    h.advance(601_000);
    expect((await attempt(h.human)).status).toBe(409);
    expect((await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.error.code).toBe("expired_token");
    expect((await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).status).toBe(404);
  });

  it("deny ends the request; the public start is bounded and the client text is validated", async () => {
    const h = harness();
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex" } });
    const id = (await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).body.request.id;
    await h.call("POST", `/api/capture/device/${id}/deny`, {}, h.human);
    h.advance(6_000);
    expect((await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.error.code).toBe("access_denied");
    expect((await h.call("POST", "/capture-api/v1/device", { client: { name: "x".repeat(61) } })).status).toBe(422);
    expect((await h.call("POST", "/capture-api/v1/device", {})).status).toBe(422);
    for (let i = 0; i < 20; i++) await h.call("POST", "/capture-api/v1/device", { client: { name: `c${i}` } });
    const limited = await h.call("POST", "/capture-api/v1/device", { client: { name: "late" } });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});

describe("capture upload with a grant (#42 §6, §5.1.1)", () => {
  it("receives, never touches the map, and a replay is free", async () => {
    const h = harness();
    await h.warm();
    const before = h.oracle();
    const { bearer } = await h.connect({ maxUploads: 3 });
    const a = await h.upload(bearer, json("minimal.json"));
    expect(a.status).toBe(202);
    expect(a.body).toMatchObject({ status: "received", inMap: false, duplicate: false });
    expect(a.body.reviewUrl).toContain("intent=capture");
    expect(h.used()).toBe(1);
    expect(h.oracle()).toEqual(before);

    const replay = await h.upload(bearer, json("minimal.json"));
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true, receiptId: a.body.receiptId, captureId: a.body.captureId });
    expect(h.used()).toBe(1);
    expect(h.count("SELECT count(*) n FROM captures")).toBe(1);
    expect(h.count("SELECT count(*) n FROM capture_receipts")).toBe(1);

    const conflict = json("minimal.json");
    conflict.title = "Something else entirely";
    const clash = await h.upload(bearer, conflict);
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(h.used()).toBe(1);

    // A draft is a pending proposal in the ordinary review flow, never a commit.
    const status = await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, bearer);
    expect(status.body).toMatchObject({ captureId: a.body.captureId, inMap: false });
    expect(["received", "processing", "ready"]).toContain(status.body.status);
    expect(h.count("SELECT count(*) n FROM proposals WHERE status = 'open'")).toBe(1);
    expect(h.oracle()).toEqual(before);
    // Exactly one metadata audit row per call, never any payload text.
    const audit = JSON.stringify(h.shim.sqlite.prepare("SELECT * FROM agent_tool_audit").all());
    expect(audit).not.toContain("HBM");
    expect(audit).not.toContain(bearer.authorization.slice(7));
  });

  it("the same content under a new key is a duplicate receipt and still costs a slot; the budget ends at maxUploads", async () => {
    const h = harness();
    const { bearer } = await h.connect({ maxUploads: 2 });
    const a = await h.upload(bearer, json("minimal.json"));
    const second = json("minimal.json");
    second.clientCaptureId = "22222222-2222-4222-8222-222222222222";
    const b = await h.upload(bearer, second);
    expect(b.body).toMatchObject({ duplicate: true, captureId: a.body.captureId });
    expect(h.count("SELECT count(*) n FROM captures")).toBe(1);
    expect(h.used()).toBe(2);
    const third = json("full.json");
    third.clientCaptureId = "33333333-3333-4333-8333-333333333333";
    const c = await h.upload(bearer, third);
    expect(c.status).toBe(429);
    expect(c.body.error).toMatchObject({ code: "GRANT_BUDGET_EXHAUSTED", retryable: false });
    expect(h.count("SELECT count(*) n FROM captures")).toBe(1);
  });

  it("rejections store nothing and are not debited; details carry paths, never values", async () => {
    const h = harness();
    const { bearer } = await h.connect();
    const bad = json("minimal.json");
    bad.items[0].origin = "bogus";
    const r = await h.upload(bearer, bad);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("SCHEMA_INVALID");
    const leaky = json("minimal.json");
    leaky.items[0].body = "use ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" + " here";
    const s = await h.upload(bearer, leaky);
    expect(s.body.error.code).toBe("POSSIBLE_SECRET");
    expect(JSON.stringify(s.body)).not.toContain("ghp_");
    const ws = json("minimal.json");
    (ws as Record<string, unknown>).workspaceId = "other";
    expect((await h.upload(bearer, ws)).status).toBe(422);
    const wrongType = await h.call("POST", "/capture-api/v1/captures", "hello", { ...bearer, "content-type": "text/plain" });
    expect(wrongType.status).toBe(422);
    expect(h.used()).toBe(0);
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
    expect(h.count("SELECT count(*) n FROM agent_tool_audit WHERE status = 'SCHEMA_INVALID'")).toBe(3);
  });

  it("refuses an oversized body before parsing and caps a flood of rejected uploads", async () => {
    const h = harness();
    const { bearer } = await h.connect();
    const big = await h.call("POST", "/capture-api/v1/captures", "x".repeat(256 * 1024 + 1), bearer);
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("INPUT_TOO_LARGE");
    const streamed = await h.raw("POST", "/capture-api/v1/captures", { headers: { ...bearer, "content-type": "application/json" }, body: "y".repeat(300 * 1024) });
    expect(streamed.status).toBe(413);
    for (let i = 0; i < 18; i++) await h.upload(bearer, { nope: i });
    const limited = await h.upload(bearer, { nope: "again" });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(h.used()).toBe(0);
    // The cap is per minute: it clears.
    h.advance(61_000);
    expect((await h.upload(bearer, json("minimal.json"))).status).toBe(202);
  });

  it("accepts Markdown with an Idempotency-Key header, which must agree with the body when both exist", async () => {
    const h = harness();
    const { bearer } = await h.connect();
    const md = await h.call("POST", "/capture-api/v1/captures", fixture("markdown.md"), { ...bearer, "content-type": "text/markdown", "idempotency-key": "md-key-00000001" });
    expect(md.status).toBe(202);
    const again = await h.call("POST", "/capture-api/v1/captures", fixture("markdown.md"), { ...bearer, "content-type": "text/markdown", "idempotency-key": "md-key-00000001" });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    const mismatch = await h.upload(bearer, json("full.json"), { "idempotency-key": "md-key-00000002" });
    expect(mismatch.status).toBe(422);
    expect(h.used()).toBe(1);
  });

  it("an upload-only caller sees only its own receipts, with inMap always false; any other id is a plain 404", async () => {
    const h = harness();
    const one = await h.connect();
    const a = await h.upload(one.bearer, json("minimal.json"));
    const two = await h.connect();
    const mine = await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, one.bearer);
    expect(mine.status).toBe(200);
    expect(mine.body.receipts).toHaveLength(1);
    expect(Object.keys(mine.body).sort()).toEqual(["captureId", "inMap", "receipts", "status", "statusDetail"]);
    // Another grant sees nothing, even for a capture whose digest it also uploaded later.
    const theirs = await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, two.bearer);
    const none = await h.call("GET", `/capture-api/v1/captures/nonexistent`, undefined, two.bearer);
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual(none.body);
    // The same content from the second grant is a duplicate receipt visible only to it.
    const dup = json("minimal.json");
    const second = await h.upload(two.bearer, dup);
    expect(second.body.duplicate).toBe(true);
    const seen = await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, two.bearer);
    expect(seen.body.receipts).toHaveLength(1);
    expect(seen.body.receipts[0].id).toBe(second.body.receiptId);
  });

  it("status reads take no slot, are audited, and are rate limited per grant", async () => {
    const h = harness();
    const { bearer } = await h.connect({ maxUploads: 1 });
    const a = await h.upload(bearer, json("minimal.json"));
    for (let i = 0; i < 30; i++) expect((await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, bearer)).status).toBe(200);
    expect(h.used()).toBe(1);
    const limited = await h.call("GET", `/capture-api/v1/captures/${a.body.captureId}`, undefined, bearer);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
  });

  it("the agent can end its own grant, and the owner can revoke it from the Capture intent", async () => {
    const h = harness();
    const a = await h.connect();
    expect((await h.call("DELETE", "/capture-api/v1/grant", undefined, a.bearer)).body).toEqual({ revoked: true });
    const after = await h.upload(a.bearer, json("minimal.json"));
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("GRANT_REVOKED");
    expect(after.headers.get("www-authenticate")).toContain("invalid_token");

    const b = await h.connect();
    const grants = await h.call("GET", "/api/capture/grants");
    const live = grants.body.grants.find((g: any) => g.state === "active");
    expect(live).toMatchObject({ uploadsUsed: 0, uploadsMax: 5 });
    expect((await h.call("POST", `/api/capture/grants/${live.id}/revoke`, {}, h.human)).body.grant.state).toBe("revoked");
    expect((await h.upload(b.bearer, json("minimal.json"))).body.error.code).toBe("GRANT_REVOKED");
    expect((await h.call("POST", "/api/capture/grants/grt_nope/revoke", {}, h.human)).status).toBe(404);
  });

  it("an expired grant stops uploads", async () => {
    const h = harness();
    const { bearer } = await h.connect({ ttlSeconds: 60 });
    h.advance(61_000);
    expect((await h.upload(bearer, json("minimal.json"))).body.error.code).toBe("GRANT_EXPIRED");
  });
});

describe("replay refund", () => {
  it("a call debited before it was recognized as a replay is given back, never below zero", async () => {
    const h = harness();
    const { bearer } = await h.connect();
    await h.upload(bearer, json("minimal.json"));
    expect(h.used()).toBe(1);
    const { GrantStore } = await import("../src/agentTools/grantStore");
    const { D1SqlDatabase } = await import("../src/storage/d1");
    const store = new GrantStore(new D1SqlDatabase(h.env.DB));
    const id = (h.shim.sqlite.prepare("SELECT id FROM agent_tool_grants").get() as { id: string }).id;
    await store.refund(id);
    await store.refund(id);
    expect(h.used()).toBe(0);
  });
});

describe("parallel limit on the capture class (#42 §11.4)", () => {
  it("an upload while another is still running gets 503 PARALLEL_LIMIT, stores and debits nothing, and succeeds once the slot is free", async () => {
    const h = harness();
    const { bearer } = await h.connect({ maxUploads: 5 });
    const g = h.shim.sqlite.prepare("SELECT id, workspace_id w, revision_seq r FROM agent_tool_grants WHERE run_issuer = 'capture'").get() as { id: string; w: string; r: number };
    // Another upload of this grant is in flight: a running audit row with a live lease holds the grant's only slot (max_parallel_calls = 1).
    const lease = new Date(Date.parse("2026-12-11T10:00:00.000Z") + 60_000).toISOString();
    h.shim.sqlite
      .prepare(
        `INSERT INTO agent_tool_audit (id, grant_id, workspace_id, run_id, tool_call_id, caller_kind, caller_id, transport, tool, args_digest, revision_seq, status, returned_refs, response_bytes, latency_ms, lease_until, created_at)
         VALUES ('inflight', ?, ?, 'r', 't', 'agent', 'p', 'rest', 'capture_upload', 'd', ?, 'running', '{}', 0, 0, ?, ?)`,
      )
      .run(g.id, g.w, g.r, lease, "2026-12-11T10:00:00.000Z");
    const usedBefore = h.used();
    const captures = () => h.count("SELECT count(*) n FROM captures");
    const refused = await h.upload(bearer, json("minimal.json"));
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe("PARALLEL_LIMIT");
    expect(refused.headers.get("retry-after")).toBeTruthy();
    expect(captures()).toBe(0);
    expect(h.used()).toBe(usedBefore);

    h.shim.sqlite.prepare("UPDATE agent_tool_audit SET status = 'ok' WHERE id = 'inflight'").run();
    const retried = await h.upload(bearer, json("minimal.json"));
    expect(retried.status).toBe(202);
    expect(captures()).toBe(1);
  });
});

describe("route classes (#42 §5.5, K4)", () => {
  it("a capture grant opens nothing else, and nothing else opens the capture class", async () => {
    const h = harness();
    const { bearer } = await h.connect();
    // Read-tool, grant and MCP routes refuse a capture grant.
    const tools = await h.call("GET", "/api/v1/tools", undefined, bearer);
    expect(tools.status).toBe(403);
    expect(tools.body.code).toBe("GRANT_PRINCIPAL_MISMATCH");
    const call = await h.call("POST", "/api/v1/tools/graph_search", { query: "x" }, bearer);
    expect(call.status).toBe(403);
    const mcp = await h.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer);
    expect(mcp.status).toBeGreaterThanOrEqual(400);
    // A read grant is not a capture grant.
    await h.warm();
    const read = await h.call("POST", "/api/v1/grants", { tools: ["graph_search"] });
    expect(read.status).toBe(201);
    const asCapture = await h.upload({ authorization: `Bearer ${read.body.token}` }, json("minimal.json"));
    expect(asCapture.status).toBe(401);
    expect(asCapture.body.error.code).toBe("TOKEN_INVALID");
    // The grant minted for reading can never hold `capture_upload`, and the catalog never lists it.
    expect((await h.call("POST", "/api/v1/grants", { tools: ["capture_upload"] })).status).toBe(404);
    const catalog = await h.call("GET", "/api/v1/tools", undefined, { authorization: `Bearer ${read.body.token}` });
    expect(JSON.stringify(catalog.body)).not.toContain("capture_upload");
  });

  it("the capture class needs the bearer alone: no token, a malformed token, a token in the URL or an Access header all fail closed", async () => {
    const h = harness();
    const { bearer, token } = await h.connect();
    expect((await h.call("POST", "/capture-api/v1/captures", json("minimal.json"))).body.error.code).toBe("TOKEN_MISSING");
    expect((await h.call("POST", "/capture-api/v1/captures", json("minimal.json"), { "cf-access-jwt-assertion": "a.b.c" })).body.error.code).toBe("TOKEN_MISSING");
    expect((await h.call("POST", "/capture-api/v1/captures", json("minimal.json"), { authorization: "Bearer nope" })).body.error.code).toBe("TOKEN_INVALID");
    expect((await h.call("GET", `/capture-api/v1/captures/x?access_token=${token.accessToken}`, undefined, bearer)).body.error.code).toBe("TOKEN_LOCATION_INVALID");
    expect((await h.call("GET", "/capture-api/v1/unknown", undefined, bearer)).status).toBe(404);
    expect(h.used()).toBe(0);
  });

  it("in the deployed arrangement a capture bearer reaches nothing under /api, and the capture class works without Access", async () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database(), CAPTURE_API_ENABLED: "true" } as unknown as Env;
    const app = createApp(accessAuth(), { capture: { enabled: (e) => (e as { CAPTURE_API_ENABLED?: string }).CAPTURE_API_ENABLED === "true" } });
    const api = await app.request(`${ORIGIN}/api/capture/manual`, { method: "POST", headers: { authorization: "Bearer egt_" + "a".repeat(40), "content-type": "application/json" }, body: "{}" }, env);
    expect(api.status).toBeGreaterThanOrEqual(401);
    const grants = await app.request(`${ORIGIN}/api/capture/grants`, {}, env);
    expect(grants.status).toBeGreaterThanOrEqual(401);
    // No Access assertion anywhere, yet the public capture routes answer.
    const limits = await app.request(`${ORIGIN}/capture-api/v1/limits`, {}, env);
    expect(limits.status).toBe(200);
    const device = await app.request(`${ORIGIN}/capture-api/v1/device`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: { name: "codex" } }) }, env);
    expect(device.status).toBe(200);
    const upload = await app.request(`${ORIGIN}/capture-api/v1/captures`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, env);
    expect(upload.status).toBe(401);
  });

  it("is off by default, refuses plain HTTP off localhost, and reports itself in capabilities", async () => {
    const off = harness({ enabled: false });
    for (const [method, path] of [["GET", "/capture-api/v1/limits"], ["POST", "/capture-api/v1/device"], ["POST", "/capture-api/v1/token"], ["POST", "/capture-api/v1/captures"]] as const) {
      const res = await off.call(method, path, method === "POST" ? {} : undefined);
      expect(res.status, path).toBe(503);
      expect(res.body.error.code).toBe("CAPTURE_DISABLED");
    }
    expect((await off.call("POST", "/api/capture/device/lookup", { userCode: "ABCD-2345" })).status).toBe(503);
    // Switched off, the owner can still see and end grants.
    expect((await off.call("GET", "/api/capture/grants")).status).toBe(200);
    expect((await off.call("POST", "/api/capture/grants/grt_nope/revoke", {}, off.human)).status).toBe(404);
    expect((await off.call("GET", "/api/capabilities")).body.captureApi).toBe(false);
    const on = harness();
    expect((await on.call("GET", "/api/capabilities")).body.captureApi).toBe(true);
    const insecure = await on.app.request("http://explorer.example/capture-api/v1/limits", {}, on.env);
    expect(insecure.status).toBe(403);
    expect(((await insecure.json()) as { error: { code: string } }).error.code).toBe("INSECURE_TRANSPORT");
    const secure = await on.app.request("https://explorer.example/capture-api/v1/limits", {}, on.env);
    expect(secure.status).toBe(200);
  });
});

describe("migrations for S3", () => {
  it("adds no schema: the device table and the #21 tables from earlier slices are all it needs", () => {
    const sql = readFileSync(join(process.cwd(), "migrations/0011_agent_capture.sql"), "utf8");
    expect(sql).toContain("capture_device_requests");
  });
});
