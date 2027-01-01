import { TurnService } from "../conversation/turnService";
import type { AdmissionPlan, ConversationTurn, ValidationNote } from "../conversation/types";
import { guessSourceKind } from "../domain/guessSourceKind";
import { SQL_NOW, type SqlDatabase, type SqlStatement, type SqlValue } from "../storage/sql";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { isNotNullConstraintError, isUniqueConstraintError } from "../storage/sqlHelpers";
import { purgeConnectData } from "./connect/purge";
import { CaptureError } from "./errors";
import type { AdmitResult, CaptureStatus, CaptureView } from "./types";
import { CAPTURE_RETENTION_DAYS } from "./limits";
import { renderCapture } from "./render";
import type { CaptureEnvelope } from "./schema";
import { CaptureStructuralPatcher } from "./structuralPatcher";
import { normalizeEnvelope, validateCapture, type ValidatedCapture } from "./validate";

export type { AdmitResult, CaptureStatus, CaptureView, ReceiptView } from "./types";
export const MANUAL_GRANT_KEY = "manual";
export const captureThreadId = (captureId: string) => `thread:capture:${captureId}`;
export const captureClientTurnId = (captureId: string) => `capture:${captureId}`;

export interface AdmitInput {
  body: string;
  contentType?: string;
  /** `manual` for an Access-session upload, a persistent connection's id, otherwise the minting grant id. */
  grantKey: string;
  allowSecretPaths?: ReadonlySet<string> | "all";
  /** The `Idempotency-Key` header of a network upload. It must agree with the body's `clientCaptureId` when both are given. */
  idempotencyKey?: string;
  /**
   * Runs after validation and the replay check, immediately before anything is written (#42 §5.1.1): the network class debits
   * the grant's budget here, so a rejection or a replay never costs an upload. Throwing aborts the admission.
   */
  beforeWrite?: () => Promise<void>;
  /** What must still be true when a new receipt commits. Applies only to a key that has no receipt yet. */
  writeLimit?: WriteLimit;
}

export interface WriteLimit {
  /**
   * Throws if the receipt may not be stored. Runs before writing, and again after a failed write to name the reason.
   * `writeRefused` says that `condition` stopped that write: it then always throws, even if the reason has passed since.
   */
  check(writeRefused?: boolean): Promise<void>;
  /**
   * The same rule as SQL, evaluated by the statement that inserts the receipt: false aborts that whole write. A guarded
   * receipt is stamped `received_at` by the database in that statement, so the rule and the stamp share one instant.
   */
  condition(): { sql: string; params: SqlValue[] };
}

interface CaptureRow {
  id: string;
  workspace_id: string;
  envelope_digest: string;
  dedupe_key: string | null;
  format: string;
  title: string;
  status: string;
  source_id: string | null;
  turn_id: string | null;
  item_count: number;
  byte_size: number;
  raw_envelope: string | null;
  notes: string;
  purge_after: string | null;
  purged_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ReceiptRow {
  id: string;
  capture_id: string;
  grant_key: string;
  client_capture_id: string;
  request_hash: string;
  client: string;
  transfer: string;
  limitations: string;
  received_at: string;
}

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

export interface CaptureServiceOptions {
  workspaceId: string;
  now?: () => Date;
  newId?: () => string;
}

/** The source a capture is stored as: a typed capture renders to Markdown; a Markdown-only capture is its own text (§4.2, §7.1). */
function sourceOf(envelope: CaptureEnvelope): { name: string; kind: "markdown" | "text" | "conversation"; origin: "mixed" | "unknown"; content: string } {
  const name = `Capture: ${envelope.title}`.slice(0, 200);
  if ((envelope.items?.length ?? 0) > 0) return { name, kind: "markdown", origin: "mixed", content: renderCapture(envelope).content };
  const content = (envelope.markdown ?? "").trim();
  return { name, kind: guessSourceKind("", content), origin: "unknown", content };
}

/**
 * The one entry point for every upload (#42 §6.1): the manual upload today, the network API in S3. It validates, dedupes by
 * content digest, and admits the capture, its receipt and its #9 turn in one atomic batch. It never writes accepted rows (K1).
 */
export class CaptureService {
  private readonly ws: string;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(
    private readonly db: SqlDatabase,
    private readonly repo: SqlGraphRepository,
    options: CaptureServiceOptions,
  ) {
    this.ws = options.workspaceId;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
  }

