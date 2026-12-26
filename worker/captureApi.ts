import type { Context, Hono } from "hono";
import { assertUsable, extractBearer } from "../src/agentTools/authorize";
import { CAPTURE_TOOL } from "../src/agentTools/catalog";
import { sha256Hex } from "../src/agentTools/canonical";
import { BEARER_CHALLENGE_CODES, ToolError } from "../src/agentTools/errors";
import { GrantStore, type CallIdentity } from "../src/agentTools/grantStore";
import type { ToolGrant, VerifiedCaller, WorkspaceAuthorizer } from "../src/agentTools/types";
import { CaptureService } from "../src/capture/captureService";
import { DeviceFlowService } from "../src/capture/deviceFlow";
import { CaptureError } from "../src/capture/errors";
import { CAPTURE_FORMAT_VERSION, CAPTURE_LIMITS, SUPPORTED_CAPTURE_VERSIONS } from "../src/capture/limits";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import type { AppEnv } from "./app";
import { singleUserAuthorizer } from "./auth/deployedTools";
import { factsOf, newCallId, readBodyCapped } from "./tools";

/**
 * The capture route class (#42 §5.5). It is mounted on the root app under `/capture-api/v1` only, outside `/api`, so no
 * Access middleware runs on it and an Access assertion is never read: the grant bearer is the only credential. Whatever the
 * edge lets through, a grant is required except `device`, `token` and `limits`, which expose nothing.
 */
export interface CaptureApiOptions {
  /** `CAPTURE_API_ENABLED` in the deployed entry (default off); always on in `worker/dev.ts`. */
  enabled(env: AppEnv["Bindings"]): boolean;
  /** `CAPTURE_CONNECT_ENABLED` (#110 slice C, default off). Persistent connections need this and `enabled`. */
  connectEnabled?(env: AppEnv["Bindings"]): boolean;
  /** Who may still use a workspace; rechecked for every connection (§5.4). Without one, no connection is accepted. */
  authorizer?(env: AppEnv["Bindings"]): WorkspaceAuthorizer;
  /** The dev entry may serve plain HTTP on localhost; everything else must be HTTPS. */
  now?: () => Date;
  random?: (n: number) => Uint8Array;
  /** Dev entry only (#95 §16.7): shortens the device request lifetime so the expiry path can be tested. Absent in the deployed entry. */
  deviceTtlS?(env: AppEnv["Bindings"]): number | undefined;
}

export const DISABLED_CAPTURE: CaptureApiOptions = { enabled: () => false };
const switchOn = (value: string | undefined): boolean => ["1", "true"].includes((value ?? "").trim().toLowerCase());
export const deployedCaptureOptions = (): CaptureApiOptions => ({
  enabled: (env) => switchOn(env.CAPTURE_API_ENABLED),
  connectEnabled: (env) => switchOn(env.CAPTURE_CONNECT_ENABLED),
  authorizer: (env) => singleUserAuthorizer(env.ACCESS_ALLOWED_EMAIL),
});
export const localCaptureOptions = (): CaptureApiOptions => ({ enabled: () => true, connectEnabled: () => true });

const REJECT_CODES = ["SCHEMA_INVALID", "UNSUPPORTED_VERSION", "POSSIBLE_SECRET", "NOTHING_READABLE", "INPUT_TOO_LARGE"];
const REJECTS_PER_MINUTE = 20;
const STATUS_PER_MINUTE = 30;

function envelope(code: string, message: string, retryable: boolean, retryAfterSeconds: number | null, details?: unknown[]) {
  return { error: { code, message: message.slice(0, 300), retryable, retryAfterSeconds, ...(details ? { details } : {}) } };
}

function fail(c: Context, err: unknown): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (err instanceof ToolError) {
    if (BEARER_CHALLENGE_CODES.has(err.code)) headers["WWW-Authenticate"] = 'Bearer error="invalid_token"';
    const retryable = err.code === "PARALLEL_LIMIT";
    if (err.retryAfterSeconds !== undefined) headers["Retry-After"] = String(err.retryAfterSeconds);
    return c.json(envelope(err.code, err.message, retryable, err.retryAfterSeconds ?? null), err.status as 400, headers);
  }
  if (err instanceof CaptureError) {
    if (err.retryAfterSeconds !== null) headers["Retry-After"] = String(err.retryAfterSeconds);
    else if (err.retryable) headers["Retry-After"] = "5";
    return c.json(envelope(err.code, err.message, err.retryable, err.retryAfterSeconds ?? (err.retryable ? 5 : null), err.details), err.status, headers);
  }
  console.error(err);
  return c.json(envelope("INTERNAL_ERROR", "internal error", true, 5), 500, { ...headers, "Retry-After": "5" });
}

