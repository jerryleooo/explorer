import { SQL_NOW, type SqlDatabase, type SqlStatement, type SqlValue } from "../storage/sql";
import type { ClaimOrigin } from "../domain/types";
import {
  AUDIENCE,
  AUDIT_PURGE_PER_MINT,
  AUDIT_RETENTION_DAYS,
  BIND_WINDOW_S,
  CAPTURE_AUDIENCE,
  CAPTURE_GRANT,
  CAPTURE_MCP_AUDIENCE,
  CAPTURE_TOOL,
  isReadTool,
  GRANT_TTL_DEFAULT_S,
  GRANT_TTL_MAX_S,
  LIMIT_DEFAULTS,
  LIMIT_HARD,
  SLOT_LEASE_GRACE_MS,
  TOOL_NAMES,
  type GrantToolName,
} from "./catalog";
import { base64url, canonicalJson, sha256Hex } from "./canonical";
import { ToolError, type ToolErrorCode } from "./errors";
import type { GrantLimits, GrantReceipt, ReturnedRefs, RevisionPin, ToolGrant, Transport, VerifiedCaller } from "./types";

export interface GrantRow {
  id: string;
  token_hash: string;
  workspace_id: string;
  principal_id: string;
  tools: string;
  revision_seq: number;
  revision_id: string;
  run_issuer: string;
  run_id: string | null;
  app_slug: string | null;
  agentaab_user_hash: string | null;
  client_run_id: string | null;
  bind_proof_hash: string | null;
  bind_deadline_at: string | null;
  bound_at: string | null;
  audience: string;
  producing_claim_origin: string;
  turn_source_ids: string;
  max_calls: number;
  max_response_bytes: number;
  max_call_ms: number;
  max_parallel_calls: number;
  calls_used: number;
  response_bytes_used: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  connection_id: string | null;
}

export function grantFromRow(r: GrantRow): ToolGrant {
  return {
    id: r.id,
    tokenHash: r.token_hash,
    workspaceId: r.workspace_id,
    principalId: r.principal_id,
    tools: JSON.parse(r.tools) as GrantToolName[],
    revision: { seq: r.revision_seq, revisionId: r.revision_id },
    runIssuer: r.run_issuer as ToolGrant["runIssuer"],
    runId: r.run_id,
    appSlug: r.app_slug,
    agentaabUserHash: r.agentaab_user_hash,
    clientRunId: r.client_run_id,
    bindProofHash: r.bind_proof_hash,
    bindDeadlineAt: r.bind_deadline_at,
    boundAt: r.bound_at,
    audience: r.audience,
    producingClaimOrigin: r.producing_claim_origin as ClaimOrigin,
    turnSourceIds: JSON.parse(r.turn_source_ids) as string[],
    limits: { maxCalls: r.max_calls, maxResponseBytesTotal: r.max_response_bytes, maxCallMs: r.max_call_ms, maxParallelCalls: r.max_parallel_calls },
    usage: { calls: r.calls_used, responseBytes: r.response_bytes_used },
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    connectionId: r.connection_id,
  };
}

/** Explorer principal → agentaab End User ID, fixed by the issuer (§4.2). Opaque, stable, carries no email. */
export async function agentaabEndUserId(principalId: string): Promise<string> {
  return "exp_" + (await sha256Hex("explorer-end-user:v1:" + principalId)).slice(0, 32);
}

/** What agentaab derives for the run's End User (#1477 spec §3.2). */
export async function runtimeUserHash(appSlug: string, endUserId: string): Promise<string> {
  return sha256Hex(`${appSlug}:${endUserId}`);
}

export async function scopeDigest(workspaceId: string, principalId: string): Promise<string> {
  return "sha256:" + (await sha256Hex(canonicalJson({ audience: AUDIENCE, workspaceId, principalId })));
}

export const hashToken = (token: string) => sha256Hex(token);

