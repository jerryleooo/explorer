import type { Context, Hono } from "hono";
import { ToolError } from "../src/agentTools/errors";
import { OAuthError, registerClient } from "../src/capture/connect/client";
import { ConnectionService, issuerFor, resourceFor } from "../src/capture/connect/service";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  AUTHORIZE_PATH,
  CONNECT,
  ISSUER_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  type AuthorizeParams,
} from "../src/capture/connect/types";
import { CaptureError } from "../src/capture/errors";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import type { AppEnv } from "./app";
import { humanPrincipal, requireSameOriginIntent, secureTransport, type CaptureApiOptions } from "./captureApi";
import { readBodyCapped } from "./tools";

/**
 * The persistent capture connection (#110 slice C): the public OAuth routes, outside `/api` and therefore outside Access,
 * and the human routes under `/api`, behind it. The public routes need both capture switches.
 */
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const INTENT = "capture-connect";

export const connectEnabled = (env: AppEnv["Bindings"], options: CaptureApiOptions): boolean => options.enabled(env) && (options.connectEnabled?.(env) ?? false);

/** For C2 as well: the service bound to this request's database, clock and authorizer (fail closed without one). */
export function connectionService(env: AppEnv["Bindings"], options: CaptureApiOptions, db: SqlDatabase = new D1SqlDatabase(env.DB)): ConnectionService {
  return new ConnectionService(db, { now: options.now, random: options.random, authorizer: options.authorizer?.(env) ?? { canRead: async () => false } });
}

function oauthFail(c: Context, err: unknown): Response {
  if (err instanceof OAuthError) return c.json({ error: err.code, error_description: err.message }, err.status, NO_STORE);
  if (err instanceof ToolError && err.code === "INPUT_TOO_LARGE") return c.json({ error: "invalid_request", error_description: "the request body is too large" }, 413, NO_STORE);
  if (err instanceof CaptureError) return c.json({ error: "invalid_request", error_description: err.message, code: err.code }, err.status, NO_STORE);
  console.error("capture connect failed", err instanceof Error ? err.message : err);
  return c.json({ error: "server_error", error_description: "internal error" }, 500, NO_STORE);
}

const mediaType = (c: Context) => (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

/** A form body with each parameter at most once (RFC 6749 §3.2). */
async function formBody(c: Context): Promise<Record<string, string>> {
  if (mediaType(c) !== "application/x-www-form-urlencoded") throw new OAuthError("invalid_request", "send application/x-www-form-urlencoded");
  const form = new URLSearchParams(await readBodyCapped(c.req.raw, 8 * 1024));
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of form) {
    if (key in out) throw new OAuthError("invalid_request", "a parameter is repeated");
    out[key] = value;
  }
  return out;
}

