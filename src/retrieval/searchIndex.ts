import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "../storage/sql";
import { RetrievalError } from "./errors";
import { postingsOf, type PostingRow } from "./postings";
import { AnchorWindows, NodeStates, Round } from "./reader";
import { indexSourceLines } from "./sourceLines";
import { Session } from "./session";
import { TOKENIZER_VERSION, compareBytes } from "./tokenize";
import { DEFAULT_LIMITS, type Limits } from "./types";

/** Step budget (§5.5): at most 1,000 posting row operations and 50 nodes per fenced batch. */
export const STEP_ROW_OPS = 1_000;
export const STEP_NODES = 50;
/** 8 columns × 12 rows = 96 bound parameters, under D1's limit of 100. */
export const POSTING_INSERT_ROWS = Math.floor(100 / 8);
export const LEASE_MS = 30_000;

interface StateRow {
  workspace_id: string;
  status: "building" | "ready";
  indexed_through_seq: number | null;
  tokenizer_version: string | null;
  generation: number;
  build_target_seq: number | null;
  build_cursor: string | null;
  build_range_end: string | null;
  build_phase: "plan" | "clean" | "write" | null;
  build_cursor_part: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
}

export interface EnsureOptions {
  /** Fenced batches to run in this call (default 20). `Infinity` loops to completion. */
  maxSteps?: number;
  now?: () => Date;
  owner?: string;
  leaseMs?: number;
  limits?: Partial<Limits>;
  /** Test hook: runs after each step (e.g. to commit between steps or to simulate a crash by throwing). */
  afterStep?: (info: { step: number; phase: string }) => Promise<void> | void;
  /** Test hook: leave the lease held on exit (a crashed writer). */
  keepLease?: boolean;
}

export interface EnsureResult {
  status: "ready" | "building" | "uninitialized" | "busy" | "unsupported";
  steps: number;
  indexedThroughSeq: number | null;
}

const writerLimits = (extra?: Partial<Limits>): Limits => ({
  ...DEFAULT_LIMITS,
  maxRounds: 40,
  maxStatements: 4_000,
  maxRowsExamined: 2_000_000,
  maxSourceBytes: 64 * 1024 * 1024,
  deadlineMs: 120_000,
  roundStatements: 200,
  ...extra,
});

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

async function loadState(db: SqlDatabase, ws: string): Promise<StateRow | null> {
  return db.first<StateRow>(`SELECT * FROM graph_search_index_state WHERE workspace_id = ?`, [ws]);
}

async function headSeq(db: SqlDatabase, ws: string): Promise<number | null> {
  const row = await db.first<{ seq: number }>(`SELECT seq FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`, [ws]);
  return row ? row.seq : null;
}

/** Brings the search index to the head: catch-up, rebuild or continuing a build in progress (§5.5–5.6). Write paths only. */
export async function ensureRetrievalReady(db: SqlDatabase, workspaceId: string, opts: EnsureOptions = {}): Promise<EnsureResult> {
  const writer = new IndexWriter(db, workspaceId, opts);
  return writer.run();
}

class IndexWriter {
  private readonly now: () => Date;
  private readonly owner: string;
  private readonly leaseMs: number;
  private readonly limits: Limits;
  private steps = 0;

