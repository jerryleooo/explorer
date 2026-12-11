import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { GrantStore, agentaabEndUserId, runtimeUserHash } from "../src/agentTools/grantStore";
import { createApp } from "../worker/app";
import { accessAuth } from "../worker/auth/access";
import { deployedToolsOptions } from "../worker/auth/deployedTools";
import { D1Shim } from "./d1Shim";
import { builtFixture, openFixtureCopy } from "./fixtures/retrievalDb";

const ISSUER = "https://team.cloudflareaccess.com";
const MAIN_AUD = "main-app-aud";
const TOOLS_AUD = "tools-app-aud";
const EMAIL = "jerry@example.com";
const CLIENT = "client-id-1.access";
let jwks: ReturnType<typeof createLocalJWKSet>;
let key: CryptoKeyPair;

beforeAll(async () => {
  key = await generateKeyPair("RS256", { extractable: true });
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" } as JWK] });
  await builtFixture();
}, 120_000);

const sign = (claims: Record<string, unknown>, aud: string) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const userToken = (email = EMAIL) => sign({ email, sub: "u1" }, MAIN_AUD);
const serviceToken = (over: Record<string, unknown> = {}, aud = TOOLS_AUD) => sign({ common_name: CLIENT, ...over }, aud);

async function setup(config: Record<string, string>) {
  const { db } = await openFixtureCopy();
  const shim = new D1Shim({ sqlite: db.db, skipMigrations: true });
  const env = { DB: shim.asD1Database(), ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: MAIN_AUD, ACCESS_ALLOWED_EMAIL: EMAIL, AGENT_API_ENABLED: "1", ...config } as unknown as Env;
  const opts = { keys: () => jwks };
  const app = createApp(accessAuth(opts), { tools: deployedToolsOptions(opts) });
  const store = new GrantStore(db);
  const req = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(`http://localhost${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }, env);
  return { req, store };
}
const code = async (r: Response) => [r.status, ((await r.json()) as any).code] as const;
const access = (t: string) => ({ "Cf-Access-Jwt-Assertion": t });

describe("tool-route caller classes (§3.2, §3.3, §11.3)", () => {
  it("production configuration: the service caller is disabled; every service assertion is 403, user assertions work", async () => {
    const { req, store } = await setup({});
    const svc = await serviceToken();
    expect(await code(await req("GET", "/api/v1/tools", access(svc)))).toEqual([403, "FORBIDDEN"]);
    expect(await code(await req("POST", "/api/v1/grants", access(svc), { tools: ["graph_search"] }))).toEqual([403, "FORBIDDEN"]);
    expect(await code(await req("GET", "/api/graph", access(svc)))).toEqual([403, "FORBIDDEN"]);
    // Jerry mints and uses a local grant on the tool routes with his user assertion.
    const minted = await req("POST", "/api/v1/grants", access(await userToken()), { tools: ["graph_search"] });
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    const ok = await req("GET", "/api/v1/tools", { ...access(await userToken()), authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    void store;
  });

  it("fails closed without Access configuration or with the tool routes off", async () => {
    const off = await setup({ AGENT_API_ENABLED: "0" });
    expect(await code(await off.req("GET", "/api/v1/tools", access(await userToken())))).toEqual([503, "AGENT_API_DISABLED"]);
    const unconfigured = await setup({ ACCESS_AUD: "" });
    expect(await code(await unconfigured.req("GET", "/api/v1/tools", {}))).toEqual([503, "AUTH_NOT_CONFIGURED"]);
    const none = await setup({});
    expect(await code(await none.req("GET", "/api/v1/tools", {}))).toEqual([401, "UNAUTHENTICATED"]);
    // Only the CF-Access-Client-* headers: ignored.
    expect(await code(await none.req("GET", "/api/v1/tools", { "CF-Access-Client-Id": CLIENT, "CF-Access-Client-Secret": "s" }))).toEqual([401, "UNAUTHENTICATED"]);
  });

  describe("isolated test environment configuration", () => {
    const cfg = { ACCESS_TOOLS_AUD: TOOLS_AUD, ACCESS_SERVICE_CLIENT_IDS: CLIENT };

    it("accepts the service token on tool routes only, and only with a grant", async () => {
      const { req, store } = await setup(cfg);
      const svc = access(await serviceToken());
      expect(await code(await req("GET", "/api/v1/tools", svc))).toEqual([401, "TOKEN_MISSING"]);
      expect(await code(await req("POST", "/api/v1/grants", svc, { tools: ["graph_search"] }))).toEqual([403, "FORBIDDEN"]);
      expect(await code(await req("GET", "/api/graph", svc))).toEqual([403, "FORBIDDEN"]);
      expect(await code(await req("GET", "/api/v1/grants/grt_x", svc))).toEqual([403, "FORBIDDEN"]);

      const userHash = await runtimeUserHash("app-x", await agentaabEndUserId(EMAIL));
      const g = await store.mint({ workspaceId: "default", principalId: EMAIL, tools: ["graph_get_nodes"], runRef: { issuer: "agentaab", appSlug: "app-x", agentaabUserHash: userHash, runId: "run_1" } });
      const headers = { ...svc, authorization: `Bearer ${g.token}`, "x-agentaab-run-id": "run_1", "x-agentaab-user-hash": userHash, "x-agentaab-tool-call-id": "tc_1" };
      const res = await req("POST", "/api/v1/tools/graph_get_nodes", headers, { ids: ["hub"] });
      expect(res.status).toBe(200);
      // Jerry's user assertion is never an agentaab dispatcher (§4.5).
      expect(await code(await req("POST", "/api/v1/tools/graph_get_nodes", { ...headers, ...access(await userToken()) }, { ids: ["hub"] }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    });

    it("rejects: unlisted common_name, the main audience, an email-bearing assertion, another identity", async () => {
      const { req } = await setup(cfg);
      expect(await code(await req("GET", "/api/v1/tools", access(await serviceToken({ common_name: "other-client" }))))).toEqual([403, "FORBIDDEN"]);
      expect(await code(await req("GET", "/api/v1/tools", access(await serviceToken({ email: EMAIL }))))).toEqual([403, "FORBIDDEN"]);
      expect(await code(await req("GET", "/api/v1/tools", access(await userToken("mallory@example.com"))))).toEqual([403, "FORBIDDEN"]);
      expect(await code(await req("GET", "/api/v1/tools", access(await serviceToken({}, MAIN_AUD))))).toEqual([403, "FORBIDDEN"]);
    });

    it("the service caller can bind a grant it holds but never mint one", async () => {
      const { req, store } = await setup(cfg);
      const userHash = await runtimeUserHash("app-x", await agentaabEndUserId(EMAIL));
      const g = await store.mint({ workspaceId: "default", principalId: EMAIL, tools: ["graph_get_nodes"], clientRunId: "crid_12345678", runRef: { issuer: "agentaab", appSlug: "app-x", agentaabUserHash: userHash } });
      const h = { ...access(await serviceToken()), authorization: `Bearer ${g.token}`, "x-agentaab-run-id": "run_7", "x-agentaab-user-hash": userHash };
      const bound = await req("POST", `/api/v1/grants/${g.grant.id}/bind`, h, { run_id: "run_7", client_run_id: "crid_12345678", bind_secret: g.bindSecret, app_slug: "app-x", runtime_user_hash: userHash });
      expect(bound.status).toBe(200);
      expect(await code(await req("POST", "/api/v1/grants", access(await serviceToken()), { tools: ["graph_search"] }))).toEqual([403, "FORBIDDEN"]);
    });
  });
});
