import type { SqlDatabase, SqlStatement, SqlValue } from "../storage/sql";
import { RetrievalError } from "./errors";
import type { Limits, PartialReason, QueryContext, QueryResult, RevisionRef, RoundHook, Trace, Truncation, EntityRef } from "./types";

/** A statement together with its declared upper bound of rows examined (§6.5). */
export interface Planned extends SqlStatement {
  params: SqlValue[];
  reserve: number;
  /** Exact UTF-8 bytes this statement will read from sources, reserved before it is issued. */
  bytes?: number;
  label: string;
  /** Required work (seed evidence): may use the allowance that optional work leaves reserved for it. */
  essential?: boolean;
}

export interface ChangeRow {
  seq: number;
  ord: number;
  entityType: "node" | "edge" | "frontier" | "anchor";
  entityId: string;
  kind: string;
  before: unknown;
  after: unknown;
}

export interface IndexState {
  status: string;
  indexed_through_seq: number | null;
  tokenizer_version: string | null;
  generation: number;
}

export interface Pin {
  /** Explicit seq from a cursor, a grant or the request; null = resolve head in round 1. */
  seq: number | null;
  revisionId: string | null;
  fromCursor: boolean;
}

interface HeadRow {
  seq: number;
  id: string;
  history_complete: number;
  created_at: string;
}

const key = (type: string, id: string) => `${type}\u0000${id}`;

/**
 * One revision-pinned read (§4). Every round is one `readBatch` (one SQL snapshot) that always contains the head,
 * the pinned revision, the index state and the new change rows, next to the caller's own statements. The change rows
 * form the delta that turns live accepted rows into `state_r`.
 */
export class Session {
  r: number | null;
  revisionId: string | null;
  createdAt = "";
  historyComplete = true;
  head = -1;
  index: IndexState | null = null;
  readonly changes: ChangeRow[] = [];
  readonly delta = new Map<string, ChangeRow>();
  readonly partial = new Set<PartialReason>();
  readonly truncation: Truncation[] = [];
  readonly missing: EntityRef[] = [];
  rounds = 0;
  statements = 0;
  private readonly byLabel: Record<string, number> = {};
  rowsReserved = 0;
  rowsScanned = 0;
  rowsReturned = 0;
  sourceBytes = 0;
  private readonly started: number;
  private resolved = false;
  private readonly resolvedFrom: "head" | "explicit";

  constructor(
    readonly db: SqlDatabase,
    readonly ctx: QueryContext,
    readonly limits: Limits,
    pin: Pin,
    private readonly opts: { useIndex: boolean; now: () => number; hook?: RoundHook; queryId: string },
  ) {
    this.r = pin.seq;
    this.revisionId = pin.revisionId;
    this.resolvedFrom = pin.seq === null ? "head" : "explicit";
    this.started = opts.now();
  }

  private sourceHistory: boolean | null = null;

