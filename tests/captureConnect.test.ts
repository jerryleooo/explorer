/** #110 slice C1: the authorization core of the persistent capture connection (docs/spec-capture-persistent-connection.md). */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { ConnectionService } from "../src/capture/connect/service";
import { decodeClientId, registerClient } from "../src/capture/connect/client";
import { s256 } from "../src/capture/connect/pkce";
import { purgeConnectData } from "../src/capture/connect/purge";
import { D1SqlDatabase } from "../src/storage/d1";
import { createApp } from "../worker/app";
import { accessAuth } from "../worker/auth/access";
import { localIdentity } from "../worker/auth/localIdentity";
import { LOCAL_USER, localToolsOptions, membershipAuthorizer } from "../worker/auth/localTools";
import { deployedCaptureOptions } from "../worker/captureApi";
import { D1Shim } from "./d1Shim";

const ORIGIN = "http://localhost";
const ISSUER = `${ORIGIN}/capture-api/v1/oauth`;
const RESOURCE = `${ORIGIN}/capture-api/v1/mcp`;
const REDIRECT = "http://localhost:33418/callback";
const VERIFIER = "v".repeat(20) + "-._~" + "0123456789012345678901234567890";
const DAY = 86_400_000;
const HUMAN = { origin: ORIGIN, "x-explorer-intent": "capture-connect", "sec-fetch-site": "same-origin" };

function harness(opts: { enabled?: boolean; connect?: boolean } = {}) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  let t = Date.parse("2026-12-11T10:00:00.000Z");
  const now = () => new Date(t);
  const advance = (ms: number) => void (t += ms);
  const switches = { api: opts.enabled ?? true, connect: opts.connect ?? true };
  const authorizer = membershipAuthorizer({ [LOCAL_USER.principalId]: ["default"] });
  const app = createApp(localIdentity(), {
    tools: localToolsOptions(),
    capture: { enabled: () => switches.api, connectEnabled: () => switches.connect, authorizer: () => authorizer, now },
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `${ORIGIN}${path}`,
      {
        method,
        headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      },
      env,
    );
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text || null;
    }
    return { status: res.status, headers: res.headers, body: parsed as any };
  };
  const form = (path: string, fields: Record<string, string>) => call("POST", path, new URLSearchParams(fields).toString(), { "content-type": "application/x-www-form-urlencoded" });
  const count = (sql: string, ...p: unknown[]) => (shim.sqlite.prepare(sql).get(...(p as never[])) as { n: number }).n;
  const rows = () => ({
    codes: count("SELECT count(*) n FROM capture_oauth_codes"),
    connections: count("SELECT count(*) n FROM capture_connections"),
    tokens: count("SELECT count(*) n FROM capture_connection_tokens"),
    grants: count("SELECT count(*) n FROM agent_tool_grants"),
  });
  const reason = (id?: string) => (shim.sqlite.prepare(`SELECT revoke_reason r FROM capture_connections ${id ? "WHERE id = ?" : ""}`).get(...(id ? [id] : [])) as { r: string | null }).r;
  const service = new ConnectionService(new D1SqlDatabase(env.DB), { authorizer, now });

  const register = async (redirects = [REDIRECT], name = "Claude Code (explorer-capture)") =>
    (await call("POST", "/capture-api/v1/oauth/register", { client_name: name, redirect_uris: redirects, token_endpoint_auth_method: "none", application_type: "native" })).body.client_id as string;

  const authorizeParams = async (clientId: string, over: Record<string, unknown> = {}) => ({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    state: "st-1",
    code_challenge: await s256(VERIFIER),
    code_challenge_method: "S256",
    resource: RESOURCE,
    scope: "capture:upload",
    ...over,
  });

  const approve = async (clientId: string, over: Record<string, unknown> = {}) => {
    const res = await call("POST", "/api/capture/connect/approve", await authorizeParams(clientId, over), HUMAN);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return new URL(res.body.redirectTo).searchParams.get("code")!;
  };
  const exchange = (clientId: string, code: string, over: Record<string, string> = {}) =>
    form("/capture-api/v1/oauth/token", { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER, resource: RESOURCE, ...over });
  const refresh = (clientId: string, token: string, over: Record<string, string> = {}) =>
    form("/capture-api/v1/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: clientId, resource: RESOURCE, ...over });

  async function connect(clientId?: string) {
    const client = clientId ?? (await register());
    const code = await approve(client);
    const res = await exchange(client, code);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { client, code, access: res.body.access_token as string, refresh: res.body.refresh_token as string, id: (shim.sqlite.prepare("SELECT id FROM capture_connections ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id };
  }
  const alive = async (access: string) => service.authenticate(access).then(() => true, () => false);
  return { shim, env, app, call, form, count, rows, reason, service, register, authorizeParams, approve, exchange, refresh, connect, alive, advance, now, switches, authorizer };
}

describe("AC-C1 connect once", () => {
  it("discovers, registers, approves and exchanges; nothing exists before the exchange", async () => {
    const h = harness();
    const resource = await h.call("GET", "/.well-known/oauth-protected-resource/capture-api/v1/mcp");
    expect(resource.body).toEqual({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: ["capture:upload"], bearer_methods_supported: ["header"] });
    const meta = await h.call("GET", "/.well-known/oauth-authorization-server/capture-api/v1/oauth");
    expect(meta.body).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ORIGIN}/connect/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      revocation_endpoint: `${ISSUER}/revoke`,
      code_challenge_methods_supported: ["S256"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });

    const registered = await h.call("POST", "/capture-api/v1/oauth/register", { client_name: "Claude Code (explorer-capture)", redirect_uris: [REDIRECT] });
    expect(registered.status).toBe(201);
    expect(registered.body).not.toHaveProperty("client_secret");
    const clientId = registered.body.client_id as string;
    expect(clientId).toMatch(/^ecl_[A-Za-z0-9_-]+$/);
    expect(h.rows()).toEqual({ codes: 0, connections: 0, tokens: 0, grants: 0 });

    const preview = await h.call("POST", "/api/capture/connect/preview", await h.authorizeParams(clientId));
    expect(preview.body).toEqual({
      status: "ready",
      client: { name: "Claude Code (explorer-capture)", verified: false },
      redirectUri: REDIRECT,
      workspaceId: "default",
      scope: "capture:upload",
      defaultLabel: "Claude Code (explorer-capture)",
      liveConnections: 0,
      maxConnections: 10,
    });
    expect(h.rows().codes).toBe(0);

    const approved = await h.call("POST", "/api/capture/connect/approve", { ...(await h.authorizeParams(clientId)), label: " Laptop ", workspaceId: "other", principalId: "mallory@example.com" }, HUMAN);
    const redirect = new URL(approved.body.redirectTo);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get("state")).toBe("st-1");
    expect(redirect.searchParams.get("iss")).toBe(meta.body.issuer);
    const code = redirect.searchParams.get("code")!;
    expect(code).toMatch(/^ecd_/);
    expect(h.rows()).toEqual({ codes: 1, connections: 0, tokens: 0, grants: 0 });

    const token = await h.exchange(clientId, code);
    expect(token.status).toBe(200);
    expect(token.headers.get("cache-control")).toBe("no-store");
    expect(token.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "capture:upload" });
    expect(token.body.access_token).toMatch(/^egt_/);
    expect(token.body.refresh_token).toMatch(/^ecr_/);
    expect(h.rows()).toEqual({ codes: 1, connections: 1, tokens: 1, grants: 1 });

    const auth = await h.service.authenticate(token.body.access_token);
    expect(auth).toMatchObject({ workspaceId: "default", principalId: LOCAL_USER.principalId, label: "Laptop", clientName: "Claude Code (explorer-capture)" });
    expect(auth.grant).toMatchObject({ connectionId: auth.connectionId, audience: "explorer-capture-mcp/v1", tools: ["capture_upload"], limits: { maxCalls: 20, maxParallelCalls: 1 } });
    const listed = await h.call("GET", "/api/capture/connections");
    expect(listed.body.connections).toEqual([
      expect.objectContaining({ id: auth.connectionId, label: "Laptop", state: "active", lastUploadAt: null, uploadsLast24h: 0, revokeReason: null, endedAt: null, expiresAt: "2027-01-10T10:00:00.000Z" }),
    ]);
  });
});

