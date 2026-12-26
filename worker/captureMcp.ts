import type { Context, Hono } from "hono";
import { extractBearer } from "../src/agentTools/authorize";
import { sha256Hex } from "../src/agentTools/canonical";
import { CAPTURE_TOOL } from "../src/agentTools/catalog";
import { ToolError } from "../src/agentTools/errors";
import { GrantStore, type CallIdentity } from "../src/agentTools/grantStore";
import type { ConnectionAuth } from "../src/capture/connect/service";
import { captureTool } from "../src/capture/connect/toolSchema";
import { CONNECT, PROTECTED_RESOURCE_METADATA_PATH, RESOURCE_PATH } from "../src/capture/connect/types";
import { CaptureError } from "../src/capture/errors";
import { CAPTURE_LIMITS } from "../src/capture/limits";
import { D1SqlDatabase } from "../src/storage/d1";
import type { AppEnv } from "./app";
import { secureTransport, type CaptureApiOptions } from "./captureApi";
import { connectEnabled, connectionService } from "./captureConnect";
import { uploadCapture } from "./captureUpload";
import { errorResult, initializeResult, json, peekMessage, readEnvelope, rpcError, rpcResult, toolCallParams, type Id } from "./mcpProtocol";
import { factsOf, newCallId, readBodyCapped } from "./tools";

/**
 * `POST /capture-api/v1/mcp` (#110 slice C §6): the one MCP endpoint of a persistent connection, with one tool that can
 * only upload. The connection bearer is the only credential; an Access assertion is never read.
 */
const SERVER_INFO = { name: "explorer-capture", version: "1.0.0" };
const INSTRUCTIONS = "Sends one memory at a time to the person's Explorer review queue, only after they said yes to the exact payload. It cannot read their map or accept anything.";
/** The JSON-RPC wrapper around a memory of the full size. */
const BODY_LIMIT = CAPTURE_LIMITS.bodyBytes + 4 * 1024;
const NO_STORE = { "cache-control": "no-store" };

export function registerCaptureMcpRoute(root: Hono<AppEnv>, options: CaptureApiOptions): void {
  root.all(RESOURCE_PATH, async (c) => {
    try {
      return await handle(c as Context<AppEnv>, options);
    } catch (err) {
      if (err instanceof CaptureError) return c.json({ code: err.code, error: err.message }, err.status, NO_STORE);
      if (err instanceof ToolError) return c.json(err.body, err.status as 400, NO_STORE);
      console.error("capture mcp failed", err instanceof Error ? err.message : err);
      return c.json({ code: "INTERNAL_ERROR", error: "internal error" }, 500, NO_STORE);
    }
  });
}

/** Every authentication failure is a 401 with the challenge, so a client knows to refresh or sign in again (§6.1). */
function unauthorized(c: Context, err: ToolError): Response {
  const metadata = `${new URL(c.req.url).origin}${PROTECTED_RESOURCE_METADATA_PATH}`;
  const invalid = c.req.header("authorization") !== undefined ? `, error="invalid_token"` : "";
  return c.json(err.body, 401, { ...NO_STORE, "WWW-Authenticate": `Bearer resource_metadata="${metadata}", scope="${CONNECT.scope}"${invalid}` });
}