  private ts(): string {
    return this.now().toISOString();
  }

  private conversationFor(captureId: string) {
    return this.repo.conversationForThread(captureThreadId(captureId));
  }

  // ------------------------------------------------------------------ admission

  async admit(input: AdmitInput): Promise<AdmitResult> {
    await this.purgeExpired();
    const manual = input.grantKey === MANUAL_GRANT_KEY;
    const validated = await validateCapture(input.body, {
      ...(input.contentType ? { contentType: input.contentType } : {}),
      ...(manual || input.idempotencyKey ? { fillClientCaptureId: () => input.idempotencyKey ?? this.newId() } : {}),
      ...(input.allowSecretPaths ? { allowSecretPaths: input.allowSecretPaths } : {}),
    });
    const clientCaptureId = validated.submitted.clientCaptureId;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== clientCaptureId) {
      throw new CaptureError("The Idempotency-Key header and clientCaptureId disagree.", 422, "SCHEMA_INVALID", [{ path: "clientCaptureId", reason: "idempotency_key_mismatch" }]);
    }

    // Same grant + same key: a replay with the same body, a conflict with a different one. No new rows.
    const prior = await this.receiptByKey(input.grantKey, clientCaptureId);
    if (prior) return this.replayOf(prior, validated);

    await input.beforeWrite?.();
    const limit = input.writeLimit;
    if (limit) {
      // Another request may have stored this key before beforeWrite let us in: that is a free replay, not a new upload.
      const late = await this.receiptByKey(input.grantKey, clientCaptureId);
      if (late) return this.replayOf(late, validated);
      await limit.check();
    }
    const existing = await this.liveCaptureByDigest(validated.digest);
    if (existing) return this.addReceipt(existing.id, input.grantKey, validated, true, limit);

    try {
      return await this.admitNew(input.grantKey, validated, limit);
    } catch (err) {
      // A concurrent identical upload won the digest, or the same key was claimed: either way, read again and take the receipt path.
      const raced = await this.receiptByKey(input.grantKey, clientCaptureId);
      if (raced) return this.replayOf(raced, validated);
      const winner = await this.liveCaptureByDigest(validated.digest);
      if (winner) return this.addReceipt(winner.id, input.grantKey, validated, true, limit);
      await limit?.check(isNotNullConstraintError(err, "capture_receipts.received_at"));
      throw err;
    }
  }

  private receiptByKey(grantKey: string, clientCaptureId: string): Promise<ReceiptRow | null> {
    return this.db.first<ReceiptRow>(`SELECT * FROM capture_receipts WHERE workspace_id = ? AND grant_key = ? AND client_capture_id = ?`, [this.ws, grantKey, clientCaptureId]);
  }

  private liveCaptureByDigest(digest: string): Promise<CaptureRow | null> {
    return this.db.first<CaptureRow>(`SELECT * FROM captures WHERE workspace_id = ? AND dedupe_key = ?`, [this.ws, digest]);
  }

  private replayOf(prior: ReceiptRow, validated: ValidatedCapture): AdmitResult {
    if (prior.request_hash !== validated.requestHash) {
      throw new CaptureError("This clientCaptureId was already used for a different capture.", 409, "IDEMPOTENCY_KEY_REUSED");
    }
    return this.result(prior.id, prior.capture_id, false, true);
  }

  private result(receiptId: string, captureId: string, duplicate: boolean, replayed: boolean, needsProcessing = false): AdmitResult {
    return { receiptId, captureId, status: "received", inMap: false, duplicate, replayed, reviewUrl: `/?intent=capture&capture=${captureId}`, needsProcessing };
  }