describe("AC-C2 bad requests", () => {
  const enc = (v: unknown) => "ecl_" + Buffer.from(JSON.stringify(v)).toString("base64url");

  it.each<[string, Record<string, unknown>]>([
    ["non-loopback host", { redirect_uris: ["http://evil.example/callback"] }],
    ["https", { redirect_uris: ["https://localhost/callback"] }],
    ["look-alike host", { redirect_uris: ["http://localhost.evil.example/callback"] }],
    ["user info", { redirect_uris: ["http://localhost@evil.example/callback"] }],
    ["user info on loopback", { redirect_uris: ["http://a:b@localhost/callback"] }],
    ["fragment", { redirect_uris: ["http://localhost/callback#x"] }],
    ["backslash", { redirect_uris: ["http://localhost\\@evil.example/"] }],
    ["private address", { redirect_uris: ["http://192.168.1.2/callback"] }],
    ["port out of range", { redirect_uris: ["http://localhost:70000/callback"] }],
    ["six redirects", { redirect_uris: Array.from({ length: 6 }, (_, i) => `http://localhost/${i}`) }],
    ["no redirects", { redirect_uris: [] }],
  ])("registration refuses %s", async (_name, body) => {
    const h = harness();
    const res = await h.call("POST", "/capture-api/v1/oauth/register", { client_name: "x", ...body });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_redirect_uri");
  });

  it("registration refuses a bad name, an oversized id or body, and accepts the three loopback hosts", async () => {
    const h = harness();
    for (const client_name of [undefined, "", "   ", "x".repeat(61), "a\nb"]) {
      expect((await h.call("POST", "/capture-api/v1/oauth/register", { client_name, redirect_uris: [REDIRECT] })).body.error).toBe("invalid_client_metadata");
    }
    const long = Array.from({ length: 5 }, (_, i) => `http://localhost/${i}${"p".repeat(400)}`);
    expect((await h.call("POST", "/capture-api/v1/oauth/register", { client_name: "x", redirect_uris: long })).body.error).toBe("invalid_client_metadata");
    expect((await h.call("POST", "/capture-api/v1/oauth/register", "x".repeat(9000))).status).toBe(413);
    expect((await h.call("POST", "/capture-api/v1/oauth/register", "[]")).status).toBe(400);
    const ok = registerClient({ client_name: "Codex", redirect_uris: ["http://127.0.0.1/cb", "http://[::1]:9/cb?x=1", "http://localhost:1"] });
    expect(decodeClientId(ok.clientId)).toEqual(ok);
  });

  it.each([
    ["right-to-left override", "\u202E"],
    ["isolate", "\u2066"],
    ["zero-width space", "\u200B"],
    ["line separator", "\u2028"],
    ["lone surrogate", "\uD800"],
  ])("a name or label cannot hide or reorder the text around it: %s", async (_name, hidden) => {
    const h = harness();
    const name = `Claude${hidden} Code`;
    expect((await h.call("POST", "/capture-api/v1/oauth/register", { client_name: name, redirect_uris: [REDIRECT] })).body.error).toBe("invalid_client_metadata");
    const params = await h.authorizeParams(await h.register());
    expect((await h.call("POST", "/api/capture/connect/approve", { ...params, label: name }, HUMAN)).body.code).toBe("SCHEMA_INVALID");
    // A hand-made id does not get round the rule (a lone surrogate cannot survive UTF-8, so it is not one).
    if (hidden !== "\uD800") expect((await h.call("POST", "/api/capture/connect/preview", { ...params, client_id: enc({ name, redirectUris: [REDIRECT] }) })).body.code).toBe("INVALID_CLIENT");
    expect((await h.call("POST", "/capture-api/v1/device", { client: { name } })).status).toBe(422);
  });

  it("names in other scripts still work, joiners included", async () => {
    for (const client_name of ["我的电脑 · Claude", "حاسوب", "می\u200Cخواهم", "क्\u200Dष", "Büro"]) {
      expect(decodeClientId(registerClient({ client_name, redirect_uris: [REDIRECT] }).clientId)?.name).toBe(client_name);
    }
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["malformed client_id", () => ({ client_id: "ecl_!!!" })],
    ["not JSON", () => ({ client_id: "ecl_" + Buffer.from("nope").toString("base64url") })],
    ["missing client_id", () => ({ client_id: undefined })],
    ["oversized client_id", () => ({ client_id: enc({ name: "x", redirectUris: [REDIRECT], pad: "p".repeat(1200) }) })],
    ["hand-made non-loopback client_id", () => ({ client_id: enc({ name: "x", redirectUris: ["http://evil.example/callback"] }), redirect_uri: "http://evil.example/callback" })],
    ["non-loopback redirect", () => ({ redirect_uri: "http://evil.example/callback" })],
    ["https redirect", () => ({ redirect_uri: "https://localhost:33418/callback" })],
    ["altered path", () => ({ redirect_uri: "http://localhost:33418/callback/x" })],
    ["dot segments", () => ({ redirect_uri: "http://localhost:33418/x/../callback" })],
    ["added query", () => ({ redirect_uri: `${REDIRECT}?next=1` })],
    ["other loopback host", () => ({ redirect_uri: "http://127.0.0.1:33418/callback" })],
    ["missing redirect", () => ({ redirect_uri: undefined })],
  ])("client and redirect errors never redirect: %s", async (_name, over) => {
    const h = harness();
    const params = await h.authorizeParams(await h.register(), over());
    for (const [route, headers] of [["preview", {}], ["approve", HUMAN], ["cancel", HUMAN]] as const) {
      const res = await h.call("POST", `/api/capture/connect/${route}`, params, headers);
      expect(res.status, route).toBe(400);
      expect(["INVALID_CLIENT", "INVALID_REDIRECT_URI"]).toContain(res.body.code);
      expect(res.body.redirectTo).toBeUndefined();
    }
    expect(h.rows()).toEqual({ codes: 0, connections: 0, tokens: 0, grants: 0 });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["no PKCE", { code_challenge: undefined, code_challenge_method: undefined }, "invalid_request"],
    ["plain", { code_challenge_method: "plain" }, "invalid_request"],
    ["malformed challenge", { code_challenge: "short" }, "invalid_request"],
    ["response_type token", { response_type: "token" }, "unsupported_response_type"],
    ["wrong resource", { resource: `${ORIGIN}/mcp` }, "invalid_target"],
    ["missing resource", { resource: undefined }, "invalid_target"],
  ])("later authorize errors redirect with error, state and iss: %s", async (_name, over, error) => {
    const h = harness();
    const params = await h.authorizeParams(await h.register(), over);
    for (const [route, headers] of [["preview", {}], ["approve", HUMAN], ["cancel", HUMAN]] as const) {
      const res = await h.call("POST", `/api/capture/connect/${route}`, params, headers);
      expect(res.body).toMatchObject({ status: "error", error });
      const url = new URL(res.body.redirectTo);
      expect(Object.fromEntries(url.searchParams)).toEqual({ error, state: "st-1", iss: ISSUER });
    }
    expect(h.rows().codes).toBe(0);
  });

  it("only a different port succeeds, and cancel returns access_denied", async () => {
    const h = harness();
    const client = await h.register();
    const other = "http://localhost:50123/callback";
    const code = await h.approve(client, { redirect_uri: other });
    expect((await h.exchange(client, code)).body.error).toBe("invalid_grant"); // the redirect_uri of the request, exactly
    expect((await h.exchange(client, code, { redirect_uri: other })).status).toBe(200);
    const cancelled = await h.call("POST", "/api/capture/connect/cancel", await h.authorizeParams(client), HUMAN);
    expect(cancelled.body.status).toBe("cancelled");
    expect(Object.fromEntries(new URL(cancelled.body.redirectTo).searchParams)).toEqual({ error: "access_denied", state: "st-1", iss: ISSUER });
  });

  it.each<[string, Record<string, string>, string]>([
    ["wrong verifier", { code_verifier: "w".repeat(43) }, "invalid_grant"],
    ["short verifier", { code_verifier: "v".repeat(42) }, "invalid_grant"],
    ["long verifier", { code_verifier: "v".repeat(129) }, "invalid_grant"],
    ["wrong resource", { resource: `${ORIGIN}/mcp` }, "invalid_target"],
    ["missing resource", { resource: "" }, "invalid_target"],
    ["altered redirect", { redirect_uri: `${REDIRECT}/` }, "invalid_grant"],
    ["another client", { client_id: registerClient({ client_name: "other", redirect_uris: [REDIRECT] }).clientId }, "invalid_grant"],
    ["bad client", { client_id: "ecl_zzz" }, "invalid_client"],
    ["unknown code", { code: "ecd_nope" }, "invalid_grant"],
    ["unsupported grant", { grant_type: "password" }, "unsupported_grant_type"],
  ])("the token endpoint refuses %s and creates nothing", async (_name, over, error) => {
    const h = harness();
    const client = await h.register();
    const code = await h.approve(client);
    const res = await h.exchange(client, code, over);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.rows()).toEqual({ codes: 1, connections: 0, tokens: 0, grants: 0 });
  });

  it("an expired code, a JSON body, a repeated parameter and an oversized body are refused", async () => {
    const h = harness();
    const client = await h.register();
    const code = await h.approve(client);
    expect((await h.call("POST", "/capture-api/v1/oauth/token", { grant_type: "authorization_code" })).body.error).toBe("invalid_request");
    const urlencoded = { "content-type": "application/x-www-form-urlencoded" };
    expect((await h.call("POST", "/capture-api/v1/oauth/token", "grant_type=a&grant_type=b", urlencoded)).body.error).toBe("invalid_request");
    expect((await h.call("POST", "/capture-api/v1/oauth/token", "x=".concat("y".repeat(9000)), urlencoded)).status).toBe(413);
    h.advance(5 * 60_000);
    expect((await h.exchange(client, code)).body.error).toBe("invalid_grant");
    expect(h.rows().connections).toBe(0);
  });

  it.each(["approve", "cancel", "revoke"])("%s needs every same-origin check", async (route) => {
    const h = harness();
    const c = await h.connect();
    const params = await h.authorizeParams(c.client);
    const path = route === "revoke" ? `/api/capture/connections/${c.id}/revoke` : `/api/capture/connect/${route}`;
    const before = h.rows();
    const { origin: _o, ...noOrigin } = HUMAN;
    const { "sec-fetch-site": _s, ...noSite } = HUMAN;
    const { "x-explorer-intent": _i, ...noIntent } = HUMAN;
    for (const headers of [{}, noOrigin, noSite, noIntent, { ...HUMAN, origin: "https://evil.example" }, { ...HUMAN, "sec-fetch-site": "cross-site" }, { ...HUMAN, "x-explorer-intent": "capture-device" }, { ...HUMAN, "content-type": "text/plain" }]) {
      const res = await h.call("POST", path, params, headers as Record<string, string>);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.body.code).toBe("CSRF_REJECTED");
    }
    expect(h.rows()).toEqual(before);
    expect(h.reason()).toBeNull();
  });

  it("a principal without access cannot preview or approve; a bad label is refused", async () => {
    const h = harness();
    const client = await h.register();
    expect((await h.call("POST", "/api/capture/connect/approve", { ...(await h.authorizeParams(client)), label: "x".repeat(61) }, HUMAN)).status).toBe(422);
    h.authorizer.members[LOCAL_USER.principalId] = [];
    for (const [route, headers] of [["preview", {}], ["approve", HUMAN]] as const) {
      expect((await h.call("POST", `/api/capture/connect/${route}`, await h.authorizeParams(client), headers)).body.code).toBe("WORKSPACE_FORBIDDEN");
    }
    expect(h.rows().codes).toBe(0);
  });

  it("at most ten live connections, at approval and again at exchange", async () => {
    const h = harness();
    const client = await h.register();
    for (let i = 0; i < 9; i++) await h.connect(client);
    const [a, b] = [await h.approve(client), await h.approve(client)];
    const results = await Promise.all([h.exchange(client, a), h.exchange(client, b)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(h.rows().connections).toBe(10);
    const full = await h.call("POST", "/api/capture/connect/approve", await h.authorizeParams(client), HUMAN);
    expect(full.status).toBe(409);
    expect(full.body.code).toBe("TOO_MANY_CONNECTIONS");
    expect((await h.call("POST", "/api/capture/connect/preview", await h.authorizeParams(client))).body).toMatchObject({ liveConnections: 10, maxConnections: 10 });
  });
});

