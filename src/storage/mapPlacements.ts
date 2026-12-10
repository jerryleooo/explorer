import { HYBRID_MAP, normalizeSpatial, type LayoutEnvelope, type LayoutMode, type LayoutTarget, type SpatialState } from "../domain/spatial";
import type { SqlStatement, SqlValue } from "./sql";
import { chunkArray } from "./sqlHelpers";

/**
 * SQL for the map presentation store (spec §8.1, §13.2). Every function returns statements for the caller to place in
 * the one `db.batch()` that performs the write, so the placement row, `nodes` mirror (invariant M1) and layout version
 * always commit together.
 */

const VIEW = HYBRID_MAP;
/** D1 allows 100 bound parameters per statement; every chunk below stays under it. */
const TARGET_GUARD_CHUNK = 20;
const TARGET_UPDATE_CHUNK = 12;
const ENVELOPE_CHUNK = 30;
const ID_CHUNK = 40;

const GUARD_FAILED_RE = /CHECK constraint failed: ok = 1/i;

/** True for the dedicated guard failure of an atomic layout batch, and nothing else. */
export function isLayoutGuardError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : null;
    if (message && GUARD_FAILED_RE.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

/** What a snapshot token is bound to: the layout version, accepted head and the authorized pending preview. */
export interface LayoutStamp {
  version: number;
  headSeq: number;
  proposalId: string | null;
  /** Review-log position of the previewed proposal, 0 without one. */
  reviewSeq: number;
}

interface TokenBody {
  w: string;
  v: string;
  ver: number;
  h: number;
  p: string | null;
  r: number;
}

export function encodeToken(workspaceId: string, viewId: string, stamp: LayoutStamp): string {
  const body: TokenBody = { w: workspaceId, v: viewId, ver: stamp.version, h: stamp.headSeq, p: stamp.proposalId, r: stamp.reviewSeq };
  return btoa(JSON.stringify(body)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeToken(token: string): { workspaceId: string; viewId: string; stamp: LayoutStamp } | null {
  try {
    const padded = token.replace(/-/g, "+").replace(/_/g, "/");
    const body = JSON.parse(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))) as Partial<TokenBody>;
    if (
      typeof body.w !== "string" ||
      typeof body.v !== "string" ||
      !Number.isSafeInteger(body.ver) ||
      !Number.isSafeInteger(body.h) ||
      !Number.isSafeInteger(body.r) ||
      (body.p !== null && typeof body.p !== "string")
    ) {
      return null;
    }
    return { workspaceId: body.w, viewId: body.v, stamp: { version: body.ver!, headSeq: body.h!, proposalId: body.p, reviewSeq: body.r! } };
  } catch {
    return null;
  }
}

export function stampMatches(a: LayoutStamp, b: LayoutStamp): boolean {
  return a.version === b.version && a.headSeq === b.headSeq && a.proposalId === b.proposalId && a.reviewSeq === b.reviewSeq;
}

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

/** Initializes missing Hybrid Map rows from the node rows (insert-if-absent, so a newer placement is never overwritten). */
export function ensurePlacementRows(ws: string, ids: readonly string[], ts: string): SqlStatement[] {
  return chunkArray([...ids], ID_CHUNK).map((chunk) => ({
    sql: `INSERT OR IGNORE INTO map_placements (workspace_id, view_id, node_id, x, y, width, height, pinned, updated_at)
          SELECT workspace_id, ?, id,
                 CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN x END,
                 CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN y END,
                 NULL, NULL,
                 CASE WHEN x IS NOT NULL AND y IS NOT NULL AND pinned = 1 THEN 1 ELSE 0 END, ?
          FROM nodes WHERE workspace_id = ? AND id IN (${marks(chunk.length)})`,
    params: [VIEW, ts, ws, ...chunk],
  }));
}

export function bumpVersion(ws: string): SqlStatement {
  return {
    sql: `INSERT INTO map_layout_versions (workspace_id, view_id, version) VALUES (?, ?, 1)
          ON CONFLICT (workspace_id, view_id) DO UPDATE SET version = version + 1`,
    params: [ws, VIEW],
  };
}

/**
 * A new node row owns its placement: the row is written (or replaced, when a removed node's ID comes back) with the
 * node's normalized values and no envelope, so M1 holds from the first commit.
 */
export function insertPlacement(ws: string, nodeId: string, state: SpatialState, ts: string): SqlStatement[] {
  return [
    {
      sql: `INSERT INTO map_placements (workspace_id, view_id, node_id, x, y, width, height, pinned, updated_at)
            VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
            ON CONFLICT (workspace_id, view_id, node_id) DO UPDATE SET
              x = excluded.x, y = excluded.y, width = NULL, height = NULL, pinned = excluded.pinned, updated_at = excluded.updated_at`,
      params: [ws, VIEW, nodeId, state.x, state.y, state.pinned ? 1 : 0, ts],
    },
    bumpVersion(ws),
  ];
}

export function releaseGuard(batchId: string): SqlStatement {
  return { sql: `DELETE FROM map_layout_guards WHERE batch_id = ?`, params: [batchId] };
}

/**
 * Batch-level head CAS: the accepted head is still `seq` when the batch runs. A failure is the dedicated guard error
 * (`isLayoutGuardError`) and rolls the whole batch back. Pair with `releaseGuard(batchId)` as the batch's last statement.
 */
export function headGuard(ws: string, batchId: string, seq: number): SqlStatement {
  return {
    sql: `INSERT INTO map_layout_guards (batch_id, seq, ok)
          SELECT ?, 0, CASE WHEN COALESCE((SELECT MAX(seq) FROM graph_revisions WHERE workspace_id = ?), 0) = ? THEN 1 ELSE 0 END`,
    params: [batchId, ws, seq],
  };
}

/** Single-node CAS: the node exists and its placement still equals `expect`. */
export function nodeGuard(ws: string, batchId: string, nodeId: string, expect: SpatialState): SqlStatement {
  return {
    sql: `INSERT INTO map_layout_guards (batch_id, seq, ok)
          SELECT ?, 0, CASE WHEN EXISTS (
            SELECT 1 FROM map_placements p JOIN nodes n ON n.workspace_id = p.workspace_id AND n.id = p.node_id
            WHERE p.workspace_id = ? AND p.view_id = ? AND p.node_id = ? AND p.x IS ? AND p.y IS ? AND p.pinned = ?
          ) THEN 1 ELSE 0 END`,
    params: [batchId, ws, VIEW, nodeId, expect.x, expect.y, expect.pinned ? 1 : 0],
  };
}

/** Writes one node's spatial state to both tables and bumps the layout version. The envelope is kept. */
export function writeNodeSpatial(ws: string, nodeId: string, next: SpatialState, ts: string): SqlStatement[] {
  const pinned = next.pinned ? 1 : 0;
  return [
    { sql: `UPDATE nodes SET x = ?, y = ?, pinned = ? WHERE workspace_id = ? AND id = ?`, params: [next.x, next.y, pinned, ws, nodeId] },
    {
      sql: `UPDATE map_placements SET x = ?, y = ?, pinned = ?, updated_at = ? WHERE workspace_id = ? AND view_id = ? AND node_id = ?`,
      params: [next.x, next.y, pinned, ts, ws, VIEW, nodeId],
    },
    bumpVersion(ws),
  ];
}

/** Statements of the snapshot-level guard: layout version, accepted head and the previewed proposal. */
export function stampGuard(ws: string, batchId: string, stamp: LayoutStamp): SqlStatement {
  const params: SqlValue[] = [batchId, ws, VIEW, stamp.version, ws, stamp.headSeq];
  let proposal = "";
  if (stamp.proposalId !== null) {
    proposal = `AND EXISTS (SELECT 1 FROM proposals WHERE id = ? AND workspace_id = ? AND status = 'open')
                AND COALESCE((SELECT MAX(seq) FROM proposal_review_log WHERE proposal_id = ?), 0) = ?`;
    params.push(stamp.proposalId, ws, stamp.proposalId, stamp.reviewSeq);
  }
  return {
    sql: `INSERT INTO map_layout_guards (batch_id, seq, ok)
          SELECT ?, 0, CASE WHEN COALESCE((SELECT version FROM map_layout_versions WHERE workspace_id = ? AND view_id = ?), 0) = ?
            AND COALESCE((SELECT MAX(seq) FROM graph_revisions WHERE workspace_id = ?), 0) = ? ${proposal}
          THEN 1 ELSE 0 END`,
    params,
  };
}

/**
 * One guard row per target: exactly one eligible placement with the expected nullable coordinates, unpinned, whose
 * node is accepted or belongs to the previewed proposal. Incremental batches also require it to be unplaced.
 */
export function targetGuards(ws: string, batchId: string, targets: readonly LayoutTarget[], mode: LayoutMode, proposalId: string | null): SqlStatement[] {
  return chunkArray(targets.map((t, i) => ({ t, seq: i + 1 })), TARGET_GUARD_CHUNK).map((chunk) => ({
    sql: `INSERT INTO map_layout_guards (batch_id, seq, ok)
          WITH t(seq, id, ex, ey) AS (VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")})
          SELECT ?, t.seq, CASE WHEN (
            SELECT COUNT(*) FROM map_placements p JOIN nodes n ON n.workspace_id = p.workspace_id AND n.id = p.node_id
            WHERE p.workspace_id = ? AND p.view_id = ? AND p.node_id = t.id AND p.x IS t.ex AND p.y IS t.ey
              AND p.pinned = 0 AND n.pinned = 0 AND (n.proposal_id IS NULL OR n.proposal_id = ?)
              ${mode === "incremental" ? "AND p.x IS NULL" : ""}
          ) = 1 THEN 1 ELSE 0 END FROM t`,
    params: [...chunk.flatMap(({ t, seq }) => [seq, t.id, t.expectX, t.expectY]), batchId, ws, VIEW, proposalId],
  }));
}

/**
 * One guard row per envelope fill: the node is part of this snapshot (accepted, or a draft of the previewed proposal),
 * is placed and still has no envelope. A pinned legacy obstacle qualifies; a draft of another proposal does not.
 */
export function envelopeGuards(ws: string, batchId: string, envelopes: readonly LayoutEnvelope[], firstSeq: number, proposalId: string | null): SqlStatement[] {
  return chunkArray(envelopes.map((e, i) => ({ e, seq: firstSeq + i })), ENVELOPE_CHUNK).map((chunk) => ({
    sql: `INSERT INTO map_layout_guards (batch_id, seq, ok)
          WITH t(seq, id) AS (VALUES ${chunk.map(() => "(?, ?)").join(", ")})
          SELECT ?, t.seq, CASE WHEN (
            SELECT COUNT(*) FROM map_placements p JOIN nodes n ON n.workspace_id = p.workspace_id AND n.id = p.node_id
            WHERE p.workspace_id = ? AND p.view_id = ? AND p.node_id = t.id AND p.x IS NOT NULL AND p.width IS NULL
              AND (n.proposal_id IS NULL OR n.proposal_id = ?)
          ) = 1 THEN 1 ELSE 0 END FROM t`,
    params: [...chunk.flatMap(({ e, seq }) => [seq, e.id]), batchId, ws, VIEW, proposalId],
  }));
}

/** Coordinate and envelope writes with the guard's predicates repeated, mirrored into `nodes`. */
export function writeTargets(ws: string, targets: readonly LayoutTarget[], ts: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  for (const chunk of chunkArray([...targets], TARGET_UPDATE_CHUNK)) {
    const values = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
    statements.push({
      sql: `WITH t(id, x, y, w, h, ex, ey) AS (VALUES ${values})
            UPDATE map_placements SET x = t.x, y = t.y, width = t.w, height = t.h, updated_at = ?
            FROM t WHERE map_placements.workspace_id = ? AND map_placements.view_id = ? AND map_placements.node_id = t.id
              AND map_placements.pinned = 0 AND map_placements.x IS t.ex AND map_placements.y IS t.ey`,
      params: [...chunk.flatMap((t) => [t.id, t.x, t.y, t.width, t.height, t.expectX, t.expectY]), ts, ws, VIEW],
    });
    statements.push({
      sql: `WITH t(id, x, y) AS (VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")})
            UPDATE nodes SET x = t.x, y = t.y FROM t WHERE nodes.workspace_id = ? AND nodes.id = t.id AND nodes.pinned = 0`,
      params: [...chunk.flatMap((t) => [t.id, t.x, t.y]), ws],
    });
  }
  return statements;
}

/** Fills a missing envelope on a settled obstacle without moving or unpinning it. */
export function writeEnvelopes(ws: string, envelopes: readonly LayoutEnvelope[], ts: string, proposalId: string | null): SqlStatement[] {
  return chunkArray([...envelopes], ENVELOPE_CHUNK).map((chunk) => ({
    sql: `WITH t(id, w, h) AS (VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")})
          UPDATE map_placements SET width = t.w, height = t.h, updated_at = ?
          FROM t WHERE map_placements.workspace_id = ? AND map_placements.view_id = ? AND map_placements.node_id = t.id
            AND map_placements.width IS NULL AND map_placements.x IS NOT NULL
            AND EXISTS (SELECT 1 FROM nodes n WHERE n.workspace_id = map_placements.workspace_id AND n.id = t.id
                        AND (n.proposal_id IS NULL OR n.proposal_id = ?))`,
    params: [...chunk.flatMap((e) => [e.id, e.width, e.height]), ts, ws, VIEW, proposalId],
  }));
}

export function normalizedFromRow(row: { x: number | null; y: number | null; pinned: number | boolean }): SpatialState {
  return normalizeSpatial({ x: row.x, y: row.y, pinned: Boolean(row.pinned) });
}