  constructor(
    private readonly db: SqlDatabase,
    private readonly ws: string,
    private readonly opts: EnsureOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.owner = opts.owner ?? crypto.randomUUID();
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
    this.limits = writerLimits(opts.limits);
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  async run(): Promise<EnsureResult> {
    const ws = this.ws;
    if ((await headSeq(this.db, ws)) === null) return { status: "uninitialized", steps: 0, indexedThroughSeq: null };
    const ts = this.iso();
    await this.db.batch([
      {
        sql: `INSERT OR IGNORE INTO graph_search_index_state (workspace_id, status, generation, updated_at) VALUES (?, 'building', 0, ?)`,
        params: [ws, ts],
      },
      {
        sql: `UPDATE graph_search_index_state SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
              WHERE workspace_id = ? AND (lease_owner IS NULL OR lease_expires_at < ?)`,
        params: [this.owner, this.iso(this.leaseMs), ts, ws, ts],
      },
    ]);
    const held = await loadState(this.db, ws);
    if (held?.lease_owner !== this.owner) return { status: "busy", steps: 0, indexedThroughSeq: held?.indexed_through_seq ?? null };
    const maxSteps = this.opts.maxSteps ?? 20;
    try {
      while (this.steps < maxSteps) {
        const outcome = await this.step();
        if (outcome === "done") break;
        this.steps++;
        await this.opts.afterStep?.({ step: this.steps, phase: outcome });
      }
    } finally {
      if (!this.opts.keepLease) {
        await this.db.batch([
          {
            sql: `UPDATE graph_search_index_state SET lease_owner = NULL, lease_expires_at = NULL WHERE workspace_id = ? AND lease_owner = ?`,
            params: [ws, this.owner],
          },
        ]);
      }
    }
    const state = await loadState(this.db, ws);
    return { status: state?.status === "ready" && state.build_phase === null ? "ready" : "building", steps: this.steps, indexedThroughSeq: state?.indexed_through_seq ?? null };
  }

  /** A batch that fails as a whole unless this writer still holds the lease, and renews it (§5.5). */
  private fenced(statements: SqlStatement[]): Promise<void> {
    const ws = this.ws;
    return this.db.batch([
      {
        sql: `INSERT INTO graph_search_index_fence (ok) SELECT CASE WHEN EXISTS (SELECT 1 FROM graph_search_index_state WHERE workspace_id = ? AND lease_owner = ? AND lease_expires_at > ?) THEN 1 ELSE 0 END`,
        params: [ws, this.owner, this.iso()],
      },
      ...statements,
      {
        sql: `UPDATE graph_search_index_state SET lease_expires_at = ?, updated_at = ? WHERE workspace_id = ? AND lease_owner = ?`,
        params: [this.iso(this.leaseMs), this.iso(), ws, this.owner],
      },
      { sql: `DELETE FROM graph_search_index_fence`, params: [] },
    ]);
  }

  private startRebuild(target: number, generation: number): Promise<void> {
    return this.fenced([
      {
        sql: `UPDATE graph_search_index_state SET status = 'building', generation = ?, tokenizer_version = ?, build_target_seq = ?, build_cursor = '',
                build_range_end = NULL, build_phase = 'plan', build_cursor_part = NULL WHERE workspace_id = ? AND lease_owner = ?`,
        params: [generation + 1, TOKENIZER_VERSION, target, this.ws, this.owner],
      },
    ]);
  }

  private startCatchUp(target: number): Promise<void> {
    return this.fenced([
      {
        sql: `UPDATE graph_search_index_state SET build_target_seq = ?, build_cursor = '', build_range_end = NULL, build_phase = 'plan', build_cursor_part = NULL
              WHERE workspace_id = ? AND lease_owner = ?`,
        params: [target, this.ws, this.owner],
      },
    ]);
  }

  /** One fenced batch, or "done" when the index is ready at head. */
  private async step(): Promise<string> {
    const state = (await loadState(this.db, this.ws))!;
    const head = await headSeq(this.db, this.ws);
    if (head === null) return "done";
    const idle = state.build_phase === null;

    if (state.status === "building" && state.build_target_seq === null) {
      await this.startRebuild(head, state.generation);
      return "start";
    }
    if (state.status === "ready" && idle) {
      if (state.tokenizer_version !== TOKENIZER_VERSION || state.indexed_through_seq === null) {
        await this.startRebuild(head, state.generation);
        return "start";
      }
      if (state.indexed_through_seq >= head) return "done";
      await this.startCatchUp(head);
      return "start";
    }
    if (state.status === "building" && state.tokenizer_version !== TOKENIZER_VERSION) {
      await this.startRebuild(head, state.generation);
      return "restart";
    }
    try {
      return await this.advance(state);
    } catch (err) {
      if (err instanceof RetrievalError && (err.code === "HISTORICAL_DELTA_TOO_LARGE" || err.code === "REVISION_NOT_FOUND")) {
        // state at the fixed target can no longer be read: the one allowed restart (new generation, new target).
        console.warn(JSON.stringify({ event: "search_index_restart", code: err.code, generation: state.generation }));
        await this.startRebuild(head, state.generation);
        return "restart";
      }
      throw err;
    }
  }

  private session(target: number): Session {
    return new Session(this.db, { workspaceId: this.ws, principal: { kind: "user", id: "index-writer" } }, this.limits, { seq: target, revisionId: null, fromCursor: false }, {
      useIndex: false,
      now: () => Date.now(),
      queryId: "index",
    });
  }

  /** Node IDs at the target in `(after, upTo]`, at most `n`, by overlaying change rows on live accepted nodes. */
  private async rebuildIds(target: number, after: string, upTo: string | null, n: number): Promise<string[]> {
    const cap = this.limits.maxRevisionDelta;
    for (let live = n + 1; ; live *= 4) {
      const upper = upTo === null ? "" : " AND id <= ?";
      const [changes, ids] = (await this.db.readBatch([
        {
          sql: `SELECT seq, ord, entity_id, before FROM graph_revision_changes WHERE workspace_id = ? AND entity_type = 'node' AND seq > ? ORDER BY seq LIMIT ?`,
          params: [this.ws, target, cap + 1],
        },
        {
          sql: `SELECT id FROM nodes WHERE workspace_id = ? AND proposal_id IS NULL AND id > ?${upper} ORDER BY id LIMIT ?`,
          params: upTo === null ? [this.ws, after, live] : [this.ws, after, upTo, live],
        },
      ])) as [ReadResult, ReadResult];
      if (changes.rows.length > cap) throw new RetrievalError("HISTORICAL_DELTA_TOO_LARGE", { cap });
      const first = new Map<string, boolean>(); // id -> existed at target
      for (const r of (changes.rows as Array<{ seq: number; ord: number; entity_id: string; before: string | null }>).sort((a, b) => a.seq - b.seq || a.ord - b.ord)) {
        if (!first.has(r.entity_id)) first.set(r.entity_id, r.before !== null);
      }
      const liveIds = (ids.rows as Array<{ id: string }>).map((r) => r.id).filter((id) => first.get(id) !== false);
      const deltaIds = [...first].filter(([id, existed]) => existed && compareBytes(id, after) > 0 && (upTo === null || compareBytes(id, upTo) <= 0)).map(([id]) => id);
      const full = ids.rows.length >= live;
      const lastLive = full ? (ids.rows[ids.rows.length - 1] as { id: string }).id : null;
      const merged = [...new Set([...liveIds, ...deltaIds])].sort(compareBytes).filter((id) => lastLive === null || compareBytes(id, lastLive) <= 0);
      if (merged.length >= n || !full) return merged.slice(0, n);
    }
  }

  /** Dirty nodes of a catch-up `(I, J]`: nodes with a change row, plus old and new owners of changed anchors (§5.4). */
  private async dirtyIds(from: number, to: number): Promise<string[]> {
    const cap = this.limits.maxRevisionDelta;
    const rows = await this.db.all<{ entity_type: string; entity_id: string; before: string | null; after: string | null }>(
      `SELECT entity_type, entity_id, before, after FROM graph_revision_changes WHERE workspace_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
      [this.ws, from, to, cap + 1],
    );
    if (rows.length > cap) throw new RetrievalError("HISTORICAL_DELTA_TOO_LARGE", { cap });
    const out = new Set<string>();
    for (const r of rows) {
      if (r.entity_type === "node") out.add(r.entity_id);
      else if (r.entity_type === "anchor") {
        for (const side of [r.before, r.after]) {
          const owner = side ? (JSON.parse(side) as { nodeId?: string }).nodeId : undefined;
          if (owner) out.add(owner);
        }
      }
    }
    return [...out].sort(compareBytes);
  }

  private isCatchUp(state: StateRow): boolean {
    return state.status === "ready";
  }

  private async rangeIds(state: StateRow, after: string, upTo: string | null, n: number): Promise<string[]> {
    if (this.isCatchUp(state)) {
      const dirty = await this.dirtyIds(state.indexed_through_seq!, state.build_target_seq!);
      return dirty.filter((id) => compareBytes(id, after) > 0 && (upTo === null || compareBytes(id, upTo) <= 0)).slice(0, n);
    }
    return this.rebuildIds(state.build_target_seq!, after, upTo, n);
  }

  private async advance(state: StateRow): Promise<string> {
    const ws = this.ws;
    const guard = [ws, this.owner, state.generation] as SqlValue[];
    const where = `WHERE workspace_id = ? AND lease_owner = ? AND generation = ?`;
    const cursor = state.build_cursor ?? "";
    const catchUp = this.isCatchUp(state);

    if (state.build_phase === "plan") {
      const ids = await this.rangeIds(state, cursor, null, STEP_NODES);
      if (ids.length === 0) {
        if (catchUp) {
          await this.fenced([
            {
              sql: `UPDATE graph_search_index_state SET indexed_through_seq = ?, build_target_seq = NULL, build_cursor = NULL, build_range_end = NULL, build_phase = NULL, build_cursor_part = NULL
                    ${where} AND indexed_through_seq = ?`,
              params: [state.build_target_seq, ...guard, state.indexed_through_seq],
            },
          ]);
          return "publish";
        }
        // tail range: postings of nodes that no longer exist at the target are deleted by `clean`.
        await this.fenced([
          { sql: `UPDATE graph_search_index_state SET build_range_end = NULL, build_phase = 'clean', build_cursor_part = NULL ${where}`, params: guard },
        ]);
        return "plan_tail";
      }
      await this.fenced([
        {
          sql: `UPDATE graph_search_index_state SET build_range_end = ?, build_phase = 'clean', build_cursor_part = NULL ${where}`,
          params: [ids[ids.length - 1]!, ...guard],
        },
      ]);
      return "plan";
    }

    const tail = state.build_range_end === null;

    if (state.build_phase === "clean") {
      if (tail && catchUp) throw new Error("catch-up has no tail range");
      let match: string;
      let params: SqlValue[];
      if (catchUp) {
        const ids = await this.rangeIds(state, cursor, state.build_range_end, STEP_NODES);
        match = `node_id IN (${marks(Math.max(ids.length, 1))})`;
        params = ids.length ? ids : [""];
      } else if (tail) {
        match = `node_id > ?`;
        params = [cursor];
      } else {
        match = `node_id > ? AND node_id <= ?`;
        params = [cursor, state.build_range_end!];
      }
      const probe = await this.db.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM graph_search_terms WHERE workspace_id = ? AND ${match} LIMIT ?)`,
        [ws, ...params, STEP_ROW_OPS + 1],
      );
      const found = probe?.n ?? 0;
      const clean = found <= STEP_ROW_OPS;
      const stmts: SqlStatement[] = [];
      if (found > 0) {
        stmts.push({
          sql: `DELETE FROM graph_search_terms WHERE rowid IN (SELECT rowid FROM graph_search_terms WHERE workspace_id = ? AND ${match} LIMIT ?)`,
          params: [ws, ...params, STEP_ROW_OPS],
        });
      }
      if (clean && tail) {
        stmts.push({
          sql: `UPDATE graph_search_index_state SET status = 'ready', indexed_through_seq = ?, tokenizer_version = ?, build_target_seq = NULL, build_cursor = NULL,
                  build_range_end = NULL, build_phase = NULL, build_cursor_part = NULL ${where}`,
          params: [state.build_target_seq, TOKENIZER_VERSION, ...guard],
        });
      } else if (clean) {
        stmts.push({ sql: `UPDATE graph_search_index_state SET build_phase = 'write', build_cursor_part = NULL ${where}`, params: guard });
      }
      await this.fenced(stmts);
      return tail && clean ? "publish" : "clean";
    }

    // write
    const ids = await this.rangeIds(state, cursor, state.build_range_end, STEP_NODES);
    const part = state.build_cursor_part ? (JSON.parse(state.build_cursor_part) as [string, number]) : null;
    const target = state.build_target_seq!;
    const session = this.session(target);
    const states = new NodeStates(session);
    const anchors = new AnchorWindows(session);
    const startIdx = part ? Math.max(0, ids.indexOf(part[0])) : 0;
    const wanted = ids.slice(startIdx);
    const round = new Round();
    states.want(round, wanted);
    await round.run(session);
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = new Round();
      const bad = new Map(anchors.inexact().map((x) => [x.nodeId, x.window]));
      for (const id of wanted) {
        if (!states.get(id)) continue;
        if (!anchors.result.has(id)) anchors.want(r, id, 32);
        else if (bad.has(id)) anchors.want(r, id, 32, bad.get(id));
      }
      if (!r.size) break;
      await r.run(session);
    }