describe("AC-C3 a code is used once", () => {
  it("two concurrent exchanges yield one working connection; a later reuse revokes it", async () => {
    const h = harness();
    const client = await h.register();
    const code = await h.approve(client);
    // Both requests read the unspent code before either writes.
    let waiting = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    h.shim.beforeBatch = async () => {
      if (++waiting === 2) open();
      await gate;
    };
    const [a, b] = await Promise.all([h.exchange(client, code), h.exchange(client, code)]);
    h.shim.beforeBatch = undefined;
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(h.rows()).toMatchObject({ connections: 1, tokens: 1, grants: 1 });
    const won = a.status === 200 ? a : b;
    expect(await h.alive(won.body.access_token)).toBe(true);

    h.advance(10 * 60_000); // past the code's life: reuse still counts
    expect((await h.exchange(client, code)).body.error).toBe("invalid_grant");
    expect(h.reason()).toBe("code_reuse");
    expect(await h.alive(won.body.access_token)).toBe(false);
    expect((await h.refresh(client, won.body.refresh_token)).body.error).toBe("invalid_grant");
    expect(h.rows().connections).toBe(1);
  });
});

describe("AC-C4 rolling expiry and rotation", () => {
  it("a refresh at day 29 extends 30 days; 30 days without one expires", async () => {
    const h = harness();
    const c = await h.connect();
    h.advance(29 * DAY);
    const next = await h.refresh(c.client, c.refresh);
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).not.toBe(c.refresh);
    expect((await h.call("GET", "/api/capture/connections")).body.connections[0]).toMatchObject({ state: "active", lastConnectedAt: "2027-01-09T10:00:00.000Z", expiresAt: "2027-02-08T10:00:00.000Z" });
    h.advance(30 * DAY);
    expect((await h.refresh(c.client, next.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await h.call("GET", "/api/capture/connections")).body.connections[0]).toMatchObject({ state: "expired", endedAt: "2027-02-08T10:00:00.000Z", revokeReason: null });
    h.advance(30 * DAY);
    expect((await h.call("GET", "/api/capture/connections")).body.connections).toEqual([]);
  });

  it("is bound to its client and resource; a wrong one changes nothing", async () => {
    const h = harness();
    const c = await h.connect();
    const other = await h.register([REDIRECT], "other");
    expect((await h.refresh(other, c.refresh)).body.error).toBe("invalid_grant");
    expect((await h.refresh(c.client, c.refresh, { resource: `${ORIGIN}/mcp` })).body.error).toBe("invalid_target");
    expect((await h.refresh(c.client, "ecr_unknown")).body.error).toBe("invalid_grant");
    expect(h.count("SELECT count(*) n FROM capture_connection_tokens WHERE used_at IS NOT NULL OR seen_at IS NOT NULL")).toBe(0);
    expect((await h.refresh(c.client, c.refresh)).status).toBe(200);
  });

  it("two refreshes within 60 s both work, even after one successor was used", async () => {
    const h = harness();
    const c = await h.connect();
    const a = await h.refresh(c.client, c.refresh);
    expect(await h.alive(a.body.access_token)).toBe(true);
    h.advance(59_000);
    const b = await h.refresh(c.client, c.refresh);
    expect(b.status).toBe(200);
    expect(await h.alive(a.body.access_token)).toBe(true);
    expect(await h.alive(b.body.access_token)).toBe(true);
    expect((await h.refresh(c.client, a.body.refresh_token)).status).toBe(200);
    expect((await h.refresh(c.client, b.body.refresh_token)).status).toBe(200);
    expect(h.reason()).toBeNull();
  });

  /** Makes N requests read before any of them writes. */
  async function together<T>(h: ReturnType<typeof harness>, run: Array<() => Promise<T>>): Promise<T[]> {
    let waiting = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    h.shim.beforeBatch = async () => {
      if (++waiting === run.length) open();
      await gate;
    };
    const out = await Promise.all(run.map((f) => f()));
    h.shim.beforeBatch = undefined;
    return out;
  }

  it("concurrent refreshes of an unused token both return usable pairs", async () => {
    const h = harness();
    const c = await h.connect();
    const pairs = await together(h, [() => h.refresh(c.client, c.refresh), () => h.refresh(c.client, c.refresh)]);
    for (const p of pairs) {
      expect(p.status).toBe(200);
      expect(await h.alive(p.body.access_token)).toBe(true);
      expect((await h.refresh(c.client, p.body.refresh_token)).status).toBe(200);
    }
    expect(h.reason()).toBeNull();
  });

  it("concurrent retries days after a lost answer both return usable pairs", async () => {
    const h = harness();
    const c = await h.connect();
    const lost = await h.refresh(c.client, c.refresh);
    h.advance(3 * DAY);
    const pairs = await together(h, [() => h.refresh(c.client, c.refresh), () => h.refresh(c.client, c.refresh)]);
    for (const p of pairs) {
      expect(p.status).toBe(200);
      expect(await h.alive(p.body.access_token)).toBe(true);
    }
    for (const p of pairs) expect((await h.refresh(c.client, p.body.refresh_token)).status).toBe(200);
    expect(h.reason()).toBeNull();
    expect((await h.refresh(c.client, lost.body.refresh_token)).body.error).toBe("invalid_grant");
    expect(h.reason()).toBe("token_reuse");
  });

  it("a lost answer: the old token works days later, the unseen pair is dead, the new pair works; twice over", async () => {
    const h = harness();
    const c = await h.connect();
    const lost = await h.refresh(c.client, c.refresh);
    h.advance(5 * DAY);
    const lostAgain = await h.refresh(c.client, c.refresh);
    expect(lostAgain.status).toBe(200);
    h.advance(5 * DAY);
    const next = await h.refresh(c.client, c.refresh);
    expect(next.status).toBe(200);
    expect(h.count("SELECT count(*) n FROM capture_connection_tokens WHERE revoked_at IS NOT NULL")).toBe(2);
    expect(h.count("SELECT count(*) n FROM agent_tool_grants WHERE revoked_at IS NOT NULL")).toBe(2);
    expect(h.reason()).toBeNull();
    expect(await h.alive(next.body.access_token)).toBe(true);
    expect((await h.refresh(c.client, next.body.refresh_token)).status).toBe(200);
    expect(lost.status).toBe(200);
  });

  it("a thief replays a used token before the honest client presented its successor; the honest successor then ends it", async () => {
    const h = harness();
    const c = await h.connect(); // holds A
    const honest = await h.refresh(c.client, c.refresh); // honest B
    h.advance(10 * 60_000);
    const thief = await h.refresh(c.client, c.refresh); // thief replays A and gets C
    expect(thief.status).toBe(200);
    const res = await h.refresh(c.client, honest.body.refresh_token);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
    expect(h.reason()).toBe("token_reuse");
    expect(await h.alive(thief.body.access_token)).toBe(false);
    expect((await h.refresh(c.client, thief.body.refresh_token)).body.error).toBe("invalid_grant");
    expect(h.count("SELECT count(*) n FROM agent_tool_grants WHERE revoked_at IS NULL")).toBe(0);
  });

  it("a successor replaced while its own request was on the way still ends the connection", async () => {
    const h = harness();
    const c = await h.connect();
    const honest = await h.refresh(c.client, c.refresh);
    h.advance(10 * 60_000);
    // Honest B has been read as unrevoked when the replay of A replaces it, just before B's batch runs.
    h.shim.beforeBatch = async () => {
      h.shim.beforeBatch = undefined;
      expect((await h.refresh(c.client, c.refresh)).status).toBe(200);
    };
    expect((await h.refresh(c.client, honest.body.refresh_token)).body.error).toBe("invalid_grant");
    expect(h.reason()).toBe("token_reuse");
    expect(h.count("SELECT count(*) n FROM agent_tool_grants WHERE revoked_at IS NULL")).toBe(0);
  });

  it.each(["refresh token", "access token"])("reuse after a successor's %s was presented revokes the connection", async (how) => {
    const h = harness();
    const c = await h.connect();
    const next = await h.refresh(c.client, c.refresh);
    let current = next.body.access_token as string;
    if (how === "refresh token") current = (await h.refresh(c.client, next.body.refresh_token)).body.access_token;
    else expect(await h.alive(current)).toBe(true);
    h.advance(61_000);
    const reuse = await h.refresh(c.client, c.refresh);
    expect(reuse.status).toBe(400);
    expect(reuse.body.error).toBe("invalid_grant");
    expect(h.reason()).toBe("token_reuse");
    expect(await h.alive(current)).toBe(false);
    expect(h.count("SELECT count(*) n FROM agent_tool_grants WHERE revoked_at IS NULL")).toBe(0);
    expect((await h.refresh(c.client, next.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await h.call("GET", "/api/capture/connections")).body.connections[0]).toMatchObject({ state: "revoked", revokeReason: "token_reuse" });
  });

  it.each(["refresh", "authenticate"])("a principal who lost access loses the connection at %s", async (at) => {
    const h = harness();
    const c = await h.connect();
    h.authorizer.members[LOCAL_USER.principalId] = [];
    if (at === "refresh") expect((await h.refresh(c.client, c.refresh)).body.error).toBe("invalid_grant");
    else await expect(h.service.authenticate(c.access)).rejects.toMatchObject({ code: "GRANT_REVOKED", status: 401 });
    expect(h.reason()).toBe("access_lost");
    h.authorizer.members[LOCAL_USER.principalId] = ["default"];
    expect(await h.alive(c.access)).toBe(false);
    expect((await h.refresh(c.client, c.refresh)).body.error).toBe("invalid_grant");
  });

  it("an access token lives one hour", async () => {
    const h = harness();
    const c = await h.connect();
    h.advance(3_600_000);
    await expect(h.service.authenticate(c.access)).rejects.toMatchObject({ code: "GRANT_EXPIRED" });
    expect((await h.refresh(c.client, c.refresh)).status).toBe(200);
  });
});

describe("what the web app is told (§8.3: offer the connect instruction only when both switches are on)", () => {
  it.each<[boolean, boolean, boolean]>([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])("capture %s, connect %s: captureConnect %s", async (enabled, connect, offered) => {
    const { body } = await harness({ enabled, connect }).call("GET", "/api/capabilities");
    expect(body.captureConnect === true).toBe(offered);
  });
});

describe("AC-C5 revoke", () => {
  it.each(["owner", "refresh token", "access token"])("by %s ends one connection at once and leaves the others", async (how) => {
    const h = harness();
    const a = await h.connect();
    const b = await h.connect();
    if (how === "owner") {
      const res = await h.call("POST", `/api/capture/connections/${a.id}/revoke`, {}, HUMAN);
      expect(res.body.connection).toMatchObject({ id: a.id, state: "revoked", revokeReason: "owner" });
    } else {
      const res = await h.form("/capture-api/v1/oauth/revoke", { token: how === "refresh token" ? a.refresh : a.access, client_id: a.client });
      expect(res.status).toBe(200);
    }
    expect(h.reason(a.id)).toBe(how === "owner" ? "owner" : "client");
    expect(await h.alive(a.access)).toBe(false);
    expect((await h.refresh(a.client, a.refresh)).body.error).toBe("invalid_grant");
    expect(await h.alive(b.access)).toBe(true);
    expect((await h.refresh(b.client, b.refresh)).status).toBe(200);
    // Idempotent, and the first reason stays.
    await h.call("POST", `/api/capture/connections/${a.id}/revoke`, {}, HUMAN);
    expect(h.reason(a.id)).toBe(how === "owner" ? "owner" : "client");
  });

  it("an unknown token answers 200 and a missing one is invalid_request; an unknown connection is 404", async () => {
    const h = harness();
    const a = await h.connect();
    expect((await h.form("/capture-api/v1/oauth/revoke", { token: "ecr_nope" })).status).toBe(200);
    expect((await h.form("/capture-api/v1/oauth/revoke", {})).body.error).toBe("invalid_request");
    expect((await h.call("POST", "/api/capture/connections/con_nope/revoke", {}, HUMAN)).status).toBe(404);
    h.shim.sqlite.prepare("UPDATE capture_connections SET workspace_id = 'elsewhere'").run();
    expect((await h.call("POST", `/api/capture/connections/${a.id}/revoke`, {}, HUMAN)).status).toBe(404);
  });

  it.each(["connect", "api"] as const)("with the %s switch off the public routes stop, and the owner can still list and revoke", async (which) => {
    const h = harness();
    const a = await h.connect();
    h.switches[which] = false;
    for (const path of ["/.well-known/oauth-protected-resource/capture-api/v1/mcp", "/.well-known/oauth-authorization-server/capture-api/v1/oauth"]) {
      expect((await h.call("GET", path)).status, path).toBe(404);
    }
    for (const res of [
      await h.call("POST", "/capture-api/v1/oauth/register", { client_name: "x", redirect_uris: [REDIRECT] }),
      await h.refresh(a.client, a.refresh),
      await h.form("/capture-api/v1/oauth/revoke", { token: a.refresh }),
    ]) {
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("CAPTURE_DISABLED");
    }
    for (const [route, headers] of [["preview", {}], ["approve", HUMAN], ["cancel", HUMAN]] as const) {
      expect((await h.call("POST", `/api/capture/connect/${route}`, await h.authorizeParams(a.client), headers)).body.code).toBe("CAPTURE_DISABLED");
    }
    expect((await h.call("GET", "/api/capture/connections")).body.connections).toHaveLength(1);
    expect((await h.call("POST", `/api/capture/connections/${a.id}/revoke`, {}, HUMAN)).status).toBe(200);
    h.switches[which] = true;
    expect(await h.alive(a.access)).toBe(false);
    expect((await h.refresh(a.client, a.refresh)).body.error).toBe("invalid_grant");
  });

  it("is off by default in the deployed entry, needs both switches, HTTPS off localhost, and keeps human routes behind Access", async () => {
    const shim = new D1Shim();
    const app = createApp(accessAuth(), { capture: deployedCaptureOptions() });
    const get = (vars: Record<string, string>, url: string) => app.request(url, {}, { DB: shim.asD1Database(), ...vars } as unknown as Env);
    const meta = "https://explorer.example/.well-known/oauth-authorization-server/capture-api/v1/oauth";
    expect((await get({ CAPTURE_API_ENABLED: "true" }, meta)).status).toBe(404);
    expect((await get({ CAPTURE_CONNECT_ENABLED: "true" }, meta)).status).toBe(404);
    const both = { CAPTURE_API_ENABLED: "true", CAPTURE_CONNECT_ENABLED: "1" };
    const on = await get(both, meta);
    expect(on.status).toBe(200);
    expect(((await on.json()) as { issuer: string }).issuer).toBe("https://explorer.example/capture-api/v1/oauth");
    expect((await get(both, meta.replace("https", "http"))).status).toBe(403);
    expect((await get(both, "https://explorer.example/api/capture/connections")).status).toBeGreaterThanOrEqual(401);
  });
});

describe("AC-C7 (C1 part) the two capture credentials stay apart", () => {
  it("a connection grant opens no other route and is not in the one-shot lists", async () => {
    const h = harness();
    const c = await h.connect();
    const bearer = { authorization: `Bearer ${c.access}` };
    for (const [method, path] of [["POST", "/capture-api/v1/captures"], ["GET", "/capture-api/v1/captures/x"], ["DELETE", "/capture-api/v1/grant"]] as const) {
      const res = await h.call(method, path, method === "POST" ? "{}" : undefined, bearer);
      expect(res.status, path).toBe(401);
      expect(res.body.error.code).toBe("TOKEN_INVALID");
    }
    expect((await h.call("GET", "/api/v1/tools", undefined, bearer)).body.code).toBe("GRANT_PRINCIPAL_MISMATCH");
    expect((await h.call("POST", "/api/v1/tools/graph_search", { query: "x" }, bearer)).status).toBe(403);
    expect((await h.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer)).status).toBe(403);
    expect(h.count("SELECT count(*) n FROM captures")).toBe(0);
    expect((await h.call("GET", "/api/capture/grants")).body.grants).toEqual([]);
    const grantId = (h.shim.sqlite.prepare("SELECT id FROM agent_tool_grants").get() as { id: string }).id;
    expect((await h.call("POST", `/api/capture/grants/${grantId}/revoke`, {}, { ...HUMAN, "x-explorer-intent": "capture-device" })).status).toBe(404);
    expect(await h.alive(c.access)).toBe(true);
  });

  it("a device grant and a read grant are not connection bearers", async () => {
    const h = harness();
    await h.call("GET", "/api/revisions/head");
    const start = await h.call("POST", "/capture-api/v1/device", { client: { name: "codex" } });
    const id = (await h.call("POST", "/api/capture/device/lookup", { userCode: start.body.userCode })).body.request.id;
    await h.call("POST", `/api/capture/device/${id}/approve`, { userCode: start.body.userCode }, { ...HUMAN, "x-explorer-intent": "capture-device" });
    h.advance(6_000);
    const device = (await h.call("POST", "/capture-api/v1/token", { deviceCode: start.body.deviceCode })).body.accessToken as string;
    const read = (await h.call("POST", "/api/v1/grants", { tools: ["graph_search"] })).body.token as string;
    for (const token of [device, read, "egt_" + "a".repeat(43)]) await expect(h.service.authenticate(token)).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    // Revoking through OAuth never touches a grant without a connection.
    expect((await h.form("/capture-api/v1/oauth/revoke", { token: device })).status).toBe(200);
    expect(h.count("SELECT count(*) n FROM agent_tool_grants WHERE revoked_at IS NOT NULL")).toBe(0);
  });
});