export interface MintInput {
  workspaceId: string;
  principalId: string;
  tools: readonly GrantToolName[];
  /** Defaults to head (resolved here). */
  revision?: RevisionPin;
  runRef: { issuer: "agentaab" | "local" | "capture"; runId?: string | null; appSlug?: string | null; agentaabUserHash?: string | null };
  /** `explicit_bind_proof` only: set when `runRef.runId` is absent for an agentaab grant. */
  clientRunId?: string;
  limits?: Partial<GrantLimits>;
  ttlSeconds?: number;
  producingClaimOrigin?: ClaimOrigin;
  turnSourceIds?: readonly string[];
  /** #110 slice C: a capture grant issued to a persistent connection; it gets the MCP audience. */
  connectionId?: string;
}

/** Statements that run in the mint's batch, and the condition (on rows they write) under which the grant row is inserted. */
export interface AtomicMint {
  before: (grantId: string) => SqlStatement[];
  guard: (grantId: string) => { sql: string; params: SqlValue[] };
}

export interface MintedGrant {
  token: string;
  grant: ToolGrant;
  scopeDigest: string;
  /** One-time bind secret (`egb_…`), `explicit_bind_proof` only. Never stored. */
  bindSecret?: string;
}

export interface CallIdentity {
  callId: string;
  toolCallId: string | null;
  caller: VerifiedCaller;
  transport: Transport;
  tool: string;
  argsDigest: string;
  runId: string | null;
}

