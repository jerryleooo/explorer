import { ToolError } from "../src/agentTools/errors";
import { sha256Hex } from "../src/agentTools/canonical";
import { CAPTURE_TOOL } from "../src/agentTools/catalog";
import type { CallIdentity, GrantStore } from "../src/agentTools/grantStore";
import type { ToolGrant } from "../src/agentTools/types";
import { CaptureService, type WriteLimit } from "../src/capture/captureService";
import { CONNECT_UPLOADS } from "../src/capture/connect/types";
import { CaptureError } from "../src/capture/errors";
import type { AdmitResult } from "../src/capture/types";
import { SQL_NOW, type SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";

/**
 * The one upload path of the capture class (#42 §6, #110 slice C §6.3), shared by REST and MCP so validation, secret
 * screening, replay, debit, processing and audit cannot drift.
 */
const REJECT_CODES = ["SCHEMA_INVALID", "UNSUPPORTED_VERSION", "POSSIBLE_SECRET", "NOTHING_READABLE", "INPUT_TOO_LARGE"];
const REJECTS_PER_MINUTE = 20;

/** Counted from audit rows, so the limits survive restarts and need no extra column. A connection counts across its grants. */
export async function recentCount(db: SqlDatabase, now: () => Date, grant: ToolGrant, tool: string, statuses?: string[]): Promise<number> {
  const since = new Date(now().getTime() - 60_000).toISOString();
  const who = grant.connectionId ? `grant_id IN (SELECT id FROM agent_tool_grants WHERE connection_id = ?)` : `grant_id = ?`;
  const row = await db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM agent_tool_audit WHERE ${who} AND tool = ? AND created_at > ?${statuses ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : ""}`,
    [grant.connectionId ?? grant.id, tool, since, ...(statuses ?? [])],
  );
  return row?.n ?? 0;
}

const windowStart = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)`;
const secondsAgo = (windowMs: number) => `-${windowMs / 1000} seconds`;
const rateLimited = (waitSeconds: number) => new CaptureError("This connection has reached its upload limit. Try again later.", 429, "RATE_LIMITED", undefined, true, waitSeconds);

/** New receipts per connection in a rolling hour and day (§6.4), with the wait to report when one is full. On the database's clock, like the write. */
async function assertConnectionRate(db: SqlDatabase, workspaceId: string, connectionId: string): Promise<void> {
  let wait = 0;
  for (const { windowMs, max } of CONNECT_UPLOADS) {
    // The receipt that has to leave the window before another fits is the max-th newest one.
    const row = await db.first<{ received_at: string; at: string }>(
      `SELECT received_at, ${SQL_NOW} AS at FROM capture_receipts WHERE workspace_id = ? AND grant_key = ? AND received_at > ${windowStart} ORDER BY received_at DESC, id DESC LIMIT 1 OFFSET ?`,
      [workspaceId, connectionId, secondsAgo(windowMs), max - 1],
    );
    if (row) wait = Math.max(wait, Math.ceil((Date.parse(row.received_at) + windowMs - Date.parse(row.at)) / 1000), 1);
  }
  if (wait) throw rateLimited(wait);
}

/**
 * A connection stores a new receipt only while its request still holds the upload slot and both windows have room. The
 * counts are read by the insert itself, so a write that lands late, after another request took over, cannot exceed them.
 */
function connectionLimit(ctx: UploadContext, connectionId: string, callId: string, refused: (code: "RATE_LIMITED" | "CALL_TIMEOUT") => void): WriteLimit {
  const { db, store, grant } = ctx;
  // The condition reads the database's clock, so a write that lands late is judged by when it lands.
  return {
    async check(writeRefused = false) {
      try {
        await assertConnectionRate(db, grant.workspaceId, connectionId);
      } catch (err) {
        refused("RATE_LIMITED");
        throw err;
      }
      if (!(await store.holdsSlot(callId))) {
        refused("CALL_TIMEOUT");
        throw new ToolError("CALL_TIMEOUT", "The upload took too long and nothing was stored. Try again.", { retryAfterSeconds: 1 });
      }
      // A lease never comes back, so a refusal that can no longer be seen was a full window that has since moved on.
      if (writeRefused) {
        refused("RATE_LIMITED");
        throw rateLimited(1);
      }
    },
    condition() {
      const held = store.slotHeld(callId);
      const room = CONNECT_UPLOADS.map(
        () => `(SELECT COUNT(*) FROM capture_receipts WHERE workspace_id = ? AND grant_key = ? AND received_at > ${windowStart}) < ?`,
      );
      return {
        sql: [held.sql, ...room].join(" AND "),
        params: [...held.params, ...CONNECT_UPLOADS.flatMap(({ windowMs, max }) => [grant.workspaceId, connectionId, secondsAgo(windowMs), max])],
      };
    },
  };
}

export interface UploadContext {
  db: SqlDatabase;
  store: GrantStore;
  grant: ToolGrant;
  identity: CallIdentity;
  now: () => Date;
  /** Reads the memory; runs after the flood cap, so a flood is refused before any body is read. */
  read(): Promise<{ body: string; contentType: string; idempotencyKey?: string }>;
  /** Prefixed to `reviewUrl`; empty keeps it relative. */
  reviewOrigin?: string;
  /** Processing is deterministic; the answer does not wait for it where the runtime allows. */
  defer(run: Promise<void>): Promise<void>;
}

/** Throws `CaptureError` or `ToolError`, after writing the audit row. `payload` is exactly what the debit was charged for. */
export async function uploadCapture(ctx: UploadContext): Promise<{ payload: string; body: Record<string, unknown>; replayed: boolean }> {
  const { db, store, grant, now } = ctx;
  const connectionId = grant.connectionId;
  let identity = ctx.identity;
  let admitted = false;
  /** Set when the connection's limit stopped the write, so nothing was stored. */
  let refused: "RATE_LIMITED" | "CALL_TIMEOUT" | undefined;
  const started = now().getTime();
  try {
    // Reject flood cap (20/min) runs before any body is read.
    if ((await recentCount(db, now, grant, CAPTURE_TOOL, REJECT_CODES)) >= REJECTS_PER_MINUTE) throw new CaptureError("Too many rejected uploads. Slow down.", 429, "RATE_LIMITED", undefined, true, 30);
    const input = await ctx.read();
    identity = { ...identity, argsDigest: await sha256Hex(input.body) };
    const repo = new SqlGraphRepository(db, { workspaceId: grant.workspaceId });
    const service = new CaptureService(db, repo, { workspaceId: grant.workspaceId, now });
    const id = identity;
    const result: AdmitResult = await service.admit({
      body: input.body,
      contentType: input.contentType,
      // A connection's receipts are keyed by the connection, so a retry after a token refresh is still a replay.
      grantKey: connectionId ?? grant.id,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      beforeWrite: async () => {
        await store.admit(grant, id);
        admitted = true;
      },
      ...(connectionId ? { writeLimit: connectionLimit(ctx, connectionId, identity.callId, (code) => (refused = code)) } : {}),
    });
    if (connectionId && !result.replayed) {
      await db.batch([{ sql: `UPDATE capture_connections SET last_upload_at = ? WHERE id = ?`, params: [now().toISOString(), connectionId] }]);
    }
    if (result.needsProcessing) {
      await ctx.defer(
        service.process(result.captureId).then(
          () => undefined,
          (err) => console.error("capture processing failed", err instanceof Error ? err.message : err),
        ),
      );
    }
    const body = { receiptId: result.receiptId, captureId: result.captureId, status: result.status, inMap: false, duplicate: result.duplicate, ...(result.replayed ? { replayed: true } : {}), reviewUrl: `${ctx.reviewOrigin ?? ""}${result.reviewUrl}` };
    const payload = JSON.stringify(body);
    if (admitted) {
      const code = await store.settle(grant, id, { bytes: new TextEncoder().encode(payload).byteLength, refs: {}, resultCount: 1, latencyMs: now().getTime() - started });
      if (code) throw new ToolError(code);
      // Another request may have stored this receipt between the check and the debit: a replay never costs an upload.
      if (result.replayed) await store.refund(grant.id);
    } else {
      // A replay: settled as a replay, no slot and no debit (§5.1.1).
      await store.audit(grant, id, "ok");
    }
    return { payload, body, replayed: result.replayed };
  } catch (err) {
    if (admitted) {
      await store.finalizeError(identity, refused ?? "INTERNAL_ERROR", now().getTime() - started).catch(() => undefined);
      // The slot was taken but the limit stopped the write, so the call is given back.
      if (refused) await store.refund(grant.id).catch(() => undefined);
    } else if (err instanceof CaptureError) await store.audit(grant, identity, err.code).catch(() => undefined);
    throw err;
  }
}