describe("Connected tools list (§8.2)", () => {
  it("never drops a live connection behind more than a page of newer ended ones", async () => {
    const h = harness();
    const live = await h.connect();
    h.advance(1_000);
    const insert = h.shim.sqlite.prepare(
      `INSERT INTO capture_connections (id, workspace_id, principal_id, client_id, client_name, label, created_at, last_refreshed_at, expires_at, revoked_at, revoke_reason)
       SELECT ?, workspace_id, principal_id, client_id, client_name, label, ?, ?, expires_at, ?, 'owner' FROM capture_connections WHERE id = ?`,
    );
    const at = h.now().toISOString();
    for (let i = 0; i < 120; i++) insert.run(`con_ended_${i}`, at, at, at, live.id);
    const { connections } = (await h.call("GET", "/api/capture/connections")).body;
    expect(connections).toHaveLength(100);
    expect(connections[0]).toMatchObject({ id: live.id, state: "active" });
  });
});

describe("purge (§7)", () => {
  it("drops codes after a day, grants a day after expiry and tokens 30 days after the end; a live connection keeps its hashes", async () => {
    const h = harness();
    const live = await h.connect();
    const dead = await h.connect();
    await h.service.revoke("default", dead.id);
    const purge = () => purgeConnectData(new D1SqlDatabase(h.env.DB), h.now());
    h.advance(3_600_000 + DAY + 1);
    await purge();
    expect(h.rows()).toEqual({ codes: 0, connections: 2, tokens: 2, grants: 0 });
    await h.refresh(live.client, live.refresh);
    h.advance(29 * DAY);
    await purge();
    expect(h.count("SELECT count(*) n FROM capture_connection_tokens WHERE connection_id = ?", dead.id)).toBe(0);
    expect(h.count("SELECT count(*) n FROM capture_connection_tokens WHERE connection_id = ?", live.id)).toBe(2);
    expect(h.rows().connections).toBe(2);
  });
});