async function handle(c: Context<AppEnv>, options: CaptureApiOptions): Promise<Response> {
  if (!connectEnabled(c.env, options)) throw new CaptureError("Persistent capture connections are switched off.", 503, "CAPTURE_DISABLED");
  secureTransport(c);
  // These clients are not browsers.
  if (c.req.header("origin") !== undefined) return c.json({ code: "ORIGIN_NOT_ALLOWED", error: "origin not allowed" }, 403, NO_STORE);
  if (c.req.method !== "POST") return c.json({ code: "METHOD_NOT_ALLOWED", error: "method not allowed" }, 405, { ...NO_STORE, Allow: "POST" });

  const db = new D1SqlDatabase(c.env.DB);
  let auth: ConnectionAuth;
  try {
    // Before the body is read.
    auth = await connectionService(c.env, options, db).authenticate(extractBearer(factsOf(c)));
  } catch (err) {
    if (err instanceof ToolError) return unauthorized(c, err);
    throw err;
  }
  const text = await readBodyCapped(c.req.raw, BODY_LIMIT);
  const req = readEnvelope(c, peekMessage(text));
  if (req instanceof Response) return req;
  if (!req.hasId) return c.body(null, 202);

  const now = options.now ?? (() => new Date());
  const store = new GrantStore(db, { now, random: options.random });
  const origin = new URL(c.req.url).origin;
  const identity = (tool: string, argsDigest: string): CallIdentity => ({
    callId: newCallId(),
    toolCallId: null,
    caller: { kind: "service", principalId: `capture:${auth.grant.id}` },
    transport: "mcp",
    tool,
    argsDigest,
    runId: null,
  });

  switch (req.method) {
    case "initialize":
      return json(c, rpcResult(req.id, initializeResult(req.params, SERVER_INFO, INSTRUCTIONS)));
    case "ping":
      return json(c, rpcResult(req.id, {}));
    case "tools/list":
      await store.audit(auth.grant, identity("tools.list", await sha256Hex("{}")), "ok");
      return json(c, rpcResult(req.id, { tools: [captureTool(origin)] }));
    case "tools/call": {
      const params = toolCallParams(req.params);
      if (!params) return json(c, rpcError(req.id, -32602, "invalid params", { code: "INVALID_ARGS" }));
      return call(c, req.id, params, { db, store, grant: auth.grant, now, origin, identity: identity(CAPTURE_TOOL, await sha256Hex("")) });
    }
    default:
      return json(c, rpcError(req.id, -32601, "method not found", { code: "INVALID_ARGS" }));
  }
}

async function call(
  c: Context<AppEnv>,
  id: Id,
  params: { name: string; args: Record<string, unknown> },
  ctx: { db: D1SqlDatabase; store: GrantStore; grant: ConnectionAuth["grant"]; now: () => Date; origin: string; identity: CallIdentity },
): Promise<Response> {
  if (params.name !== CAPTURE_TOOL) return json(c, rpcResult(id, errorResult({ code: "TOOL_NOT_AVAILABLE", error: "unknown or unavailable tool" })));
  try {
    const { body } = await uploadCapture({
      db: ctx.db,
      store: ctx.store,
      grant: ctx.grant,
      identity: ctx.identity,
      now: ctx.now,
      reviewOrigin: ctx.origin,
      read: async () => {
        const unknown = Object.keys(params.args).filter((k) => k !== "memory");
        const memory = params.args.memory;
        if (unknown.length || typeof memory !== "object" || memory === null || Array.isArray(memory)) {
          throw new CaptureError("Send exactly one argument, `memory`: an explorer-capture envelope object.", 422, "SCHEMA_INVALID", [{ path: unknown.length ? "(arguments)" : "memory", reason: unknown.length ? "unrecognized_key" : "invalid_type" }]);
        }
        return { body: JSON.stringify(memory), contentType: "application/json" };
      },
      defer: async (run) => {
        try {
          c.executionCtx.waitUntil(run);
        } catch {
          await run;
        }
      },
    });
    return json(c, rpcResult(id, { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body }));
  } catch (err) {
    if (err instanceof CaptureError) {
      return json(c, rpcResult(id, errorResult({ code: err.code, error: err.message.slice(0, 300), ...(err.retryAfterSeconds !== null ? { retryAfterSeconds: err.retryAfterSeconds } : {}), ...(err.details ? { details: err.details } : {}) })));
    }
    if (err instanceof ToolError) {
      return json(c, rpcResult(id, errorResult({ code: err.code, error: err.message.slice(0, 300), ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}) })));
    }
    console.error("capture upload failed", err instanceof Error ? err.message : err);
    return json(c, rpcResult(id, errorResult({ code: "INTERNAL_ERROR", error: "internal error", retryAfterSeconds: 5 })));
  }
}