    let budget = STEP_ROW_OPS;
    const rows: Array<PostingRow & { nodeId: string }> = [];
    const written: string[] = [];
    let finished = true;
    let nextPart: [string, number] | null = null;
    for (let i = 0; i < wanted.length; i++) {
      const id = wanted[i]!;
      const node = states.get(id);
      const all = node
        ? postingsOf(
            { id, title: node.title, domain: node.domain, stopNote: node.stopNote, body: node.body, provenanceQuote: node.provenance.anchor?.quote ?? null },
            (anchors.result.get(id)?.items ?? []).slice(0, 32).map((a) => ({ id: a.id, quote: a.anchor?.quote ?? null })),
          )
        : [];
      const skip = i === 0 && part ? part[1] : 0;
      const take = all.slice(skip, skip + budget);
      budget -= take.length;
      rows.push(...take.map((r) => ({ ...r, nodeId: id })));
      written.push(id);
      if (skip + take.length < all.length) {
        finished = false;
        nextPart = [id, skip + take.length];
        break;
      }
      if (budget <= 0 && i < wanted.length - 1) {
        finished = false;
        nextPart = [wanted[i + 1]!, 0];
        break;
      }
    }

    const stmts: SqlStatement[] = [];
    for (let i = 0; i < rows.length; i += POSTING_INSERT_ROWS) {
      const chunk = rows.slice(i, i + POSTING_INSERT_ROWS);
      stmts.push({
        sql: `INSERT OR REPLACE INTO graph_search_terms (workspace_id, term, node_id, entity_type, entity_id, field, tfw, w) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
        params: chunk.flatMap((r) => [ws, r.term, r.nodeId, r.entityType, r.entityId, r.field, r.tfw, r.w]),
      });
    }
    stmts.push(...(await this.sourceLineBackfill(states, anchors, written)));
    if (finished) {
      stmts.push({
        sql: `UPDATE graph_search_index_state SET build_cursor = ?, build_range_end = NULL, build_phase = 'plan', build_cursor_part = NULL ${where}`,
        params: [state.build_range_end ?? cursor, ...guard],
      });
    } else {
      stmts.push({
        sql: `UPDATE graph_search_index_state SET build_cursor_part = ? ${where}`,
        params: [JSON.stringify(nextPart), ...guard],
      });
    }
    await this.fenced(stmts);
    return "write";
  }

  /** Sources of the nodes written in this step that have no line-offset rows yet (legacy data, §7.1). */
  private async sourceLineBackfill(states: NodeStates, anchors: AnchorWindows, nodeIds: string[]): Promise<SqlStatement[]> {
    const sources = new Set<string>();
    for (const id of nodeIds) {
      const sid = states.get(id)?.provenance.sourceId;
      if (sid) sources.add(sid);
      for (const a of anchors.result.get(id)?.items ?? []) sources.add(a.sourceId);
    }
    const stmts: SqlStatement[] = [];
    for (const sid of sources) {
      const has = await this.db.first(`SELECT 1 AS x FROM graph_source_lines WHERE workspace_id = ? AND source_id = ? LIMIT 1`, [this.ws, sid]);
      if (has) continue;
      const src = await this.db.first<{ content: string }>(`SELECT content FROM sources WHERE id = ? AND workspace_id = ?`, [sid, this.ws]);
      if (src) stmts.push(...indexSourceLines(this.ws, sid, src.content));
    }
    return stmts;
  }
}