export function registerCaptureConnectRoutes(root: Hono<AppEnv>, options: CaptureApiOptions): void {
  const off = (c: Context) => c.json({ error: "temporarily_unavailable", error_description: "Persistent capture connections are switched off.", code: "CAPTURE_DISABLED" }, 503, NO_STORE);
  const guarded = (handler: (c: Context<AppEnv>) => Promise<Response>) => async (c: Context<AppEnv>) => {
    try {
      if (!connectEnabled(c.env, options)) return off(c);
      secureTransport(c);
      return await handler(c);
    } catch (err) {
      return oauthFail(c, err);
    }
  };
  const metadata = (document: (origin: string) => Record<string, unknown>) => (c: Context<AppEnv>) => {
    if (!connectEnabled(c.env, options)) return c.json({ error: "not_found" }, 404, NO_STORE);
    try {
      secureTransport(c);
    } catch (err) {
      return oauthFail(c, err);
    }
    return c.json(document(new URL(c.req.url).origin), 200, NO_STORE);
  };

  root.get(PROTECTED_RESOURCE_METADATA_PATH, metadata((origin) => ({
    resource: resourceFor(origin),
    authorization_servers: [issuerFor(origin)],
    scopes_supported: [CONNECT.scope],
    bearer_methods_supported: ["header"],
  })));
  root.get(AUTHORIZATION_SERVER_METADATA_PATH, metadata((origin) => ({
    issuer: issuerFor(origin),
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuerFor(origin)}/token`,
    registration_endpoint: `${issuerFor(origin)}/register`,
    revocation_endpoint: `${issuerFor(origin)}/revoke`,
    scopes_supported: [CONNECT.scope],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  })));

  root.post(`${ISSUER_PATH}/register`, guarded(async (c) => {
    let body: unknown = null;
    if (mediaType(c) === "application/json") {
      const text = await readBodyCapped(c.req.raw, 8 * 1024);
      try {
        body = JSON.parse(text);
      } catch {
        // rejected below
      }
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "the request body must be a JSON object");
    const client = registerClient(body as { client_name?: unknown; redirect_uris?: unknown });
    return c.json(
      {
        client_id: client.clientId,
        client_name: client.name,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: CONNECT.scope,
      },
      201,
      NO_STORE,
    );
  }));

  root.post(`${ISSUER_PATH}/token`, guarded(async (c) => {
    const form = await formBody(c);
    const service = connectionService(c.env, options);
    const origin = new URL(c.req.url).origin;
    if (form.grant_type === "authorization_code") {
      return c.json(await service.exchangeCode({ code: form.code, clientId: form.client_id, redirectUri: form.redirect_uri, codeVerifier: form.code_verifier, resource: form.resource }, origin), 200, NO_STORE);
    }
    if (form.grant_type === "refresh_token") {
      return c.json(await service.refresh({ refreshToken: form.refresh_token, clientId: form.client_id, resource: form.resource }, origin), 200, NO_STORE);
    }
    throw new OAuthError(form.grant_type ? "unsupported_grant_type" : "invalid_request", "grant_type must be authorization_code or refresh_token");
  }));

  root.post(`${ISSUER_PATH}/revoke`, guarded(async (c) => {
    const form = await formBody(c);
    if (!form.token) throw new OAuthError("invalid_request", "token is required");
    await connectionService(c.env, options).revokeToken(form.token);
    return c.body(null, 200, NO_STORE);
  }));
}

/** Human side. Workspace and principal come from the trusted context, never from the request. */
export function registerCaptureConnectHumanRoutes(app: Hono<AppEnv>, options: CaptureApiOptions): void {
  const service = (c: Context<AppEnv>) => connectionService(c.env, options, c.var.db);
  const enabled = (c: Context<AppEnv>) => {
    if (!connectEnabled(c.env, options)) throw new CaptureError("Persistent capture connections are switched off.", 503, "CAPTURE_DISABLED");
    return service(c);
  };
  const who = (c: Context<AppEnv>) => ({ origin: new URL(c.req.url).origin, workspaceId: c.var.access.workspaceId, principalId: humanPrincipal(c) });
  const body = async (c: Context<AppEnv>) => {
    const v: unknown = await c.req.json().catch(() => null);
    return (typeof v === "object" && v !== null && !Array.isArray(v) ? v : {}) as AuthorizeParams & { label?: unknown };
  };

  app.post("/capture/connect/preview", async (c) => {
    const connect = enabled(c);
    return c.json(await connect.preview(await body(c), who(c)), 200, NO_STORE);
  });
  app.post("/capture/connect/approve", async (c) => {
    requireSameOriginIntent(c, INTENT);
    const connect = enabled(c);
    const input = await body(c);
    return c.json(await connect.approve(input, input.label, who(c)), 200, NO_STORE);
  });
  app.post("/capture/connect/cancel", async (c) => {
    requireSameOriginIntent(c, INTENT);
    const connect = enabled(c);
    return c.json(connect.cancel(await body(c), who(c)), 200, NO_STORE);
  });
  // Listing and revoking stay available with the switches off: switching off must never remove the owner's way to end one.
  app.get("/capture/connections", async (c) => c.json({ connections: await service(c).list(c.var.access.workspaceId) }, 200, NO_STORE));
  app.post("/capture/connections/:id/revoke", async (c) => {
    requireSameOriginIntent(c, INTENT);
    return c.json({ connection: await service(c).revoke(c.var.access.workspaceId, c.req.param("id")) }, 200, NO_STORE);
  });
}
