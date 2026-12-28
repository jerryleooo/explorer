import type { Context, Hono } from "hono";
import { z } from "zod";
import { assertRunBinding, assertUsable, authenticateGrant, checkMatrix, extractBearer, liveChecks, type RequestFacts, type ToolsRuntime } from "../src/agentTools/authorize";
import { BODY_LIMIT_GRANT_ROUTE, BODY_LIMIT_READ, BODY_LIMIT_VALIDATE, GRANT_TTL_MAX_S, resolveToolName, TOOL_NAMES } from "../src/agentTools/catalog";
import { catalogDocument } from "../src/agentTools/catalogDoc";
import { canonicalJson, sha256Hex } from "../src/agentTools/canonical";
import { BEARER_CHALLENGE_CODES, ToolError } from "../src/agentTools/errors";
import { GrantStore, type CallIdentity } from "../src/agentTools/grantStore";
import { ToolService, type ToolServiceOptions } from "../src/agentTools/service";
import type { ToolGrant, VerifiedCaller } from "../src/agentTools/types";
import { toolErrorFromZod } from "../src/agentTools/schemas";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import type { AppEnv } from "./app";

/** How the app knows who calls the tool routes and what they may reach (§3). The deployed entry and `worker/dev.ts` differ only here. */
export interface ToolsOptions {
  /** Verified caller for a tool route, or the failure response (503 `AUTH_NOT_CONFIGURED`, 401, 403). */
  resolveCaller(c: Context<AppEnv>): Promise<VerifiedCaller | Response>;
  runtime(env: AppEnv["Bindings"]): ToolsRuntime;
  /** Test seams. */
  now?: () => Date;
  random?: (n: number) => Uint8Array;
  service?: Omit<ToolServiceOptions, "now">;
}

/** Without options the tool routes exist but are switched off and fail closed (`AGENT_API_DISABLED`). */
export const DISABLED_TOOLS: ToolsOptions = {
  resolveCaller: async (c) => c.json({ error: "Tool routes are disabled.", code: "AGENT_API_DISABLED" }, 503),
  runtime: () => ({ enabled: false, authorizer: { canRead: async () => false }, dispatcherIds: new Set(), allowedOrigins: new Set() }),
};

const TOOL_ROUTE = /^\/api\/v1\/(tools(\/[^/]+)?|grants\/[^/]+\/(bind|verify|revoke))$/;
export const isToolRoute = (path: string): boolean => TOOL_ROUTE.test(path);

export interface ToolContext {
  rt: ToolsRuntime;
  db: SqlDatabase;
  store: GrantStore;
  service: ToolService;
  now: () => Date;
}

export function toolContext(env: AppEnv["Bindings"], options: ToolsOptions): ToolContext {
  const rt = options.runtime(env);
  const db = new D1SqlDatabase(env.DB);
  const now = options.now ?? (() => new Date());
  const store = new GrantStore(db, { now, random: options.random });
  const service = new ToolService(db, store, rt, { log: (line) => console.log(JSON.stringify(line)), ...options.service, now });
  return { rt, db, store, service, now };
}

export function factsOf(c: Context, bodyText?: string): RequestFacts {
  return { header: (name) => c.req.header(name) ?? undefined, query: new URL(c.req.url).search.replace(/^\?/, ""), ...(bodyText !== undefined ? { bodyText } : {}) };
}

