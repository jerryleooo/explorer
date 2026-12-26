import { AUDIENCE, CAPTURE_AUDIENCE, CAPTURE_MCP_AUDIENCE, resolveToolName, type ToolName } from "./catalog";
import { ToolError } from "./errors";
import type { GrantStore } from "./grantStore";
import type { ToolGrant, VerifiedCaller, WorkspaceAuthorizer } from "./types";

/** Runtime switches and ports, resolved per request from Worker bindings (§3.2). */
export interface ToolsRuntime {
  enabled: boolean;
  authorizer: WorkspaceAuthorizer;
  /** `ACCESS_SERVICE_CLIENT_IDS` in the deployed entry (empty in production); `{ "local-test-dispatcher" }` in `worker/dev.ts`. */
  dispatcherIds: ReadonlySet<string>;
  /** `Origin` allowlist for `/mcp` (DNS-rebinding protection); empty = no browser origin accepted. */
  allowedOrigins: ReadonlySet<string>;
}

export type RouteKind = "discovery" | "call" | "verify" | "revoke";

/** The parts of a request the authorization steps read. Headers are case-insensitive. */
export interface RequestFacts {
  header(name: string): string | undefined;
  /** Raw query string (no leading `?`). */
  query: string;
  /** Raw body text when it was already read (so a token in a body can be detected). */
  bodyText?: string;
}

const TOKEN_SHAPE = /^egt_[A-Za-z0-9_-]{32,256}$/;
const TOKEN_ANYWHERE = /egt_[A-Za-z0-9_-]{32,}/;
const TOOL_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Bearer token from `Authorization` only. A token anywhere else is `TOKEN_LOCATION_INVALID`, never accepted (§4.4). */
export function extractBearer(facts: RequestFacts): string {
  const located = TOKEN_ANYWHERE.test(decodeSafe(facts.query)) || TOKEN_ANYWHERE.test(facts.header("cookie") ?? "") || (facts.bodyText !== undefined && bodyHasToken(facts.bodyText));
  const auth = facts.header("authorization");
  if (auth === undefined) throw new ToolError(located ? "TOKEN_LOCATION_INVALID" : "TOKEN_MISSING");
  if (located) throw new ToolError("TOKEN_LOCATION_INVALID");
  const m = /^Bearer (\S+)$/.exec(auth.trim());
  if (!m || !TOKEN_SHAPE.test(m[1]!)) throw new ToolError("TOKEN_INVALID");
  return m[1]!;
}

/** The raw text and every decoded JSON key and string value, so `\u0065gt_…` is found the same as `egt_…`. */
function bodyHasToken(text: string): boolean {
  if (TOKEN_ANYWHERE.test(text)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const stack: unknown[] = [parsed];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (TOKEN_ANYWHERE.test(v)) return true;
    } else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (TOKEN_ANYWHERE.test(k)) return true;
        stack.push(x);
      }
    }
  }
  return false;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** §4.5. `local` ↔ its owner's user assertion; `agentaab` ↔ an allowed dispatcher service caller. */
export function checkMatrix(grant: ToolGrant, caller: VerifiedCaller, rt: ToolsRuntime): void {
  // #42: a capture grant belongs to the capture class only; no read or grant route accepts it (K4).
  if (grant.runIssuer === "capture") throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
  if (grant.runIssuer === "local") {
    if (caller.kind !== "user" || caller.principalId !== grant.principalId) throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
    return;
  }
  if (caller.kind !== "service" || !rt.dispatcherIds.has(caller.principalId)) throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
}

/**
 * The §4.4 checks from the bearer token up to and including run and principal binding. Everything it throws is
 * decided before a JSON-RPC message is dispatched (HTTP non-2xx). Returns the grant.
 */
export async function authenticateGrant(
  store: GrantStore,
  rt: ToolsRuntime,
  caller: VerifiedCaller,
  facts: RequestFacts,
  kind: RouteKind,
  opts: { grantId?: string; now: Date },
): Promise<ToolGrant> {
  const token = extractBearer(facts);
  const grant = opts.grantId ? await store.getByIdAndToken(opts.grantId, token) : await store.getByToken(token);
  if (!grant) throw new ToolError("TOKEN_INVALID");
  checkMatrix(grant, caller, rt);
  assertUsable(grant, opts.now);
  assertRunBinding(grant, facts, kind);
  return grant;
}

/** Revocation → expiry → audience, then the run/principal binding of agentaab grants. */
export function assertUsable(grant: ToolGrant, now: Date): void {
  if (grant.revokedAt) throw new ToolError("GRANT_REVOKED");
  if (grant.expiresAt <= now.toISOString()) throw new ToolError("GRANT_EXPIRED");
  const audience = grant.connectionId ? CAPTURE_MCP_AUDIENCE : grant.runIssuer === "capture" ? CAPTURE_AUDIENCE : AUDIENCE;
  if (grant.audience !== audience) throw new ToolError("TOKEN_INVALID");
}

export function assertRunBinding(grant: ToolGrant, facts: RequestFacts, kind: RouteKind): void {
  const run = facts.header("x-agentaab-run-id");
  const user = facts.header("x-agentaab-user-hash");
  const callId = facts.header("x-agentaab-tool-call-id");
  if (grant.runIssuer === "local") {
    if (run !== undefined || user !== undefined || callId !== undefined) throw new ToolError("INVALID_ARGS", "X-Agentaab-* headers are not accepted on a local grant");
    return;
  }
  if (grant.runId === null) throw new ToolError("GRANT_NOT_BOUND");
  if (run === undefined || run !== grant.runId) throw new ToolError("GRANT_RUN_MISMATCH");
  if (user === undefined || user !== grant.agentaabUserHash) throw new ToolError("GRANT_PRINCIPAL_MISMATCH");
  if (kind === "call" && (callId === undefined || !TOOL_CALL_ID.test(callId))) throw new ToolError("INVALID_ARGS", "X-Agentaab-Tool-Call-Id is required on tool calls");
  if (callId !== undefined && !TOOL_CALL_ID.test(callId)) throw new ToolError("INVALID_ARGS", "X-Agentaab-Tool-Call-Id is malformed");
}

/** The tool named by the request, checked against the catalog and the grant (after run binding, before live checks). */
export function requireTool(grant: ToolGrant, rawName: string): ToolName {
  const name = resolveToolName(rawName);
  if (!name) throw new ToolError("TOOL_NOT_AVAILABLE", "unknown or unavailable tool");
  if (!grant.tools.includes(name)) throw new ToolError("TOOL_NOT_GRANTED");
  return name;
}

/** Live checks (§4.4): the principal can still read the workspace; the pinned revision can still be served. */
export async function liveChecks(store: GrantStore, rt: ToolsRuntime, grant: ToolGrant): Promise<void> {
  if (!(await rt.authorizer.canRead(grant.principalId, grant.workspaceId))) throw new ToolError("WORKSPACE_FORBIDDEN");
  const state = await store.revisionState(grant);
  if (state === "gone") throw new ToolError("REVISION_UNAVAILABLE", "the pinned revision no longer exists");
  if (state === "mismatch") throw new ToolError("REVISION_MISMATCH");
}
