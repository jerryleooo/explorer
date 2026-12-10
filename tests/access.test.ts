import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Hono } from "hono";
import { SignJWT, UnsecuredJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import deployed from "../worker/index";
import { accessAuth, type AccessBindings, type Identity } from "../worker/auth/access";

const ISSUER = "https://team.cloudflareaccess.com";
const AUD = "app-audience-tag";
const EMAIL = "jerry@example.com";
const env: AccessBindings = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAIL: EMAIL };

let signing: CryptoKeyPair;
let other: CryptoKeyPair;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  signing = await generateKeyPair("RS256", { extractable: true });
  other = await generateKeyPair("RS256", { extractable: true });
  const jwk: JWK = { ...(await exportJWK(signing.publicKey)), kid: "team-key-1", alg: "RS256", use: "sig" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

const sign = (over: { key?: CryptoKey; kid?: string; iss?: string; aud?: string; email?: string; exp?: string | number; nbf?: string | number } = {}) =>
  new SignJWT({ email: over.email ?? EMAIL })
    .setProtectedHeader({ alg: "RS256", kid: over.kid ?? "team-key-1" })
    .setIssuer(over.iss ?? ISSUER)
    .setAudience(over.aud ?? AUD)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime(over.exp ?? "5m")
    .setNotBefore(over.nbf ?? "0s")
    .sign(over.key ?? signing.privateKey);

function appWith(bindings: AccessBindings = env) {
  const app = new Hono<{ Bindings: AccessBindings; Variables: { identity: Identity } }>();
  app.use(accessAuth({ keys: () => jwks, clockToleranceSeconds: 5 }));
  app.get("/api/ping", (c) => c.json({ ok: true, as: c.var.identity.email }));
  return (token?: string) => app.request("/api/ping", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} }, bindings);
}

describe("Cloudflare Access assertion (§13.4)", () => {
  it("accepts a valid assertion for the single allowed identity", async () => {
    const res = await appWith()(await sign());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, as: EMAIL });
  });

  it("rejects: missing assertion, bad signature, key not in the team set, wrong issuer, wrong audience, expired, not yet valid", async () => {
    const call = appWith();
    expect((await call()).status).toBe(401);
    expect((await call(await sign({ key: other.privateKey }))).status).toBe(401); // right kid, wrong signature
    expect((await call(await sign({ kid: "unknown-kid" }))).status).toBe(401);
    expect((await call(await sign({ iss: "https://evil.cloudflareaccess.com" }))).status).toBe(401);
    expect((await call(await sign({ aud: "someone-elses-app" }))).status).toBe(401);
    expect((await call(await sign({ exp: Math.floor(Date.now() / 1000) - 600 }))).status).toBe(401);
    expect((await call(await sign({ nbf: Math.floor(Date.now() / 1000) + 600 }))).status).toBe(401);
    expect((await call("not-a-jwt")).status).toBe(401);
  });

  it("rejects alg none and HMAC", async () => {
    const call = appWith();
    const none = new UnsecuredJWT({ email: EMAIL }).setIssuer(ISSUER).setAudience(AUD).setExpirationTime("5m").encode();
    expect((await call(none)).status).toBe(401);
    const hs = await new SignJWT({ email: EMAIL })
      .setProtectedHeader({ alg: "HS256", kid: "team-key-1" })
      .setIssuer(ISSUER)
      .setAudience(AUD)
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("shared-secret-shared-secret-shared-secret"));
    expect((await call(hs)).status).toBe(401);
  });

  it("rejects a valid assertion for a different identity", async () => {
    const res = await appWith()(await sign({ email: "mallory@example.com" }));
    expect(res.status).toBe(403);
  });

  it("fails closed with 503 when any configuration is missing", async () => {
    const token = await sign();
    for (const missing of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ACCESS_ALLOWED_EMAIL"] as const) {
      const res = await appWith({ ...env, [missing]: undefined })(token);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "AUTH_NOT_CONFIGURED" });
    }
  });
});