  private receiptStmt(captureId: string, grantKey: string, validated: ValidatedCapture, receiptId: string, ts: string, limit?: WriteLimit): SqlStatement {
    const s = validated.submitted;
    // `received_at` is NOT NULL, so a limit that no longer holds fails the statement and rolls back its batch.
    const guard = limit?.condition();
    return {
      sql: `INSERT INTO capture_receipts (id, capture_id, workspace_id, grant_key, client_capture_id, request_hash, client, transfer, limitations, received_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${guard ? `CASE WHEN ${guard.sql} THEN ${SQL_NOW} ELSE NULL END` : "?"})`,
      params: [receiptId, captureId, this.ws, grantKey, s.clientCaptureId, validated.requestHash, JSON.stringify(s.client ?? {}), JSON.stringify(s.transfer ?? {}), JSON.stringify(s.limitations ?? []), ...(guard ? guard.params : [ts])],
    };
  }

  /** A second client (or a retry with a new key) sent content that is already a live capture: one more receipt, nothing else. */
  private async addReceipt(captureId: string, grantKey: string, validated: ValidatedCapture, duplicate: boolean, limit?: WriteLimit): Promise<AdmitResult> {
    const receiptId = this.newId();
    try {
      await this.db.batch([this.receiptStmt(captureId, grantKey, validated, receiptId, this.ts(), limit)]);
    } catch (err) {
      const raced = await this.receiptByKey(grantKey, validated.submitted.clientCaptureId);
      if (raced && (limit || isUniqueConstraintError(err))) return this.replayOf(raced, validated);
      await limit?.check(isNotNullConstraintError(err, "capture_receipts.received_at"));
      throw err;
    }
    return this.result(receiptId, captureId, duplicate, false);
  }