const CLIENT_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export class GrantStore {
  private readonly now: () => Date;
  private readonly random: (n: number) => Uint8Array;

  constructor(
    private readonly db: SqlDatabase,
    opts: { now?: () => Date; random?: (n: number) => Uint8Array } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
  }

  private iso(): string {
    return this.now().toISOString();
  }

  newId(prefix: string): string {
    return `${prefix}${base64url(this.random(16))}`;
  }

  // ---- mint ---------------------------------------------------------------------------------------------------

  async mint(input: MintInput): Promise<MintedGrant> {
    return (await this.doMint(input))!;
  }

  /**
   * #42 §5.3 step 4: mints only when `guard` (an `EXISTS`-style condition on rows written by `before`, in the same atomic
   * batch) holds, so the plaintext token is delivered at most once. `null` when the guard failed and nothing was inserted.
   */
  async mintIf(input: MintInput, atomic: AtomicMint): Promise<MintedGrant | null> {
    return this.doMint(input, atomic);
  }

  private async doMint(input: MintInput, atomic?: AtomicMint): Promise<MintedGrant | null> {
    const tools = [...new Set(input.tools)];
    const capture = input.runRef.issuer === "capture";
    // #42: a capture grant holds exactly `capture_upload`; a read grant never holds it (K4, no widening in either direction).
    const catalog: readonly string[] = capture ? [CAPTURE_TOOL] : TOOL_NAMES;
    if (tools.length === 0 || tools.some((t) => !catalog.includes(t))) throw new ToolError("INVALID_ARGS", "tools must be a non-empty subset of the catalog");
    if (input.connectionId && !capture) throw new ToolError("INVALID_ARGS", "only a capture grant has a connection");
    const ttlMax = capture ? CAPTURE_GRANT.ttlMaxS : GRANT_TTL_MAX_S;
    const ttl = input.ttlSeconds ?? (capture ? CAPTURE_GRANT.ttlDefaultS : GRANT_TTL_DEFAULT_S);
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > ttlMax) throw new ToolError("LIMIT_EXCEEDED", `ttlSeconds must be 1..${ttlMax}`);
    const limits = capture ? captureLimits(input.limits?.maxCalls) : clampLimits(input.limits);
    const turnSourceIds = [...new Set(input.turnSourceIds ?? [])];
    if (turnSourceIds.length > 20) throw new ToolError("LIMIT_EXCEEDED", "turnSourceIds is capped at 20");
    const issuer = input.runRef.issuer;
    let runId: string | null = null;
    let appSlug: string | null = null;
    let userHash: string | null = null;
    let clientRunId: string | null = null;
    let bindSecret: string | undefined;
    let proofHash: string | null = null;
    let deadline: string | null = null;
    const nowDate = this.now();
    const now = nowDate.toISOString();
    if (issuer === "local" || issuer === "capture") {
      if (input.runRef.runId || input.runRef.appSlug || input.runRef.agentaabUserHash || input.clientRunId) throw new ToolError("INVALID_ARGS", "a local grant has no run binding");
    } else {
      appSlug = input.runRef.appSlug ?? null;
      userHash = input.runRef.agentaabUserHash ?? null;
      if (!appSlug || !userHash) throw new ToolError("INVALID_ARGS", "an agentaab grant needs appSlug and agentaabUserHash");
      if (input.runRef.runId) {
        runId = input.runRef.runId;
      } else {
        if (!input.clientRunId || !CLIENT_RUN_ID.test(input.clientRunId)) throw new ToolError("INVALID_ARGS", "explicit_bind_proof needs a valid clientRunId");
        clientRunId = input.clientRunId;
        bindSecret = "egb_" + base64url(this.random(32));
        proofHash = await sha256Hex(bindSecret);
        deadline = new Date(nowDate.getTime() + BIND_WINDOW_S * 1000).toISOString();
      }
    }
    // A capture grant reads nothing: the pin is the head when there is one and is otherwise ignored.
    const revision = capture ? await this.captureRevision(input.workspaceId) : await this.resolveRevision(input.workspaceId, input.revision);
    if (turnSourceIds.length) {
      const found = await this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ? AND id IN (${turnSourceIds.map(() => "?").join(", ")})`, [input.workspaceId, ...turnSourceIds]);
      if (found.length !== turnSourceIds.length) throw new ToolError("INVALID_ARGS", "a turn source is not in this workspace");
    }
    const token = "egt_" + base64url(this.random(32));
    const id = `grt_${base64url(this.random(18))}`;
    const row: SqlValue[] = [
      id,
      await hashToken(token),
      input.workspaceId,
      input.principalId,
      JSON.stringify(tools),
      revision.seq,
      revision.revisionId,
      issuer,
      runId,
      appSlug,
      userHash,
      clientRunId,
      proofHash,
      deadline,
      runId ? now : null,
      input.connectionId ? CAPTURE_MCP_AUDIENCE : capture ? CAPTURE_AUDIENCE : AUDIENCE,
      issuer === "local" || capture ? "ai" : (input.producingClaimOrigin ?? "ai"),
      JSON.stringify(turnSourceIds),
      limits.maxCalls,
      limits.maxResponseBytesTotal,
      limits.maxCallMs,
      limits.maxParallelCalls,
      now,
      new Date(nowDate.getTime() + ttl * 1000).toISOString(),
      input.connectionId ?? null,
    ];
    const guard = atomic?.guard(id);
    const cutoff = new Date(nowDate.getTime() - AUDIT_RETENTION_DAYS * 86_400_000).toISOString();
    await this.db.batch([
      // Retention: at most 500 rows per mint, no cron (§8).
      { sql: `DELETE FROM agent_tool_audit WHERE id IN (SELECT id FROM agent_tool_audit WHERE created_at < ? LIMIT ${AUDIT_PURGE_PER_MINT})`, params: [cutoff] },
      ...(atomic?.before(id) ?? []),
      {
        sql: `INSERT INTO agent_tool_grants (id, token_hash, workspace_id, principal_id, tools, revision_seq, revision_id, run_issuer, run_id, app_slug,
                agentaab_user_hash, client_run_id, bind_proof_hash, bind_deadline_at, bound_at, audience, producing_claim_origin, turn_source_ids,
                max_calls, max_response_bytes, max_call_ms, max_parallel_calls, created_at, expires_at, connection_id)
              ${guard ? `SELECT ${row.map(() => "?").join(", ")} WHERE ${guard.sql}` : `VALUES (${row.map(() => "?").join(", ")})`}`,
        params: guard ? [...row, ...guard.params] : row,
      },
    ]);
    const grant = await this.getById(id);
    if (!grant) return null;
    return { token, grant, scopeDigest: await scopeDigest(grant.workspaceId, grant.principalId), ...(bindSecret ? { bindSecret } : {}) };
  }

  private async captureRevision(workspaceId: string): Promise<RevisionPin> {
    const row = await this.db.first<{ seq: number; id: string }>(`SELECT seq, id FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`, [workspaceId]);
    return row ? { seq: row.seq, revisionId: row.id } : { seq: 0, revisionId: "none" };
  }

  private async resolveRevision(workspaceId: string, pin: RevisionPin | undefined): Promise<RevisionPin> {
    const row = pin
      ? await this.db.first<{ seq: number; id: string }>(`SELECT seq, id FROM graph_revisions WHERE workspace_id = ? AND seq = ?`, [workspaceId, pin.seq])
      : await this.db.first<{ seq: number; id: string }>(`SELECT seq, id FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`, [workspaceId]);
    if (!row) throw new ToolError("REVISION_UNAVAILABLE", "the revision does not exist");
    if (pin && row.id !== pin.revisionId) throw new ToolError("REVISION_MISMATCH", "revisionId does not match the revision at seq");
    return { seq: row.seq, revisionId: row.id };
  }

  // ---- lookup -------------------------------------------------------------------------------------------------

  async getById(id: string): Promise<ToolGrant | null> {
    const row = await this.db.first<GrantRow>(`SELECT * FROM agent_tool_grants WHERE id = ?`, [id]);
    return row ? grantFromRow(row) : null;
  }

  async getByToken(token: string): Promise<ToolGrant | null> {
    const row = await this.db.first<GrantRow>(`SELECT * FROM agent_tool_grants WHERE token_hash = ?`, [await hashToken(token)]);
    return row ? grantFromRow(row) : null;
  }

  async getByIdAndToken(id: string, token: string): Promise<ToolGrant | null> {
    const row = await this.db.first<GrantRow>(`SELECT * FROM agent_tool_grants WHERE id = ? AND token_hash = ?`, [id, await hashToken(token)]);
    return row ? grantFromRow(row) : null;
  }

  async revisionState(grant: ToolGrant): Promise<"ok" | "gone" | "mismatch"> {
    const row = await this.db.first<{ id: string }>(`SELECT id FROM graph_revisions WHERE workspace_id = ? AND seq = ?`, [grant.workspaceId, grant.revision.seq]);
    if (!row) return "gone";
    return row.id === grant.revision.revisionId ? "ok" : "mismatch";
  }

  async receipt(grant: ToolGrant): Promise<GrantReceipt> {
    return {
      grant_id: grant.id,
      run_id: grant.runId!,
      app_slug: grant.appSlug!,
      runtime_user_hash: grant.agentaabUserHash!,
      audience: AUDIENCE,
      resource_scope_digest: await scopeDigest(grant.workspaceId, grant.principalId),
      revision: { seq: grant.revision.seq, revisionId: grant.revision.revisionId },
      allowed_tool_ids: grant.tools.filter(isReadTool),
      expires_at: grant.expiresAt,
    };
  }

  // ---- bind / revoke ------------------------------------------------------------------------------------------

  /** The atomic one-time bind (§4.3). Throws the §4.3 code when no row matched. Live checks run before, in the caller. */
  async bind(grant: ToolGrant, req: { runId: string; clientRunId: string; bindSecret: string; appSlug: string; userHash: string }): Promise<ToolGrant> {
    const now = this.iso();
    const won = await this.db.first<GrantRow>(
      `UPDATE agent_tool_grants SET run_id = ?, bound_at = ?, bind_proof_hash = NULL
        WHERE id = ? AND token_hash = ? AND run_issuer = 'agentaab' AND run_id IS NULL AND bind_proof_hash = ? AND client_run_id = ?
          AND app_slug = ? AND agentaab_user_hash = ? AND revoked_at IS NULL AND expires_at > ? AND bind_deadline_at > ? RETURNING *`,
      [req.runId, now, grant.id, grant.tokenHash, await sha256Hex(req.bindSecret), req.clientRunId, req.appSlug, req.userHash, now, now],
    );
    if (won) return grantFromRow(won);
    const cur = (await this.getById(grant.id))!;
    let code: ToolErrorCode;
    if (cur.runIssuer !== "agentaab") code = "GRANT_BINDING_PROOF_INVALID";
    else if (cur.agentaabUserHash !== req.userHash) code = "GRANT_PRINCIPAL_MISMATCH";
    else if (cur.revokedAt) code = "GRANT_REVOKED";
    else if (cur.expiresAt <= now) code = "GRANT_EXPIRED";
    else if (cur.runId !== null) code = "GRANT_ALREADY_BOUND";
    else if (cur.bindDeadlineAt !== null && cur.bindDeadlineAt <= now) code = "GRANT_BINDING_EXPIRED";
    else code = "GRANT_BINDING_PROOF_INVALID";
    throw new ToolError(code);
  }

  /** Gives back one admitted call that turned out to be a replay (#42 §5.1.1). Never below zero. */
  async refund(grantId: string): Promise<void> {
    await this.db.batch([{ sql: `UPDATE agent_tool_grants SET calls_used = calls_used - 1 WHERE id = ? AND calls_used > 0`, params: [grantId] }]);
  }

  /** Idempotent. */
  async revokeClientRun(workspaceId: string, principalId: string, clientRunId: string): Promise<void> {
    await this.db.batch([{
      sql: `UPDATE agent_tool_grants SET revoked_at = ? WHERE workspace_id = ? AND principal_id = ?
            AND client_run_id = ? AND run_issuer = 'agentaab' AND revoked_at IS NULL`,
      params: [this.iso(), workspaceId, principalId, clientRunId],
    }]);
  }

  async revoke(id: string): Promise<void> {
    await this.db.batch([{ sql: `UPDATE agent_tool_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, params: [this.iso(), id] }]);
  }

  // ---- admission and settlement (§7.2) ------------------------------------------------------------------------

  /** Returns on admission; throws the §7.2 code otherwise (after writing a finalized audit row with that code). */
  async admit(grant: ToolGrant, call: CallIdentity): Promise<void> {
    const nowDate = this.now();
    const now = nowDate.toISOString();
    const lease = new Date(nowDate.getTime() + grant.limits.maxCallMs + SLOT_LEASE_GRACE_MS).toISOString();
    const g = grant.id;
    // A connection holds one running slot across all of its grants, so whatever is checked while holding it (the upload
    // limits, #110 §6.4) cannot be passed twice at once. Part of the claiming UPDATE, so two grants cannot both take it.
    const connectionFree = grant.connectionId
      ? ` AND NOT EXISTS (SELECT 1 FROM agent_tool_audit a JOIN agent_tool_grants s ON s.id = a.grant_id
                          WHERE s.connection_id = ? AND a.status = 'running' AND a.lease_until > ?)`
      : "";
    await this.db.batch([
      {
        sql: `UPDATE agent_tool_audit SET status = 'CALL_TIMEOUT', response_bytes = 0, returned_refs = '{}', finished_at = ?
               WHERE grant_id = ? AND status = 'running' AND lease_until <= ?`,
        params: [now, g, now],
      },
      {
        sql: `UPDATE agent_tool_grants SET calls_used = calls_used + 1, last_admit_id = ?
               WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND calls_used < max_calls AND response_bytes_used < max_response_bytes
                 AND (SELECT count(*) FROM agent_tool_audit a WHERE a.grant_id = ? AND a.status = 'running') < max_parallel_calls${connectionFree}`,
        params: [call.callId, g, now, g, ...(grant.connectionId ? [grant.connectionId, now] : [])],
      },
      {
        sql: `INSERT INTO agent_tool_audit (id, grant_id, workspace_id, run_id, tool_call_id, caller_kind, caller_id, transport, tool, args_digest,
                revision_seq, status, returned_refs, response_bytes, latency_ms, lease_until, created_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', '{}', 0, 0, ?, ?
               WHERE EXISTS (SELECT 1 FROM agent_tool_grants WHERE id = ? AND last_admit_id = ?)`,
        params: [call.callId, g, grant.workspaceId, call.runId, call.toolCallId, call.caller.kind, call.caller.principalId, call.transport, call.tool, call.argsDigest, grant.revision.seq, lease, now, g, call.callId],
      },
    ]);
    const slot = await this.db.first<{ id: string }>(`SELECT id FROM agent_tool_audit WHERE id = ?`, [call.callId]);
    if (slot) return;
    const cur = (await this.getById(g))!;
    let code: ToolErrorCode;
    if (cur.revokedAt) code = "GRANT_REVOKED";
    else if (cur.expiresAt <= now) code = "GRANT_EXPIRED";
    else if (cur.usage.calls >= cur.limits.maxCalls || cur.usage.responseBytes >= cur.limits.maxResponseBytesTotal) code = "GRANT_BUDGET_EXHAUSTED";
    else code = "PARALLEL_LIMIT";
    await this.audit(grant, call, code);
    throw new ToolError(code, undefined, code === "PARALLEL_LIMIT" ? { retryAfterSeconds: 1 } : {});
  }

  /** True while the call's slot is still its own: admitted, not finalized and inside its lease when the statement runs. */
  slotHeld(callId: string): { sql: string; params: SqlValue[] } {
    return { sql: `EXISTS (SELECT 1 FROM agent_tool_audit WHERE id = ? AND status = 'running' AND lease_until > ${SQL_NOW})`, params: [callId] };
  }

  async holdsSlot(callId: string): Promise<boolean> {
    const held = this.slotHeld(callId);
    return (await this.db.first(`SELECT 1 AS x WHERE ${held.sql}`, held.params)) !== null;
  }

  /**
   * Settles a delivered response: charges `bytes` and finalizes the slot as `ok` in one batch. Returns `null` when
   * the response may be sent, else the code that replaces it (nothing of the response is disclosed).
   */
  async settle(grant: ToolGrant, call: CallIdentity, done: { bytes: number; refs: ReturnedRefs; resultCount: number | null; latencyMs: number }): Promise<ToolErrorCode | null> {
    const now = this.iso();
    const g = grant.id;
    const id = call.callId;
    await this.db.batch([
      {
        sql: `UPDATE agent_tool_grants SET response_bytes_used = response_bytes_used + ?, last_settle_id = ?
               WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND response_bytes_used + ? <= max_response_bytes
                 AND EXISTS (SELECT 1 FROM agent_tool_audit WHERE id = ? AND status = 'running' AND lease_until > ?)`,
        params: [done.bytes, id, g, now, done.bytes, id, now],
      },
      {
        sql: `UPDATE agent_tool_audit SET status = 'ok', response_bytes = ?, returned_refs = ?, result_count = ?, latency_ms = ?, finished_at = ?
               WHERE id = ? AND status = 'running' AND EXISTS (SELECT 1 FROM agent_tool_grants WHERE id = ? AND last_settle_id = ?)`,
        params: [done.bytes, JSON.stringify(done.refs), done.resultCount, done.latencyMs, now, id, g, id],
      },
      {
        sql: `UPDATE agent_tool_audit SET response_bytes = 0, returned_refs = '{}', latency_ms = ?, finished_at = ?,
                status = (SELECT CASE WHEN gr.revoked_at IS NOT NULL THEN 'GRANT_REVOKED'
                                      WHEN gr.expires_at <= ? THEN 'GRANT_EXPIRED'
                                      WHEN agent_tool_audit.lease_until <= ? THEN 'CALL_TIMEOUT'
                                      ELSE 'GRANT_BUDGET_EXHAUSTED' END FROM agent_tool_grants gr WHERE gr.id = ?)
               WHERE id = ? AND status = 'running'`,
        params: [done.latencyMs, now, now, now, g, id],
      },
    ]);
    const row = await this.db.first<{ status: string }>(`SELECT status FROM agent_tool_audit WHERE id = ?`, [id]);
    if (!row || row.status === "ok") return row ? null : "CALL_TIMEOUT";
    return row.status as ToolErrorCode;
  }

  /** A tool error, schema error or timeout finalizes the slot with its code, bytes uncharged (§7.2 "Other finalization"). */
  async finalizeError(call: CallIdentity, code: ToolErrorCode | "INTERNAL_ERROR" | "RATE_LIMITED", latencyMs: number): Promise<void> {
    await this.db.batch([
      {
        sql: `UPDATE agent_tool_audit SET status = ?, response_bytes = 0, returned_refs = '{}', latency_ms = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
        params: [code, latencyMs, this.iso(), call.callId],
      },
    ]);
  }

  /** One finalized audit row for a request that takes no slot (discovery, bind, verify, revoke, rejected calls). */
  async audit(grant: ToolGrant, call: CallIdentity, status: string): Promise<void> {
    await this.db.batch([auditRow(grant, call, status, this.iso())]);
  }

  async listAudit(grantId: string): Promise<Array<{ id: string; toolCallId: string | null; tool: string; status: string; callerKind: string; callerId: string; transport: string; revisionSeq: number | null; responseBytes: number; refs: ReturnedRefs; createdAt: string }>> {
    const rows = await this.db.all<Record<string, unknown>>(`SELECT * FROM agent_tool_audit WHERE grant_id = ? ORDER BY created_at, id`, [grantId]);
    return rows.map((r) => ({
      id: r.id as string,
      toolCallId: r.tool_call_id as string | null,
      tool: r.tool as string,
      status: r.status as string,
      callerKind: r.caller_kind as string,
      callerId: r.caller_id as string,
      transport: r.transport as string,
      revisionSeq: r.revision_seq as number | null,
      responseBytes: r.response_bytes as number,
      refs: JSON.parse(r.returned_refs as string) as ReturnedRefs,
      createdAt: r.created_at as string,
    }));
  }
}

function auditRow(grant: ToolGrant, call: CallIdentity, status: string, now: string): SqlStatement {
  return {
    sql: `INSERT INTO agent_tool_audit (id, grant_id, workspace_id, run_id, tool_call_id, caller_kind, caller_id, transport, tool, args_digest,
            revision_seq, status, returned_refs, response_bytes, latency_ms, finished_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, ?, ?)`,
    params: [call.callId, grant.id, grant.workspaceId, call.runId, call.toolCallId, call.caller.kind, call.caller.principalId, call.transport, call.tool, call.argsDigest, grant.revision.seq, status, now, now],
  };
}

/** #42 §5.1.1: uploads are the budget; a receipt is tiny; one upload at a time. */
export function captureLimits(maxCalls?: number): GrantLimits {
  const n = maxCalls ?? CAPTURE_GRANT.maxCallsDefault;
  if (!Number.isInteger(n) || n <= 0) throw new ToolError("INVALID_ARGS", "maxCalls must be a positive integer");
  const calls = Math.min(n, CAPTURE_GRANT.maxCallsHard);
  return { maxCalls: calls, maxResponseBytesTotal: CAPTURE_GRANT.responseBytesPerCall * calls, maxCallMs: CAPTURE_GRANT.maxCallMs, maxParallelCalls: 1 };
}

export function clampLimits(input: Partial<GrantLimits> | undefined): GrantLimits {
  const pick = (key: keyof GrantLimits) => {
    const v = input?.[key] ?? LIMIT_DEFAULTS[key];
    if (!Number.isInteger(v) || v <= 0) throw new ToolError("INVALID_ARGS", `limits.${key} must be a positive integer`);
    return Math.min(v, LIMIT_HARD[key]);
  };
  return { maxCalls: pick("maxCalls"), maxResponseBytesTotal: pick("maxResponseBytesTotal"), maxCallMs: pick("maxCallMs"), maxParallelCalls: pick("maxParallelCalls") };
}