describe("AC-C11 token hygiene and migration", () => {
  it("stores, logs, audits and exports no plaintext token or code", async () => {
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args) => void logs.push(args.map(String).join(" "))));
    try {
      const h = harness();
      await h.call("GET", "/api/revisions/head");
      const c = await h.connect();
      const next = await h.refresh(c.client, c.refresh);
      await h.service.authenticate(next.body.access_token);
      await h.exchange(c.client, c.code);
      await h.form("/capture-api/v1/oauth/revoke", { token: next.body.refresh_token });
      const tables = h.shim.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      const dump = tables.map((t) => JSON.stringify(h.shim.sqlite.prepare(`SELECT * FROM ${t.name}`).all())).join("\n");
      const res = await h.app.request(`${ORIGIN}/api/interchange/archive?acknowledgeSensitive=1`, {}, h.env);
      expect(res.status).toBe(200);
      const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
      const archive = Object.entries(files).map(([name, bytes]) => name + "\n" + strFromU8(bytes)).join("\n");
      expect(Object.keys(files)).toContain("manifest.json");
      const list = await h.call("GET", "/api/capture/connections");
      for (const text of [dump, logs.join("\n"), JSON.stringify(list.body), archive]) expect(text).not.toMatch(/(egt|ecr|ecd)_[A-Za-z0-9_-]{8,}/);
      // No connection table reaches the archive either (hashes included).
      for (const row of h.shim.sqlite.prepare("SELECT token_hash h FROM capture_connection_tokens UNION SELECT code_hash FROM capture_oauth_codes").all() as Array<{ h: string }>) expect(archive).not.toContain(row.h);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("0012 applies to a fresh and to an upgraded database, and keeps existing grants", () => {
    const dir = join(import.meta.dirname, "..", "migrations");
    const files = readdirSync(dir).sort();
    const MIGRATION = "0012_capture_connections.sql";
    expect(files.filter((f) => f.startsWith("0012"))).toEqual([MIGRATION]);
    const at = (upTo: string) => {
      const db = new DatabaseSync(":memory:");
      for (const f of files) if (f <= upTo) db.exec(readFileSync(join(dir, f), "utf8"));
      return db;
    };
    const schema = (db: DatabaseSync) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    const upgraded = at("0011_agent_capture.sql");
    upgraded
      .prepare(
        `INSERT INTO agent_tool_grants (id, token_hash, workspace_id, principal_id, tools, revision_seq, revision_id, run_issuer, audience, max_calls, max_response_bytes, max_call_ms, created_at, expires_at)
         VALUES ('g1', 'h', 'default', 'p', '[]', 0, 'none', 'local', 'a', 1, 1, 1, 'c', 'e')`,
      )
      .run();
    upgraded.exec(readFileSync(join(dir, MIGRATION), "utf8"));
    expect(upgraded.prepare("SELECT connection_id FROM agent_tool_grants").get()).toEqual({ connection_id: null });
    expect(schema(upgraded)).toEqual(schema(at(MIGRATION)));
  });
});
