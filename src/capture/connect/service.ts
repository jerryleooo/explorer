import { assertUsable } from "../../agentTools/authorize";
import { base64url, sha256Hex } from "../../agentTools/canonical";
import { CAPTURE_GRANT, CAPTURE_TOOL } from "../../agentTools/catalog";
import { ToolError } from "../../agentTools/errors";
import { GrantStore, type AtomicMint, type MintedGrant } from "../../agentTools/grantStore";
import type { ToolGrant, WorkspaceAuthorizer } from "../../agentTools/types";
import type { SqlDatabase, SqlStatement, SqlValue } from "../../storage/sql";
import { CaptureError } from "../errors";
import { decodeClientId, OAuthError, redirectMatches, validName, type ConnectClient } from "./client";
import { isChallenge, isVerifier, s256 } from "./pkce";
import { purgeConnectData } from "./purge";
import {
  CONNECT,
  ISSUER_PATH,
  RESOURCE_PATH,
  type AuthorizeErrorResult,
  type AuthorizeParams,
  type ConnectionSummary,
  type ConnectPreview,
  type RevokeReason,
  type TokenResponse,
} from "./types";

export const issuerFor = (origin: string): string => `${origin}${ISSUER_PATH}`;
export const resourceFor = (origin: string): string => `${origin}${RESOURCE_PATH}`;

/** Where the human request comes from: the Access context only, never the request body (#42 K3). */
export interface HumanContext {
  origin: string;
  workspaceId: string;
  principalId: string;
}

/** What an authenticated connection bearer stands for (C2's MCP endpoint). `grant.id` keys admission and audit. */
export interface ConnectionAuth {
  grant: ToolGrant;
  connectionId: string;
  workspaceId: string;
  principalId: string;
  label: string;
  clientName: string;
}

interface ConnectionRow {
  id: string;
  workspace_id: string;
  principal_id: string;
  client_id: string;
  client_name: string;
  label: string;
  created_at: string;
  last_refreshed_at: string;
  last_upload_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
}

interface CodeRow {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  workspace_id: string;
  principal_id: string;
  label: string;
  connection_id: string | null;
  expires_at: string;
}

interface Request {
  client: ConnectClient;
  redirectUri: string;
  /** Present when the request is otherwise wrong: the redirect that reports it. */
  error: AuthorizeErrorResult | null;
  state: string | null;
  challenge: string;
}

const DAY = 86_400_000;
const LIVE = `revoked_at IS NULL AND expires_at > ?`;
const invalidGrant = () => new OAuthError("invalid_grant", "the grant is invalid, expired or revoked");

function redirectWith(redirectUri: string, params: Record<string, string>): string {
  // Appended as text so the registered URI stays byte for byte; it can hold no fragment.
  return `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${new URLSearchParams(params).toString()}`;
}

export class ConnectionService {
  private readonly now: () => Date;
  private readonly random: (n: number) => Uint8Array;
  private readonly store: GrantStore;
  private readonly authorizer: WorkspaceAuthorizer;