  /** Whether the #24 source-metadata history table exists (a schema property, probed once per query). */
  async hasSourceHistory(): Promise<boolean> {
    if (this.sourceHistory === null) {
      this.sourceHistory = (await this.db.first(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'source_metadata_changes'`)) !== null;
    }
    return this.sourceHistory;
  }

  get ws(): string {
    return this.ctx.workspaceId;
  }

  elapsed(): number {
    return this.opts.now() - this.started;
  }

  private held = { rounds: 0, statements: 0, rows: 0 };

  /** Holds back allowance for essential work that is still to come; optional work then sees a smaller budget. */
  reserve(h: { rounds: number; statements: number; rows: number }): void {
    this.held = { ...h };
  }

  release(): void {
    this.held = { rounds: 0, statements: 0, rows: 0 };
  }

  /** True when no further round may be issued. `optional` work also respects the allowance held for essential work. */
  exhausted(optional = false): boolean {
    if (this.rounds === 0) return false;
    const h = optional ? this.held : { rounds: 0, statements: 0, rows: 0 };
    return (
      this.rounds + h.rounds >= this.limits.maxRounds ||
      this.elapsed() >= this.limits.deadlineMs ||
      this.statements + h.statements >= this.limits.maxStatements ||
      this.rowsReserved + h.rows >= this.limits.maxRowsExamined
    );
  }

  markPartial(reason: PartialReason): void {
    this.partial.add(reason);
  }

  /** Remaining allowance for change rows (cap + 1 is read to detect overflow). */
  private deltaAllowance(): number {
    return this.limits.maxRevisionDelta - this.changes.length;
  }

  private changeStatement(): Planned {
    const allowance = this.deltaAllowance();
    const limit = allowance + 1;
    const ws = this.ws;
    let lo: string;
    let loParams: SqlValue[];
    if (this.rounds > 0) {
      lo = "?";
      loParams = [this.head];
    } else {
      const R = this.r === null ? `(SELECT MAX(seq) FROM graph_revisions WHERE workspace_id = ?)` : "?";
      const Rp: SqlValue[] = this.r === null ? [ws] : [this.r];
      if (this.opts.useIndex) {
        lo = `MIN(${R}, COALESCE((SELECT indexed_through_seq FROM graph_search_index_state WHERE workspace_id = ? AND status = 'ready'), ${R}))`;
        loParams = [...Rp, ws, ...Rp];
      } else {
        lo = R;
        loParams = Rp;
      }
    }
    return {
      label: "changes",
      sql: `SELECT seq, ord, entity_type, entity_id, change_kind, before, after FROM graph_revision_changes
            WHERE workspace_id = ? AND seq > ${lo} ORDER BY seq LIMIT ?`,
      params: [ws, ...loParams, limit],
      reserve: limit,
    };
  }

  /**
   * Issues one round. `extra` is in priority order; statements that do not fit the work caps are not issued
   * (their slot is `null`) and the result becomes partial `work_cap`. Never called with `rounds >= maxRounds`
   * except through `exhausted()` checks by the caller; if it is, everything is skipped.
   */
  async round(extra: Planned[]): Promise<Array<{ rows: unknown[] } | null>> {
    if (this.rounds > 0 && this.exhausted()) {
      if (extra.length) this.markPartial(this.elapsed() >= this.limits.deadlineMs ? "deadline" : "work_cap");
      return extra.map(() => null);
    }
    await this.opts.hook?.({ round: this.rounds + 1 });
    const ws = this.ws;
    const std: Planned[] = [];
    std.push({
      label: "head",
      sql: `SELECT seq, id, history_complete, created_at FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`,
      params: [ws],
      reserve: 1,
    });
    const hasPinRow = this.r !== null;
    if (hasPinRow) {
      std.push({
        label: "revision",
        sql: `SELECT seq, id, history_complete, created_at FROM graph_revisions WHERE workspace_id = ? AND seq = ?`,
        params: [ws, this.r!],
        reserve: 1,
      });
    }
    if (this.opts.useIndex) {
      std.push({
        label: "index_state",
        sql: `SELECT status, indexed_through_seq, tokenizer_version, generation FROM graph_search_index_state WHERE workspace_id = ?`,
        params: [ws],
        reserve: 1,
      });
    }
    const changes = this.changeStatement();
    std.push(changes);

    let rows = std.reduce((n, s) => n + s.reserve, 0);
    let bytes = 0;
    const issued: Array<{ planned: Planned; slot: number }> = [];
    const room = Math.max(0, this.limits.roundStatements - std.length);
    extra.forEach((p, slot) => {
      const h = p.essential || this.rounds === 0 ? { statements: 0, rows: 0 } : this.held;
      const fits =
        issued.length < room &&
        this.statements + h.statements + std.length + issued.length + 1 <= this.limits.maxStatements &&
        this.rowsReserved + h.rows + rows + p.reserve <= this.limits.maxRowsExamined &&
        this.sourceBytes + bytes + (p.bytes ?? 0) <= this.limits.maxSourceBytes;
      if (!fits) return;
      issued.push({ planned: p, slot });
      rows += p.reserve;
      bytes += p.bytes ?? 0;
    });
    if (issued.length < extra.length) this.markPartial("work_cap");

    const all = [...std, ...issued.map((i) => i.planned)];
    const results = await this.db.readBatch(all.map((s) => ({ sql: s.sql, params: s.params })));
    this.rounds += 1;
    this.statements += all.length;
    for (const s of all) this.byLabel[s.label] = (this.byLabel[s.label] ?? 0) + 1;
    this.rowsReserved += rows;
    this.sourceBytes += bytes;
    results.forEach((res, i) => {
      this.rowsScanned += res.rowsRead ?? res.rows.length;
      if (i >= std.length) this.rowsReturned += res.rows.length;
    });

    let at = 0;
    const headRow = (results[at++]!.rows as HeadRow[])[0];
    const pinRow = hasPinRow ? (results[at++]!.rows as HeadRow[])[0] : undefined;
    if (this.opts.useIndex) this.index = ((results[at++]!.rows as IndexState[])[0] ?? null) as IndexState | null;
    const changeRows = results[at++]!.rows as Array<{ seq: number; ord: number; entity_type: string; entity_id: string; change_kind: string; before: string | null; after: string | null }>;

    if (!headRow) throw new RetrievalError("REVISION_HISTORY_UNINITIALIZED");
    this.head = headRow.seq;
    if (this.r === null) {
      this.r = headRow.seq;
      this.revisionId = headRow.id;
      this.createdAt = headRow.created_at;
      this.historyComplete = headRow.history_complete === 1;
    } else {
      if (!pinRow) throw new RetrievalError("REVISION_NOT_FOUND", { seq: this.r });
      if (this.revisionId !== null && pinRow.id !== this.revisionId) throw new RetrievalError("REVISION_MISMATCH", { seq: this.r });
      this.revisionId = pinRow.id;
      this.createdAt = pinRow.created_at;
      this.historyComplete = pinRow.history_complete === 1;
    }
    if (!this.resolved) {
      this.resolved = true;
      const granted = this.ctx.pinnedRevision;
      if (granted && (granted.seq !== this.r || granted.revisionId !== this.revisionId)) throw new RetrievalError("REVISION_NOT_GRANTED");
    }

    if (changeRows.length > changes.reserve - 1) throw new RetrievalError("HISTORICAL_DELTA_TOO_LARGE", { cap: this.limits.maxRevisionDelta });
    changeRows.sort((a, b) => a.seq - b.seq || a.ord - b.ord);
    for (const row of changeRows) {
      const change: ChangeRow = {
        seq: row.seq,
        ord: row.ord,
        entityType: row.entity_type as ChangeRow["entityType"],
        entityId: row.entity_id,
        kind: row.change_kind,
        before: row.before == null ? null : JSON.parse(row.before),
        after: row.after == null ? null : JSON.parse(row.after),
      };
      this.changes.push(change);
      if (change.seq > this.r) {
        const k = key(change.entityType, change.entityId);
        if (!this.delta.has(k)) this.delta.set(k, change);
      }
    }

    const out: Array<{ rows: unknown[] } | null> = extra.map(() => null);
    issued.forEach((i, n) => {
      out[i.slot] = { rows: results[std.length + n]!.rows };
    });
    return out;
  }

  /** The state of an entity at r given its live accepted row from the same round (§4.1). */
  stateOf<T>(entityType: ChangeRow["entityType"], id: string, live: T | null | undefined): T | null {
    const d = this.delta.get(key(entityType, id));
    if (d) return (d.before ?? null) as T | null;
    return live ?? null;
  }

  deltaFor(entityType: ChangeRow["entityType"], id: string): ChangeRow | undefined {
    return this.delta.get(key(entityType, id));
  }

  /** Delta rows of one entity type, in (seq, ord) order. */
  deltaOf(entityType: ChangeRow["entityType"]): ChangeRow[] {
    return [...this.delta.values()].filter((c) => c.entityType === entityType);
  }

  /** Nodes whose postings may differ from their text at r (§5.4 step 1), from the change rows read so far. */
  dirtyNodeIds(): Set<string> {
    const lo = Math.min(this.r!, this.index?.indexed_through_seq ?? this.r!);
    const out = new Set<string>();
    for (const c of this.changes) {
      if (c.seq <= lo) continue;
      if (c.entityType === "node") out.add(c.entityId);
      else if (c.entityType === "anchor") {
        for (const side of [c.before, c.after]) {
          const owner = (side as { nodeId?: string } | null)?.nodeId;
          if (owner) out.add(owner);
        }
      }
    }
    return out;
  }

  revision(): QueryResult<never>["revision"] {
    return { seq: this.r!, revisionId: this.revisionId!, createdAt: this.createdAt, historyComplete: this.historyComplete, resolvedFrom: this.resolvedFrom };
  }

  ref(): RevisionRef {
    return { seq: this.r!, revisionId: this.revisionId! };
  }

  trace(): Trace {
    const idx = this.index?.indexed_through_seq;
    return {
      queryId: this.opts.queryId,
      rounds: this.rounds,
      statements: this.statements,
      statementsByLabel: { ...this.byLabel },
      rowsScanned: this.rowsScanned,
      rowsReturned: this.rowsReturned,
      sourceBytesRead: this.sourceBytes,
      elapsedMs: this.elapsed(),
      indexLagSeqs: idx == null ? 0 : Math.max(0, this.head - idx),
      deltaRows: this.changes.length,
    };
  }

  result<T>(data: T, extra: Partial<Pick<QueryResult<T>, "coverage" | "page">> = {}): QueryResult<T> {
    const partialReasons = [...this.partial].sort();
    return {
      revision: this.revision(),
      data,
      completeness: partialReasons.length ? "partial" : "complete",
      partialReasons,
      truncation: this.truncation,
      missing: this.missing,
      ...extra,
      trace: this.trace(),
    };
  }
}