export function secureTransport(c: Context): void {
  const url = new URL(c.req.url);
  if (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  throw new CaptureError("Capture routes require HTTPS.", 403, "INSECURE_TRANSPORT");
}

function gate(c: Context<AppEnv>, options: CaptureApiOptions): void {
  if (!options.enabled(c.env)) throw new CaptureError("Agent capture is switched off.", 503, "CAPTURE_DISABLED");
  secureTransport(c);
}

const callerOf = (grant: ToolGrant): VerifiedCaller => ({ kind: "service", principalId: `capture:${grant.id}` });

async function jsonBody(c: Context, max: number): Promise<Record<string, unknown>> {
  const text = await readBodyCapped(c.req.raw, max);
  if (text.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // falls through
  }
  throw new CaptureError("The request body must be a JSON object.", 422, "SCHEMA_INVALID", [{ path: "(body)", reason: "invalid_json" }]);
}

export function registerCaptureApi(root: Hono<AppEnv>, options: CaptureApiOptions): void {
  const now = options.now ?? (() => new Date());
  const ctx = (env: AppEnv["Bindings"]) => {
    const db = new D1SqlDatabase(env.DB);
    return { db, store: new GrantStore(db, { now, random: options.random }), device: new DeviceFlowService(db, { now, random: options.random, ttlS: options.deviceTtlS?.(env) }) };
  };

  /** Bearer → grant, every §4.4 check that applies to a capture grant. The request body is not read yet. */
  async function authenticate(c: Context<AppEnv>, store: GrantStore): Promise<ToolGrant> {
    const facts = factsOf(c);
    const token = extractBearer(facts);
    const grant = await store.getByToken(token);
    // A read grant, an unknown token and a capture grant of another class all look the same.
    // A persistent connection's grant belongs to the MCP endpoint only (#110 slice C §5.5).
    if (!grant || grant.runIssuer !== "capture" || grant.connectionId) throw new ToolError("TOKEN_INVALID");
    assertUsable(grant, now());
    if (!grant.tools.includes(CAPTURE_TOOL)) throw new ToolError("TOOL_NOT_GRANTED");
    return grant;
  }

  const call = (grant: ToolGrant, tool: string, argsDigest: string, id = newCallId()): CallIdentity => ({ callId: id, toolCallId: null, caller: callerOf(grant), transport: "rest", tool, argsDigest, runId: null });

  /** Counted from audit rows, so the limits survive restarts and need no extra column. */
  async function recentCount(db: D1SqlDatabase, grant: ToolGrant, tool: string, statuses?: string[]): Promise<number> {
    const since = new Date(now().getTime() - 60_000).toISOString();
    const row = await db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM agent_tool_audit WHERE grant_id = ? AND tool = ? AND created_at > ?${statuses ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : ""}`,
      [grant.id, tool, since, ...(statuses ?? [])],
    );
    return row?.n ?? 0;
  }

  const V1 = "/capture-api/v1";

  // ---- no credentials: discovery of limits and the device flow (public, bounded, expose nothing) ---------------------
  root.get(`${V1}/limits`, (c) => {
    try {
      gate(c, options);
      return c.json({ formats: ["explorer-capture", "explorer-capture-md"], supportedVersions: SUPPORTED_CAPTURE_VERSIONS, formatVersion: CAPTURE_FORMAT_VERSION, limits: CAPTURE_LIMITS, grant: { ttlDefaultSeconds: 1800, ttlMaxSeconds: 3600, uploadsDefault: 5, uploadsMax: 20 } }, 200, { "cache-control": "no-store" });
    } catch (err) {
      return fail(c, err);
    }
  });

  root.post(`${V1}/device`, async (c) => {
    try {
      gate(c, options);
      const body = await jsonBody(c, 2048);
      const country = ((c.req.raw as unknown as { cf?: { country?: string } }).cf?.country ?? null) as string | null;
      const started = await ctx(c.env).device.start({ client: body.client as { name?: unknown } }, country);
      const origin = new URL(c.req.url).origin;
      return c.json({ deviceCode: started.deviceCode, userCode: started.userCode, verificationUri: `${origin}${started.verificationPath}`, expiresIn: started.expiresIn, interval: started.interval }, 200, { "cache-control": "no-store" });
    } catch (err) {
      return fail(c, err);
    }
  });

  root.post(`${V1}/token`, async (c) => {
    try {
      gate(c, options);
      const body = await jsonBody(c, 2048);
      const out = await ctx(c.env).device.exchange(String(body.deviceCode ?? ""));
      return c.json(out, 200, { "cache-control": "no-store" });
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---- grant required -------------------------------------------------------------------------------------------------
  root.post(`${V1}/captures`, async (c) => {
    const { db, store } = ctx(c.env);
    let grant: ToolGrant | null = null;
    let identity: CallIdentity | null = null;
    let admitted = false;
    const started = now().getTime();
    try {
      gate(c, options);
      grant = await authenticate(c, store);
      identity = call(grant, CAPTURE_TOOL, await sha256Hex(""));
      // Reject flood cap (20/min per grant) runs before any body is read.
      if ((await recentCount(db, grant, CAPTURE_TOOL, REJECT_CODES)) >= REJECTS_PER_MINUTE) throw new CaptureError("Too many rejected uploads. Slow down.", 429, "RATE_LIMITED", undefined, true, 30);
      const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (contentType !== "application/json" && contentType !== "text/markdown") throw new CaptureError("Send the capture as application/json or text/markdown.", 422, "SCHEMA_INVALID", [{ path: "(body)", reason: "unsupported_content_type" }]);
      let text: string;
      try {
        text = await readBodyCapped(c.req.raw, CAPTURE_LIMITS.bodyBytes);
      } catch (err) {
        if (err instanceof ToolError && err.code === "INPUT_TOO_LARGE") throw new CaptureError("This capture is over the size limit. Nothing was stored.", 413, "INPUT_TOO_LARGE", [{ path: "(body)", reason: "too_large", limit: CAPTURE_LIMITS.bodyBytes }]);
        throw err;
      }
      identity = { ...identity, argsDigest: await sha256Hex(text) };
      const key = c.req.header("idempotency-key")?.trim();
      const repo = new SqlGraphRepository(db, { workspaceId: grant.workspaceId });
      const service = new CaptureService(db, repo, { workspaceId: grant.workspaceId, now });
      const g = grant;
      const id = identity;
      const result = await service.admit({
        body: text,
        contentType,
        grantKey: g.id,
        ...(key ? { idempotencyKey: key } : {}),
        beforeWrite: async () => {
          await store.admit(g, id);
          admitted = true;
        },
      });
      if (result.needsProcessing) {
        const run = service.process(result.captureId).then(
          () => undefined,
          (err) => console.error("capture processing failed", err instanceof Error ? err.message : err),
        );
        try {
          c.executionCtx.waitUntil(run);
        } catch {
          await run;
        }
      }
      const body = { receiptId: result.receiptId, captureId: result.captureId, status: result.status, inMap: false, duplicate: result.duplicate, ...(result.replayed ? { replayed: true } : {}), reviewUrl: result.reviewUrl };
      const payload = JSON.stringify(body);
      if (admitted) {
        const code = await store.settle(g, id, { bytes: new TextEncoder().encode(payload).byteLength, refs: {}, resultCount: 1, latencyMs: now().getTime() - started });
        if (code) throw new ToolError(code);
        // Another request may have stored this receipt between the check and the debit: a replay never costs an upload.
        if (result.replayed) await store.refund(g.id);
      } else {
        // A replay: settled as a replay, no slot and no debit (§5.1.1).
        await store.audit(g, id, "ok");
      }
      return c.body(payload, result.replayed ? 200 : 202, { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" });
    } catch (err) {
      if (grant && identity) {
        if (admitted) await store.finalizeError(identity, "INTERNAL_ERROR", now().getTime() - started).catch(() => undefined);
        else if (err instanceof CaptureError) await store.audit(grant, identity, err.code).catch(() => undefined);
      }
      return fail(c, err);
    }
  });

  root.get(`${V1}/captures/:id`, async (c) => {
    const { db, store } = ctx(c.env);
    try {
      gate(c, options);
      const grant = await authenticate(c, store);
      if ((await recentCount(db, grant, "capture_status")) >= STATUS_PER_MINUTE) throw new CaptureError("Polling too fast.", 429, "RATE_LIMITED", undefined, true, 5);
      const id = c.req.param("id");
      const identity = call(grant, "capture_status", await sha256Hex(id));
      const service = new CaptureService(db, new SqlGraphRepository(db, { workspaceId: grant.workspaceId }), { workspaceId: grant.workspaceId, now });
      try {
        const status = await service.statusForGrant(id, grant.id);
        await store.audit(grant, identity, "ok");
        return c.json(status, 200, { "cache-control": "no-store" });
      } catch (err) {
        await store.audit(grant, identity, err instanceof CaptureError ? err.code : "INTERNAL_ERROR").catch(() => undefined);
        throw err;
      }
    } catch (err) {
      return fail(c, err);
    }
  });

  root.delete(`${V1}/grant`, async (c) => {
    const { store } = ctx(c.env);
    try {
      gate(c, options);
      const grant = await authenticate(c, store);
      await store.revoke(grant.id);
      await store.audit(grant, call(grant, "grant.revoke", await sha256Hex("{}")), "ok");
      return c.json({ revoked: true }, 200, { "cache-control": "no-store" });
    } catch (err) {
      return fail(c, err);
    }
  });

  // Nothing else lives here; an unknown path or method is not a hint about anything.
  root.all(`${V1}/*`, (c) => c.json(envelope("NOT_FOUND", "not found", false, null), 404, { "cache-control": "no-store" }));
}

/** The verified Access identity of a human request. */
export function humanPrincipal(c: Context<AppEnv>): string {
  const identity = (c.var as { identity?: { email: string } }).identity;
  return identity ? identity.email.trim().toLowerCase() : c.var.access.actor;
}

/** A decision that creates or ends authority needs more than a session cookie: same origin, JSON, a custom header (§5.3). */
export function requireSameOriginIntent(c: Context<AppEnv>, intent: string): void {
  const refuse = () => new CaptureError("This request must come from the app itself.", 403, "CSRF_REJECTED");
  const origin = c.req.header("origin");
  if (!origin || origin !== new URL(c.req.url).origin) throw refuse();
  // Browsers always send it on a same-origin fetch; a missing value is not accepted.
  if (c.req.header("sec-fetch-site") !== "same-origin") throw refuse();
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") || c.req.header("x-explorer-intent") !== intent) throw refuse();
}

/**
 * Human side of the device flow and of grant management (#42 §5.3). These are ordinary `/api/*` routes behind Access; the
 * workspace and principal come from the trusted context, never from the request.
 */
export function registerCaptureHumanRoutes(app: Hono<AppEnv>, options: CaptureApiOptions): void {
  const now = options.now ?? (() => new Date());
  const flow = (c: Context<AppEnv>) => {
    if (!options.enabled(c.env)) throw new CaptureError("Agent capture is switched off.", 503, "CAPTURE_DISABLED");
    return new DeviceFlowService(c.var.db, { now, random: options.random, ttlS: options.deviceTtlS?.(c.env) });
  };
  const sameOriginIntent = (c: Context<AppEnv>) => requireSameOriginIntent(c, "capture-device");

  app.post("/capture/device/lookup", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { userCode?: string };
    return c.json({ request: await flow(c).lookup(body.userCode ?? "") });
  });
  app.post("/capture/device/:id/approve", async (c) => {
    sameOriginIntent(c);
    const body = (await c.req.json().catch(() => ({}))) as { userCode?: string; ttlSeconds?: number; maxUploads?: number };
    const request = await flow(c).approve(c.req.param("id"), { userCode: body.userCode ?? "", ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds } : {}), ...(body.maxUploads !== undefined ? { maxUploads: body.maxUploads } : {}) }, { workspaceId: c.var.access.workspaceId, principalId: humanPrincipal(c) });
    return c.json({ request });
  });
  app.post("/capture/device/:id/deny", async (c) => {
    sameOriginIntent(c);
    return c.json({ request: await flow(c).deny(c.req.param("id")) });
  });
  // Listing and revoking stay available with the switch off: switching off must never remove the owner's way to end a grant.
  const manage = (c: Context<AppEnv>) => new DeviceFlowService(c.var.db, { now, random: options.random, ttlS: options.deviceTtlS?.(c.env) });
  app.get("/capture/grants", async (c) => c.json({ grants: await manage(c).listGrants(c.var.access.workspaceId) }));
  app.post("/capture/grants/:id/revoke", async (c) => {
    sameOriginIntent(c);
    return c.json({ grant: await manage(c).revokeGrant(c.var.access.workspaceId, c.req.param("id")) });
  });
}