  constructor(
    private readonly db: SqlDatabase,
    opts: { authorizer: WorkspaceAuthorizer; now?: () => Date; random?: (n: number) => Uint8Array; store?: GrantStore },
  ) {
    this.authorizer = opts.authorizer;
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.store = opts.store ?? new GrantStore(db, { now: this.now, random: this.random });
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  private secret(prefix: string, bytes = 32): string {
    return prefix + base64url(this.random(bytes));
  }

  // ------------------------------------------------------------------ human side: approval page

  /** `client_id` and `redirect_uri` first: if either is wrong it throws and nothing is ever redirected to (§5.1). */
  private parse(params: AuthorizeParams, origin: string): Request {
    const client = decodeClientId(params.client_id);
    if (!client) throw new CaptureError("This connection request is not valid: unknown client.", 400, "INVALID_CLIENT");
    if (!redirectMatches(client.redirectUris, params.redirect_uri)) throw new CaptureError("This connection request is not valid: the return address is not this tool's.", 400, "INVALID_REDIRECT_URI");
    const redirectUri = params.redirect_uri;
    const state = typeof params.state === "string" && params.state.length <= CONNECT.stateMax ? params.state : null;
    let error: AuthorizeErrorResult["error"] | null = null;
    if (params.state !== undefined && params.state !== null && state === null) error = "invalid_request";
    else if (params.response_type !== "code") error = "unsupported_response_type";
    else if (params.code_challenge_method !== "S256" || !isChallenge(params.code_challenge)) error = "invalid_request";
    else if (params.resource !== resourceFor(origin)) error = "invalid_target";
    return {
      client,
      redirectUri,
      state,
      challenge: error ? "" : (params.code_challenge as string),
      error: error ? { status: "error", error, redirectTo: this.answer(redirectUri, { error }, state, origin) } : null,
    };
  }

  private answer(redirectUri: string, result: Record<string, string>, state: string | null, origin: string): string {
    return redirectWith(redirectUri, { ...result, ...(state !== null ? { state } : {}), iss: issuerFor(origin) });
  }

  private async liveCount(workspaceId: string): Promise<number> {
    const row = await this.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM capture_connections WHERE workspace_id = ? AND ${LIVE}`, [workspaceId, this.iso()]);
    return row?.n ?? 0;
  }

  private async requireAccess(who: HumanContext): Promise<void> {
    if (!(await this.authorizer.canRead(who.principalId, who.workspaceId))) throw new CaptureError("You do not have access to this workspace.", 403, "WORKSPACE_FORBIDDEN");
  }

  /** Displays only: nothing is written. */
  async preview(params: AuthorizeParams, who: HumanContext): Promise<ConnectPreview | AuthorizeErrorResult> {
    const req = this.parse(params, who.origin);
    if (req.error) return req.error;
    await this.requireAccess(who);
    return {
      status: "ready",
      client: { name: req.client.name, verified: false },
      redirectUri: req.redirectUri,
      workspaceId: who.workspaceId,
      scope: CONNECT.scope,
      defaultLabel: req.client.name,
      liveConnections: await this.liveCount(who.workspaceId),
      maxConnections: CONNECT.liveMax,
    };
  }

  /** Mints the single-use code. The connection itself is created at exchange and nowhere earlier. */
  async approve(params: AuthorizeParams, label: unknown, who: HumanContext): Promise<{ status: "approved"; redirectTo: string } | AuthorizeErrorResult> {
    const req = this.parse(params, who.origin);
    if (req.error) return req.error;
    await this.requireAccess(who);
    const name = label === undefined || label === null || (typeof label === "string" && label.trim() === "") ? req.client.name : typeof label === "string" ? label.trim() : label;
    if (!validName(name)) throw new CaptureError("label must be 1-60 printable characters.", 422, "SCHEMA_INVALID", [{ path: "label", reason: "invalid" }]);
    await purgeConnectData(this.db, this.now());
    if ((await this.liveCount(who.workspaceId)) >= CONNECT.liveMax) throw new CaptureError("Too many connected tools. Revoke one first.", 409, "TOO_MANY_CONNECTIONS");
    const code = this.secret("ecd_");
    await this.db.batch([
      {
        sql: `INSERT INTO capture_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, workspace_id, principal_id, label, created_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [await sha256Hex(code), req.client.clientId, req.redirectUri, req.challenge, who.workspaceId, who.principalId, name, this.iso(), this.iso(CONNECT.codeTtlS * 1000)],
      },
    ]);
    return { status: "approved", redirectTo: this.answer(req.redirectUri, { code }, req.state, who.origin) };
  }

  cancel(params: AuthorizeParams, who: HumanContext): { status: "cancelled"; redirectTo: string } | AuthorizeErrorResult {
    const req = this.parse(params, who.origin);
    return req.error ?? { status: "cancelled", redirectTo: this.answer(req.redirectUri, { error: "access_denied" }, req.state, who.origin) };
  }

  // ------------------------------------------------------------------ public client: token and revocation

  private requireClient(clientId: unknown, resource: unknown, origin: string): ConnectClient {
    const client = decodeClientId(clientId);
    if (!client) throw new OAuthError("invalid_client", "unknown client");
    if (resource !== resourceFor(origin)) throw new OAuthError("invalid_target", "resource must be this server's MCP endpoint");
    return client;
  }

  private mint(connection: { workspaceId: string; principalId: string; id: string }, atomic: AtomicMint): Promise<MintedGrant | null> {
    return this.store.mintIf(
      {
        workspaceId: connection.workspaceId,
        principalId: connection.principalId,
        tools: [CAPTURE_TOOL],
        ttlSeconds: CONNECT.accessTtlS,
        limits: { maxCalls: CAPTURE_GRANT.maxCallsHard },
        runRef: { issuer: "capture" },
        connectionId: connection.id,
      },
      atomic,
    );
  }

  private tokens(minted: MintedGrant, refreshToken: string): TokenResponse {
    return {
      access_token: minted.token,
      token_type: "Bearer",
      expires_in: Math.floor((Date.parse(minted.grant.expiresAt) - this.now().getTime()) / 1000),
      refresh_token: refreshToken,
      scope: CONNECT.scope,
    };
  }

  async exchangeCode(input: { code?: unknown; clientId?: unknown; redirectUri?: unknown; codeVerifier?: unknown; resource?: unknown }, origin: string): Promise<TokenResponse> {
    const client = this.requireClient(input.clientId, input.resource, origin);
    if (typeof input.code !== "string" || typeof input.redirectUri !== "string" || typeof input.codeVerifier !== "string") throw new OAuthError("invalid_request", "code, redirect_uri and code_verifier are required");
    const codeHash = await sha256Hex(input.code);
    const row = await this.db.first<CodeRow>(`SELECT * FROM capture_oauth_codes WHERE code_hash = ?`, [codeHash]);
    if (!row) throw invalidGrant();
    // Reuse of a spent code ends the connection it created (§5.3), whatever else the request says.
    if (row.connection_id) {
      await this.end(row.connection_id, "code_reuse");
      throw invalidGrant();
    }
    const now = this.iso();
    if (row.expires_at <= now || row.client_id !== client.clientId || row.redirect_uri !== input.redirectUri) throw invalidGrant();
    if (!isVerifier(input.codeVerifier) || (await s256(input.codeVerifier)) !== row.code_challenge) throw invalidGrant();
    if (!(await this.authorizer.canRead(row.principal_id, row.workspace_id))) throw invalidGrant();

    const connectionId = this.secret("con_", 16);
    const refresh = this.secret("ecr_");
    const refreshHash = await sha256Hex(refresh);
    // Claim the code, then insert everything only if this request's claim won; the limit is re-checked in the claim.
    const minted = await this.mint(
      { id: connectionId, workspaceId: row.workspace_id, principalId: row.principal_id },
      {
        before: (grantId) => [
          {
            sql: `UPDATE capture_oauth_codes SET connection_id = ? WHERE code_hash = ? AND connection_id IS NULL AND expires_at > ?
                    AND (SELECT COUNT(*) FROM capture_connections WHERE workspace_id = ? AND ${LIVE}) < ${CONNECT.liveMax}`,
            params: [connectionId, codeHash, now, row.workspace_id, now],
          },
          {
            sql: `INSERT INTO capture_connections (id, workspace_id, principal_id, client_id, client_name, label, created_at, last_refreshed_at, expires_at)
                  SELECT ?, workspace_id, principal_id, client_id, ?, label, ?, ?, ? FROM capture_oauth_codes WHERE code_hash = ? AND connection_id = ?`,
            params: [connectionId, client.name, now, now, this.iso(CONNECT.idleDays * DAY), codeHash, connectionId],
          },
          {
            sql: `INSERT INTO capture_connection_tokens (token_hash, connection_id, grant_id, created_at)
                  SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM capture_connections WHERE id = ?)`,
            params: [refreshHash, connectionId, grantId, now, connectionId],
          },
        ],
        guard: (grantId) => ({ sql: `EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ? AND grant_id = ?)`, params: [refreshHash, grantId] }),
      },
    );
    // The loser of two concurrent exchanges gets no second connection; only a later reuse revokes the first.
    if (!minted) throw invalidGrant();
    return this.tokens(minted, refresh);
  }

  /**
   * Rotation with rolling expiry (§5.4). Every decision is made inside one atomic batch, so concurrent refreshes of one
   * token see each other: a used token is accepted within 60 s of its first use, or while none of its successors was ever
   * presented; otherwise the connection is revoked as suspected theft. So is it when a replaced successor (a revoked row)
   * is presented: nobody honest holds a token whose answer was lost, so there are two holders.
   */
  async refresh(input: { refreshToken?: unknown; clientId?: unknown; resource?: unknown }, origin: string): Promise<TokenResponse> {
    const client = this.requireClient(input.clientId, input.resource, origin);
    if (typeof input.refreshToken !== "string") throw new OAuthError("invalid_request", "refresh_token is required");
    const oldHash = await sha256Hex(input.refreshToken);
    const conn = await this.db.first<ConnectionRow>(
      `SELECT c.* FROM capture_connections c JOIN capture_connection_tokens t ON t.connection_id = c.id WHERE t.token_hash = ?`,
      [oldHash],
    );
    // Bound to its client: another client_id learns nothing and changes nothing.
    if (!conn || conn.client_id !== client.clientId) throw invalidGrant();
    const now = this.iso();
    if (conn.revoked_at || conn.expires_at <= now) {
      await this.markSeen(oldHash, now);
      throw invalidGrant();
    }
    if (!(await this.authorizer.canRead(conn.principal_id, conn.workspace_id))) {
      await this.end(conn.id, "access_lost");
      throw invalidGrant();
    }

    const cutoff = this.iso(-CONNECT.reuseWindowMs);
    const refresh = this.secret("ecr_");
    const newHash = await sha256Hex(refresh);
    const live = `EXISTS (SELECT 1 FROM capture_connections WHERE id = ? AND ${LIVE})`;
    const liveParams: SqlValue[] = [conn.id, now];
    const seenSuccessor = `EXISTS (SELECT 1 FROM capture_connection_tokens WHERE parent_hash = ? AND seen_at IS NOT NULL)`;
    const oldIsStale = `EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ? AND revoked_at IS NULL AND used_at <= ?)`;

    const minted = await this.mint(
      { id: conn.id, workspaceId: conn.workspace_id, principalId: conn.principal_id },
      {
        before: (grantId): SqlStatement[] => [
          { sql: `UPDATE capture_connection_tokens SET seen_at = ? WHERE token_hash = ? AND seen_at IS NULL`, params: [now, oldHash] },
          { sql: `UPDATE capture_connection_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND ${live}`, params: [now, oldHash, ...liveParams] },
          // Suspected theft: a replaced successor, or an old used token after one of its successors was presented.
          {
            sql: `UPDATE capture_connections SET revoked_at = ?, revoke_reason = 'token_reuse' WHERE id = ? AND ${LIVE}
                    AND (EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ? AND revoked_at IS NOT NULL) OR (${oldIsStale} AND ${seenSuccessor}))`,
            params: [now, conn.id, now, oldHash, oldHash, cutoff, oldHash],
          },
          {
            sql: `UPDATE agent_tool_grants SET revoked_at = ? WHERE connection_id = ? AND revoked_at IS NULL
                    AND EXISTS (SELECT 1 FROM capture_connections WHERE id = ? AND revoke_reason = 'token_reuse')`,
            params: [now, conn.id, conn.id],
          },
          // Rule 2: replace the unseen successors. Ones issued in the last 60 s belong to parallel refreshes and stay.
          {
            sql: `UPDATE agent_tool_grants SET revoked_at = ? WHERE revoked_at IS NULL AND id IN
                    (SELECT grant_id FROM capture_connection_tokens WHERE parent_hash = ? AND seen_at IS NULL AND created_at <= ?)
                    AND ${oldIsStale} AND NOT ${seenSuccessor} AND ${live}`,
            params: [now, oldHash, cutoff, oldHash, cutoff, oldHash, ...liveParams],
          },
          {
            sql: `UPDATE capture_connection_tokens SET revoked_at = ? WHERE parent_hash = ? AND seen_at IS NULL AND created_at <= ? AND revoked_at IS NULL
                    AND ${oldIsStale} AND NOT ${seenSuccessor} AND ${live}`,
            params: [now, oldHash, cutoff, oldHash, cutoff, oldHash, ...liveParams],
          },
          {
            sql: `INSERT INTO capture_connection_tokens (token_hash, connection_id, parent_hash, grant_id, created_at)
                  SELECT ?, ?, ?, ?, ? WHERE ${live}
                    AND EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (used_at > ? OR NOT ${seenSuccessor}))`,
            params: [newHash, conn.id, oldHash, grantId, now, ...liveParams, oldHash, cutoff, oldHash],
          },
          {
            sql: `UPDATE capture_connections SET last_refreshed_at = ?, expires_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ?)`,
            params: [now, this.iso(CONNECT.idleDays * DAY), conn.id, newHash],
          },
        ],
        guard: (grantId) => ({ sql: `EXISTS (SELECT 1 FROM capture_connection_tokens WHERE token_hash = ? AND grant_id = ?)`, params: [newHash, grantId] }),
      },
    );
    if (!minted) throw invalidGrant();
    return this.tokens(minted, refresh);
  }

  private async markSeen(tokenHash: string, now: string): Promise<void> {
    await this.db.batch([{ sql: `UPDATE capture_connection_tokens SET seen_at = ? WHERE token_hash = ? AND seen_at IS NULL`, params: [now, tokenHash] }]);
  }

  /** RFC 7009: either token ends the whole connection. An unknown token changes nothing and is not reported. */
  async revokeToken(token: string): Promise<void> {
    const hash = await sha256Hex(token);
    const row = await this.db.first<{ connection_id: string }>(
      `SELECT connection_id FROM capture_connection_tokens WHERE token_hash = ?
        UNION SELECT connection_id FROM agent_tool_grants WHERE token_hash = ? AND connection_id IS NOT NULL LIMIT 1`,
      [hash, hash],
    );
    if (row) await this.end(row.connection_id, "client");
  }

  /** Immediate: the connection and every live grant of it, in one batch. The first reason is kept. */
  private async end(connectionId: string, reason: RevokeReason): Promise<void> {
    const now = this.iso();
    await this.db.batch([
      { sql: `UPDATE capture_connections SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL`, params: [now, reason, connectionId] },
      { sql: `UPDATE agent_tool_grants SET revoked_at = ? WHERE connection_id = ? AND revoked_at IS NULL`, params: [now, connectionId] },
    ]);
  }

  // ------------------------------------------------------------------ resource side (C2)

  /**
   * Bearer of the capture MCP endpoint. Accepts only grants WITH a connection, records that the token pair was presented
   * (§5.4 rule 2), checks the connection is live and re-checks access. Throws `ToolError` (every case is a 401).
   */
  async authenticate(token: string): Promise<ConnectionAuth> {
    const hash = await sha256Hex(token);
    // Recorded before the grant is read, so a refresh that would replace this pair either precedes the read or sees it.
    await this.db.batch([
      {
        sql: `UPDATE capture_connection_tokens SET seen_at = ? WHERE seen_at IS NULL
                AND grant_id IN (SELECT id FROM agent_tool_grants WHERE token_hash = ? AND connection_id IS NOT NULL)`,
        params: [this.iso(), hash],
      },
    ]);
    const grant = await this.store.getByToken(token);
    if (!grant || grant.runIssuer !== "capture" || !grant.connectionId) throw new ToolError("TOKEN_INVALID");
    assertUsable(grant, this.now());
    const conn = await this.db.first<ConnectionRow>(`SELECT * FROM capture_connections WHERE id = ?`, [grant.connectionId]);
    if (!conn) throw new ToolError("TOKEN_INVALID");
    if (conn.revoked_at) throw new ToolError("GRANT_REVOKED");
    if (conn.expires_at <= this.iso()) throw new ToolError("GRANT_EXPIRED");
    if (!grant.tools.includes(CAPTURE_TOOL)) throw new ToolError("TOOL_NOT_GRANTED");
    if (!(await this.authorizer.canRead(conn.principal_id, conn.workspace_id))) {
      await this.end(conn.id, "access_lost");
      throw new ToolError("GRANT_REVOKED");
    }
    return { grant, connectionId: conn.id, workspaceId: conn.workspace_id, principalId: conn.principal_id, label: conn.label, clientName: conn.client_name };
  }

  // ------------------------------------------------------------------ human side: connected tools

  /** Live connections, and ended ones for 30 days. Live ones come first, so the cap never hides one that can still upload. */
  async list(workspaceId: string): Promise<ConnectionSummary[]> {
    await purgeConnectData(this.db, this.now());
    const cutoff = this.iso(-CONNECT.endedVisibleDays * DAY);
    const rows = await this.db.all<ConnectionRow & { uploads: number }>(
      `SELECT c.*, (SELECT COUNT(*) FROM capture_receipts r WHERE r.workspace_id = c.workspace_id AND r.grant_key = c.id AND r.received_at > ?) AS uploads
         FROM capture_connections c WHERE c.workspace_id = ? AND COALESCE(c.revoked_at, c.expires_at) > ?
        ORDER BY (c.revoked_at IS NULL AND c.expires_at > ?) DESC, c.created_at DESC, c.id LIMIT 100`,
      [this.iso(-DAY), workspaceId, cutoff, this.iso()],
    );
    return rows.map((r) => this.summary(r, r.uploads));
  }

  private summary(r: ConnectionRow, uploads: number): ConnectionSummary {
    const state = r.revoked_at ? "revoked" : r.expires_at <= this.iso() ? "expired" : "active";
    return {
      id: r.id,
      label: r.label,
      clientName: r.client_name,
      createdAt: r.created_at,
      lastConnectedAt: r.last_refreshed_at,
      lastUploadAt: r.last_upload_at,
      uploadsLast24h: uploads,
      expiresAt: r.expires_at,
      state,
      revokeReason: r.revoke_reason as RevokeReason | null,
      endedAt: state === "revoked" ? r.revoked_at : state === "expired" ? r.expires_at : null,
    };
  }

  /** Owner-side revoke. Idempotent; a connection of another workspace is "not found". */
  async revoke(workspaceId: string, connectionId: string): Promise<ConnectionSummary> {
    const find = () =>
      this.db.first<ConnectionRow & { uploads: number }>(
        `SELECT c.*, (SELECT COUNT(*) FROM capture_receipts r WHERE r.workspace_id = c.workspace_id AND r.grant_key = c.id AND r.received_at > ?) AS uploads
           FROM capture_connections c WHERE c.id = ? AND c.workspace_id = ?`,
        [this.iso(-DAY), connectionId, workspaceId],
      );
    if (!(await find())) throw new CaptureError("not found", 404, "NOT_FOUND");
    await this.end(connectionId, "owner");
    const row = (await find())!;
    return this.summary(row, row.uploads);
  }
}