describe("deployed entry (worker/index.ts) deployment-config matrix", () => {
  const call = (bindings: Record<string, unknown>, headers: Record<string, string> = {}, url = "https://explorer.example.com/api/graph") =>
    (deployed as unknown as Hono).request(url, { headers }, bindings);

  it("rejects when nothing is configured", async () => {
    const res = await call({});
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "AUTH_NOT_CONFIGURED" });
  });

  it("an EXPLORER_LOCAL_DEV-style variable does not open it", async () => {
    for (const flag of ["EXPLORER_LOCAL_DEV", "LOCAL_DEV", "DEV", "DISABLE_AUTH"]) {
      const res = await call({ [flag]: "1", ACCESS_AUD: undefined });
      expect(res.status).toBe(503);
    }
    const res = await call({ EXPLORER_LOCAL_DEV: "true" }, { "Cf-Access-Jwt-Assertion": "x.y.z" });
    expect(res.status).toBe(503);
  });

  it("valid configuration but no assertion (e.g. a workers.dev or preview URL) is 401", async () => {
    const bindings = { ...env };
    expect((await call(bindings)).status).toBe(401);
    expect((await call(bindings, {}, "https://explorer.account.workers.dev/api/conversation")).status).toBe(401);
    expect((await call(bindings, {}, "https://abc123-explorer.account.workers.dev/api/conversation/turns")).status).toBe(401);
    expect((await call(bindings, { "Cf-Access-Jwt-Assertion": "garbage" })).status).toBe(401);
  });
});

describe("the deployed bundle cannot reach the dev entry", () => {
  const root = join(import.meta.dirname, "..");
  function graphFrom(entry: string): Set<string> {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:import|export)[^"';]*?from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g)) {
        const spec = (m[1] ?? m[2])!;
        const base = resolve(dirname(file), spec);
        for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base]) {
          try {
            readFileSync(candidate);
            visit(candidate);
            break;
          } catch {
            /* try next */
          }
        }
      }
    };
    visit(entry);
    return seen;
  }

  it("worker/index.ts imports neither worker/dev.ts nor the local identity adapter", () => {
    const files = [...graphFrom(join(root, "worker/index.ts"))].map((f) => f.replace(`${root}/`, ""));
    expect(files).toContain("worker/auth/access.ts");
    expect(files).not.toContain("worker/dev.ts");
    expect(files).not.toContain("worker/auth/localIdentity.ts");
    expect(files).not.toContain("worker/devAi.ts");
    expect(files).not.toContain("worker/demo.ts");
  });

  it("only the dev harness selects the dev entry", () => {
    expect(readFileSync(join(root, "wrangler.jsonc"), "utf8")).toMatch(/"main":\s*"worker\/index\.ts"/);
    expect(readFileSync(join(root, "wrangler.dev.jsonc"), "utf8")).toMatch(/"main":\s*"worker\/dev\.ts"/);
    const vite = readFileSync(join(root, "vite.config.ts"), "utf8");
    // Only `vite dev` picks a local entry (the plain dev entry, or the #29 sample-workspace entry); `vite build` never does.
    expect(vite).toMatch(/command === "serve"\s*\?\s*\{\s*configPath:\s*devConfig\b/);
    expect(vite).toMatch(/devConfig\s*=\s*process\.env\.EXPLORER_DEMO === "1"\s*\?\s*"\.\/wrangler\.demo\.jsonc"\s*:\s*"\.\/wrangler\.dev\.jsonc"/);
    expect(readFileSync(join(root, "wrangler.demo.jsonc"), "utf8")).toMatch(/"main":\s*"worker\/demo\.ts"/);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.deploy).not.toContain("wrangler.dev");
    expect(pkg.scripts.build).not.toContain("dev");
  });

  it("a production build, when present, contains the Access gate and no local identity", () => {
    let bundle: string;
    try {
      bundle = readFileSync(join(root, "dist/explorer/index.js"), "utf8");
    } catch {
      return; // `pnpm build` has not been run in this checkout; the import-graph check above still applies
    }
    expect(bundle).toContain("AUTH_NOT_CONFIGURED");
    expect(bundle).not.toContain("local-dev@explorer.invalid");
    expect(bundle).not.toContain("local development stand-in");
  });
});