/** Reads a request body with a hard byte cap, answering `413 INPUT_TOO_LARGE` before anything is parsed. */
export async function readBodyCapped(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new ToolError("INPUT_TOO_LARGE", `the request body is over ${max} bytes`);
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ToolError("INPUT_TOO_LARGE", `the request body is over ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}

/** REST error body, status and headers for a `ToolError` (§4.4, §7.1). */
export function errorResponse(c: Context, err: ToolError): Response {
  const headers: Record<string, string> = {};
  if (BEARER_CHALLENGE_CODES.has(err.code)) headers["WWW-Authenticate"] = 'Bearer error="invalid_token"';
  if (err.retryAfterSeconds !== undefined) headers["Retry-After"] = String(err.retryAfterSeconds);
  return c.json(err.body, err.status as 400, headers);
}

export function callIdentity(caller: VerifiedCaller, grant: ToolGrant, tool: string, argsDigest: string, facts: RequestFacts, callId: string, transport: "rest" | "mcp" = "rest"): CallIdentity {
  return { callId, toolCallId: facts.header("x-agentaab-tool-call-id") ?? null, caller, transport, tool, argsDigest, runId: grant.runId };
}

export const newCallId = () => `cal_${crypto.randomUUID().replace(/-/g, "")}`;

const MintBody = z.strictObject({
  tools: z.array(z.string()).min(1).max(TOOL_NAMES.length),
  revision: z.strictObject({ seq: z.number().int().min(0), revisionId: z.string().min(1).max(200) }).optional(),
  ttlSeconds: z.number().int().min(1).max(GRANT_TTL_MAX_S).optional(),
});
export const BindBody = z.strictObject({ run_id: z.string().min(1).max(200), client_run_id: z.string().min(1).max(200), bind_secret: z.string().min(1).max(200), app_slug: z.string().min(1).max(200), runtime_user_hash: z.string().min(1).max(200) });
export const VerifyBody = z.strictObject({ run_id: z.string().min(1).max(200), app_slug: z.string().min(1).max(200), runtime_user_hash: z.string().min(1).max(200) });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolError("INVALID_ARGS", "the request body is not valid JSON");
  }
}

function parseBody<T extends z.ZodType>(schema: T, text: string): z.infer<T> {
  const res = schema.safeParse(parseJson(text));
  if (!res.success) throw new ToolError("INVALID_ARGS", toolErrorFromZod(res.error).message);
  return res.data;
}

/** Human-route and tool-route principal of a user caller: the verified Access identity (§3.1). */
function humanPrincipal(c: Context<AppEnv>): string {
  const identity = (c.var as { identity?: { email: string } }).identity;
  return identity ? identity.email.trim().toLowerCase() : c.var.access.actor;
}

export function registerToolRoutes(app: Hono<AppEnv>, options: ToolsOptions): void {
  const enabled = (c: Context<AppEnv>) => {
    if (!options.runtime(c.env).enabled) throw new ToolError("AGENT_API_DISABLED", "Tool routes are switched off.");
  };

  // ---- grants: human routes (Jerry's user assertion only, owner equality) --------------------------------------
  app.post("/v1/grants", async (c) => {
    enabled(c);
    const ctx = toolContext(c.env, options);
    const body = parseBody(MintBody, await readBodyCapped(c.req.raw, BODY_LIMIT_READ));
    const tools = body.tools.map((t) => {
      const name = resolveToolName(t);
      if (!name) throw new ToolError("TOOL_NOT_AVAILABLE", "unknown or unavailable tool");
      return name;
    });
    const principalId = humanPrincipal(c);
    if (!(await ctx.rt.authorizer.canRead(principalId, c.var.access.workspaceId))) throw new ToolError("WORKSPACE_FORBIDDEN");
    const minted = await ctx.store.mint({ workspaceId: c.var.access.workspaceId, principalId, tools, revision: body.revision, ttlSeconds: body.ttlSeconds, runRef: { issuer: "local" } });
    c.header("Cache-Control", "no-store");
    return c.json({ grantId: minted.grant.id, token: minted.token, tools: minted.grant.tools, revision: minted.grant.revision, expiresAt: minted.grant.expiresAt, limits: minted.grant.limits, resourceScopeDigest: minted.scopeDigest }, 201);
  });

  const ownGrant = async (c: Context<AppEnv>) => {
    enabled(c);
    const ctx = toolContext(c.env, options);
    const grant = await ctx.store.getById(c.req.param("id")!);
    // A grant the caller does not own is indistinguishable from a nonexistent one (§4.5).
    if (!grant || grant.principalId !== humanPrincipal(c) || grant.workspaceId !== c.var.access.workspaceId) throw new ToolError("TOKEN_INVALID", "not found");
    return { ctx, grant };
  };
  const notFound = (c: Context<AppEnv>) => c.json({ error: "not found" }, 404);

  app.get("/v1/grants/:id", async (c) => {
    try {
      const { grant } = await ownGrant(c);
      const { tokenHash: _t, bindProofHash: _b, ...meta } = grant;
      void _t;
      void _b;
      return c.json({ ...meta, bound: grant.runId !== null });
    } catch (err) {
      if (err instanceof ToolError) return err.code === "TOKEN_INVALID" ? notFound(c) : errorResponse(c, err);
      throw err;
    }
  });
  app.get("/v1/grants/:id/audit", async (c) => {
    try {
      const { ctx, grant } = await ownGrant(c);
      return c.json({ grantId: grant.id, calls: await ctx.store.listAudit(grant.id) });
    } catch (err) {
      if (err instanceof ToolError) return err.code === "TOKEN_INVALID" ? notFound(c) : errorResponse(c, err);
      throw err;
    }
  });

  // ---- tool routes ----------------------------------------------------------------------------------------------
  app.get("/v1/tools", async (c) => {
    const caller = c.get("toolCaller");
    const ctx = toolContext(c.env, options);
    const facts = factsOf(c);
    const grant = await authenticateGrant(ctx.store, ctx.rt, caller, facts, "discovery", { now: ctx.now() });
    await liveChecks(ctx.store, ctx.rt, grant);
    await ctx.store.audit(grant, callIdentity(caller, grant, "tools.list", await sha256Hex("{}"), facts, newCallId()), "ok");
    return c.json({ ...catalogDocument(grant.tools), revision: grant.revision });
  });

  app.post("/v1/tools/:name", async (c) => {
    const caller = c.get("toolCaller");
    const ctx = toolContext(c.env, options);
    const rawName = c.req.param("name")!;
    const name = resolveToolName(rawName);
    const text = await readBodyCapped(c.req.raw, name === "graph_validate_patch" ? BODY_LIMIT_VALIDATE : BODY_LIMIT_READ);
    const facts = factsOf(c, text);
    const grant = await authenticateGrant(ctx.store, ctx.rt, caller, facts, "call", { now: ctx.now() });
    let args: unknown;
    let argsError: ToolError | undefined;
    try {
      args = text.trim() === "" ? {} : parseJson(text);
    } catch (err) {
      argsError = err as ToolError;
    }
    const { body } = await ctx.service.call({
      grant,
      caller,
      transport: "rest",
      rawName,
      args,
      ...(argsError ? { argsError } : {}),
      toolCallId: facts.header("x-agentaab-tool-call-id") ?? null,
      render: (output) => JSON.stringify(output),
    });
    return c.body(body, 200, { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" });
  });

  // ---- grant protocol routes (tool routes, §4.3) ------------------------------------------------------------------
  const requireDispatcher = (caller: VerifiedCaller, rt: ToolsRuntime) => {
    if (caller.kind !== "service" || !rt.dispatcherIds.has(caller.principalId)) throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
  };

  app.post("/v1/grants/:id/bind", async (c) => {
    const caller = c.get("toolCaller");
    const ctx = toolContext(c.env, options);
    const text = await readBodyCapped(c.req.raw, BODY_LIMIT_GRANT_ROUTE);
    const facts = factsOf(c, text);
    const token = extractBearer(facts);
    const body = parseBody(BindBody, text);
    if (facts.header("x-agentaab-run-id") !== body.run_id || facts.header("x-agentaab-user-hash") !== body.runtime_user_hash) throw new ToolError("INVALID_ARGS", "headers and body disagree");
    const grant = await ctx.store.getByIdAndToken(c.req.param("id")!, token);
    if (!grant) throw new ToolError("TOKEN_INVALID");
    // Only an allowed dispatcher may bind; whether the grant can be bound is the CAS's answer (a `local` grant is `GRANT_BINDING_PROOF_INVALID`).
    requireDispatcher(caller, ctx.rt);
    await liveChecks(ctx.store, ctx.rt, grant);
    const bound = await ctx.store.bind(grant, { runId: body.run_id, clientRunId: body.client_run_id, bindSecret: body.bind_secret, appSlug: body.app_slug, userHash: body.runtime_user_hash });
    await ctx.store.audit(bound, callIdentity(caller, bound, "grant.bind", await sha256Hex(canonicalJson({ run_id: body.run_id, client_run_id: body.client_run_id })), facts, newCallId()), "ok");
    return c.json({ bound: true, ...(await ctx.store.receipt(bound)) });
  });

  app.post("/v1/grants/:id/verify", async (c) => {
    const caller = c.get("toolCaller");
    const ctx = toolContext(c.env, options);
    const text = await readBodyCapped(c.req.raw, BODY_LIMIT_GRANT_ROUTE);
    const facts = factsOf(c, text);
    const token = extractBearer(facts);
    const body = parseBody(VerifyBody, text);
    if (facts.header("x-agentaab-run-id") !== body.run_id || facts.header("x-agentaab-user-hash") !== body.runtime_user_hash) throw new ToolError("INVALID_ARGS", "headers and body disagree");
    const grant = await ctx.store.getByIdAndToken(c.req.param("id")!, token);
    if (!grant) throw new ToolError("TOKEN_INVALID");
    checkMatrix(grant, caller, ctx.rt);
    assertUsable(grant, ctx.now());
    if (grant.runIssuer !== "agentaab" || grant.runId === null) throw new ToolError("GRANT_NOT_BOUND");
    if (grant.runId !== body.run_id || grant.appSlug !== body.app_slug) throw new ToolError("GRANT_RUN_MISMATCH");
    if (grant.agentaabUserHash !== body.runtime_user_hash) throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
    await liveChecks(ctx.store, ctx.rt, grant);
    await ctx.store.audit(grant, callIdentity(caller, grant, "grant.verify", await sha256Hex(canonicalJson({ run_id: body.run_id })), facts, newCallId()), "ok");
    return c.json({ verified: true, ...(await ctx.store.receipt(grant)) });
  });

  app.post("/v1/grants/:id/revoke", async (c) => {
    const caller = c.get("toolCaller");
    const ctx = toolContext(c.env, options);
    const id = c.req.param("id")!;
    const facts = factsOf(c);
    let grant: ToolGrant | null;
    if (caller.kind === "user") {
      grant = await ctx.store.getById(id);
      // Not owned = nonexistent (§4.5).
      if (!grant || grant.principalId !== caller.principalId) return notFound(c);
    } else {
      const token = extractBearer(facts);
      grant = await ctx.store.getByIdAndToken(id, token);
      if (!grant) throw new ToolError("TOKEN_INVALID");
      checkMatrix(grant, caller, ctx.rt);
      if (grant.runId !== null) assertRunBinding({ ...grant, runIssuer: "agentaab" }, facts, "revoke");
    }
    await ctx.store.revoke(grant.id);
    await ctx.store.audit(grant, callIdentity(caller, grant, "grant.revoke", await sha256Hex("{}"), facts, newCallId()), "ok");
    return c.json({ revoked: true });
  });

  app.all("/v1/tools", (c) => c.json({ error: "method not allowed", code: "METHOD_NOT_ALLOWED" }, 405));
  app.all("/v1/tools/:name", (c) => c.json({ error: "method not allowed", code: "METHOD_NOT_ALLOWED" }, 405));
  app.all("/v1/grants", (c) => c.json({ error: "method not allowed", code: "METHOD_NOT_ALLOWED" }, 405));
}