  private async admitNew(grantKey: string, validated: ValidatedCapture, limit?: WriteLimit): Promise<AdmitResult> {
    const captureId = this.newId();
    const receiptId = this.newId();
    const ts = this.ts();
    const source = sourceOf(validated.envelope);
    const purgeAfter = new Date(this.now().getTime() + CAPTURE_RETENTION_DAYS * 86_400_000).toISOString();
    const plan: AdmissionPlan = {
      clientTurnId: captureClientTurnId(captureId),
      requestHash: validated.digest,
      intent: "organize",
      mode: "structural",
      focus: {},
      includeDrafts: false,
      inputs: [{ type: "source", messageKind: "attachment", name: source.name, kind: source.kind, origin: source.origin, content: source.content }],
      capture: {
        captureId,
        statements: ({ turnId, sourceId }) => [
          {
            sql: `INSERT INTO captures (id, workspace_id, envelope_digest, dedupe_key, format, title, status, source_id, turn_id, item_count, byte_size, raw_envelope, notes, purge_after, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [captureId, this.ws, validated.digest, validated.digest, validated.format, validated.submitted.title.slice(0, 160), sourceId, turnId, validated.itemCount, validated.byteSize, JSON.stringify(validated.submitted), JSON.stringify(validated.notes), purgeAfter, ts, ts],
          },
          this.receiptStmt(captureId, grantKey, validated, receiptId, ts, limit),
        ],
      },
    };
    await this.conversationFor(captureId).admitTurn(plan);
    return this.result(receiptId, captureId, false, false, true);
  }

  // ------------------------------------------------------------------ processing (deterministic, no model: §6.3, §7.4)

  /**
   * Compiles the capture's items to a draft proposal through the #9 turn. Idempotent: a finished capture is returned as is,
   * a failed one is retried, a waiting one runs once. Never throws for a producer failure: it becomes the capture's `failed` state.
   */
  async process(captureId: string): Promise<CaptureView> {
    const row = await this.requireCapture(captureId);
    if (row.status === "discarded" || !row.raw_envelope || !row.turn_id) return this.view(row);
    const conv = this.conversationFor(captureId);
    const turn = await conv.getTurn(row.turn_id);
    if (turn.status !== "processing" && turn.status !== "failed") return this.view(row);

    const submitted = JSON.parse(row.raw_envelope) as CaptureEnvelope;
    const { envelope, notes } = normalizeEnvelope(submitted);
    const patcher = new CaptureStructuralPatcher(envelope, notes);
    const service = new TurnService(this.repo, { conversation: conv, structural: patcher });
    await this.db.batch([{ sql: `UPDATE captures SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'received'`, params: [this.ts(), captureId] }]);
    if (turn.status === "failed") await service.retry(turn.id, turn.attempt);
    else await service.run(turn);
    return this.get(captureId);
  }

  // ------------------------------------------------------------------ reads

  private async requireCapture(id: string): Promise<CaptureRow> {
    const row = await this.db.first<CaptureRow>(`SELECT * FROM captures WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new CaptureError("capture not found", 404, "NOT_FOUND");
    return row;
  }

  async get(id: string): Promise<CaptureView> {
    return this.view(await this.requireCapture(id));
  }

  /**
   * What an upload-only caller may read (§6.4): only a capture one of whose receipts this grant holds, only that grant's
   * receipts, and `inMap` is always false. Any other id is indistinguishable from a nonexistent one.
   */
  async statusForGrant(id: string, grantId: string): Promise<{ captureId: string; receipts: Array<{ id: string; receivedAt: string; clientCaptureId: string }>; status: CaptureStatus; statusDetail: string | null; inMap: false }> {
    const own = await this.db.all<ReceiptRow>(`SELECT * FROM capture_receipts WHERE workspace_id = ? AND capture_id = ? AND grant_key = ? ORDER BY received_at, id`, [this.ws, id, grantId]);
    if (own.length === 0) throw new CaptureError("capture not found", 404, "NOT_FOUND");
    const view = await this.get(id);
    return { captureId: id, receipts: own.map((r) => ({ id: r.id, receivedAt: r.received_at, clientCaptureId: r.client_capture_id })), status: view.status, statusDetail: view.statusDetail, inMap: false };
  }

  async list(limit = 20): Promise<CaptureView[]> {
    await this.purgeExpired();
    const rows = await this.db.all<CaptureRow>(`SELECT * FROM captures WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [this.ws, Math.min(Math.max(limit, 1), 100)]);
    return Promise.all(rows.map((r) => this.view(r)));
  }

  private async view(row: CaptureRow): Promise<CaptureView> {
    const receipts = await this.db.all<ReceiptRow & { connection_label: string | null }>(
      `SELECT r.*, c.label AS connection_label FROM capture_receipts r
         LEFT JOIN capture_connections c ON c.id = r.grant_key AND c.workspace_id = r.workspace_id
        WHERE r.capture_id = ? ORDER BY r.received_at, r.id`,
      [row.id],
    );
    let turn: ConversationTurn | null = null;
    if (row.turn_id) turn = await this.conversationFor(row.id).getTurn(row.turn_id).catch(() => null);
    const proposal = turn?.proposal ?? null;
    let status: CaptureStatus;
    let statusDetail: string | null = null;
    if (row.status === "discarded") status = "discarded";
    else if (!turn) status = row.status === "processing" ? "processing" : "received";
    else if (turn.status === "completed" && proposal && proposal.status !== "no_change") status = "ready";
    else if (turn.status === "completed" || turn.status === "no_change") {
      status = "no_change";
      statusDetail = "Nothing new to review: these claims are already in your map, or there were no new claims.";
    } else if (turn.status === "failed") {
      status = "failed";
      statusDetail = turn.error?.message ?? "This capture could not be turned into a draft.";
    } else if (turn.status === "cancelled") {
      status = "failed";
      statusDetail = "Processing was cancelled.";
    } else status = row.status === "processing" ? "processing" : "received";
    return {
      id: row.id,
      title: row.title,
      format: row.format,
      status,
      statusDetail,
      itemCount: row.item_count,
      byteSize: row.byte_size,
      createdAt: row.created_at,
      turnId: row.turn_id,
      proposal: proposal ? { id: proposal.id, status: proposal.status, reviewSeq: proposal.reviewSeq, stale: proposal.stale, opCounts: proposal.opCounts } : null,
      receipts: receipts.map((r) => ({
        id: r.id,
        grant: r.grant_key === MANUAL_GRANT_KEY ? "manual" : "agent",
        ...(r.connection_label !== null ? { connectionLabel: r.connection_label } : {}),
        client: parse(r.client, {}),
        transfer: parse(r.transfer, {}),
        limitations: parse(r.limitations, []),
        receivedAt: r.received_at,
      })),
      notes: parse<ValidationNote[]>(row.notes, []),
      inMap: false,
    };
  }

  // ------------------------------------------------------------------ discard and retention (§8.3)

  /**
   * Discards a capture that has no accepted operation: its draft goes through #6 (no commit), the raw envelope is deleted and its
   * content may be captured again. The stored source stays while anything references it (the discarded turn); that is stated to the user.
   */
  async discard(id: string): Promise<CaptureView> {
    const row = await this.requireCapture(id);
    if (row.status === "discarded") return this.view(row);
    const turn = row.turn_id ? await this.conversationFor(id).getTurn(row.turn_id).catch(() => null) : null;
    const proposal = turn?.proposal ?? null;
    if (proposal) {
      if (proposal.opCounts.accepted > 0 || proposal.status === "accepted") {
        throw new CaptureError("Part of this capture was already accepted into your map, so it cannot be discarded as a whole.", 409, "CAPTURE_PARTLY_ACCEPTED");
      }
      if (proposal.status === "open") await this.repo.discardProposal(proposal.id, { expectedReviewSeq: proposal.reviewSeq });
    }
    if (turn && turn.status === "processing") await this.conversationFor(id).cancelTurn(turn.id).catch(() => undefined);
    await this.db.batch([{ sql: `UPDATE captures SET status = 'discarded', dedupe_key = NULL, raw_envelope = NULL, purged_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`, params: [this.ts(), this.ts(), id, this.ws] }]);
    return this.get(id);
  }

  /** Lazy purge (bounded): raw envelopes past retention that never had an accepted operation; device requests older than a day. */
  async purgeExpired(): Promise<{ envelopes: number; deviceRequests: number }> {
    await purgeConnectData(this.db, this.now());
    const ts = this.ts();
    const due = await this.db.all<{ id: string; turn_id: string | null }>(
      `SELECT id, turn_id FROM captures WHERE workspace_id = ? AND raw_envelope IS NOT NULL AND purge_after IS NOT NULL AND purge_after < ? LIMIT 200`,
      [this.ws, ts],
    );
    let envelopes = 0;
    for (const c of due) {
      const turn = c.turn_id ? await this.conversationFor(c.id).getTurn(c.turn_id).catch(() => null) : null;
      if (turn?.proposal && (turn.proposal.opCounts.accepted > 0 || turn.proposal.status === "accepted")) {
        await this.db.batch([{ sql: `UPDATE captures SET purge_after = NULL WHERE id = ?`, params: [c.id] }]);
        continue;
      }
      await this.db.batch([{ sql: `UPDATE captures SET raw_envelope = NULL, dedupe_key = NULL, purged_at = ? WHERE id = ?`, params: [ts, c.id] }]);
      envelopes++;
    }
    const cutoff = new Date(this.now().getTime() - 24 * 3_600_000).toISOString();
    const stale = await this.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM capture_device_requests WHERE created_at < ?`, [cutoff]);
    if (stale && stale.n > 0) await this.db.batch([{ sql: `DELETE FROM capture_device_requests WHERE created_at < ?`, params: [cutoff] }]);
    return { envelopes, deviceRequests: stale?.n ?? 0 };
  }
}
