import type {
  ClaimAttribution,
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  FrontierState,
  NodeSourceAnchor,
  SourceKind,
  SourceOrigin,
} from "../domain/types";
import { normalizeSourceOrigin } from "../domain/types";
import { chunkArray, toEdge, toNode, toNodeSourceAnchor, type EdgeRow, type NodeRow, type NodeSourceAnchorRow } from "../storage/sqlHelpers";
import type { Planned } from "./session";

/**
 * Every statement template the retrieval read path can emit (§4.5, §6.5). Each has a declared upper bound of rows
 * examined (`reserve`) and filters by the trusted workspace first. The accepted predicate is the partial index's own
 * WHERE clause, so rows examined equal rows returned.
 */

/** D1 allows 100 bound parameters per statement; every `IN` list is sized as floor(100 - other params). */
export const MAX_PARAMS = 100;
export const idChunk = (otherParams: number) => MAX_PARAMS - otherParams;

export const ACCEPTED_NODE = `n.workspace_id = ? AND n.proposal_id IS NULL`;
export const ACCEPTED_EDGE = `workspace_id = ? AND proposal_id IS NULL`;
/** Merged #6 stores a draft attachment with its proposal id (migration 0004). */
export const ACCEPTED_ANCHOR = `workspace_id = ? AND proposal_id IS NULL`;

const NODE_COLUMNS = `n.*, f.node_id AS f_node_id, f.potential, f.uncertainty, f.next_action, f.blocked_by,
  f.reopen_condition, f.last_explored_at, f.authorship AS f_authorship,
  f.generation_type AS f_generation_type, f.approved_by_human AS f_approved`;

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

/** Live accepted node rows (with their frontier) by ID. At most two row reads per ID (node + frontier). */
export function nodesByIds(ws: string, ids: string[]): Planned[] {
  return chunkArray(ids, idChunk(1)).map((chunk) => ({
    label: "nodes_by_id",
    sql: `SELECT ${NODE_COLUMNS} FROM nodes n LEFT JOIN frontiers f ON f.node_id = n.id
          WHERE ${ACCEPTED_NODE} AND n.id IN (${marks(chunk.length)})`,
    params: [ws, ...chunk],
    reserve: chunk.length * 2,
  }));
}

export function edgeWindow(ws: string, nodeId: string, dir: "out" | "in", type: EdgeType, limit: number): Planned {
  const col = dir === "out" ? "source_node_id" : "target_node_id";
  return {
    label: `edge_window_${dir}`,
    sql: `SELECT * FROM edges WHERE ${ACCEPTED_EDGE} AND ${col} = ? AND type = ? ORDER BY id LIMIT ?`,
    params: [ws, nodeId, type, limit],
    reserve: limit,
  };
}

/** IDs per side of an induced-edge block: workspace + both ID lists + LIMIT stay within the 100-parameter limit. */
export const INDUCED_BLOCK = Math.floor((MAX_PARAMS - 2) / 2);

/**
 * Edges from any of `sources` to any of `targets` by exact endpoint seeks on the pair index
 * `(workspace_id, source_node_id, target_node_id, type, id)`: both IN lists constrain consecutive index columns, so rows
 * examined equal matching edges (never a hub's incident edges). `|sources| + |targets| + 2 ≤ 100`.
 */
export function inducedBlock(ws: string, sources: string[], targets: string[], limit: number): Planned {
  return {
    label: "induced_edges",
    sql: `SELECT * FROM edges WHERE ${ACCEPTED_EDGE} AND source_node_id IN (${marks(sources.length)}) AND target_node_id IN (${marks(targets.length)}) LIMIT ?`,
    params: [ws, ...sources, ...targets, limit],
    reserve: limit,
  };
}

export function anchorWindow(ws: string, nodeId: string, limit: number): Planned {
  return {
    label: "anchor_window",
    sql: `SELECT * FROM node_source_anchors WHERE ${ACCEPTED_ANCHOR} AND node_id = ? ORDER BY id LIMIT ?`,
    params: [ws, nodeId, limit],
    reserve: limit,
  };
}

export function anchorsByIds(ws: string, ids: string[]): Planned[] {
  return chunkArray(ids, idChunk(1)).map((chunk) => ({
    label: "anchors_by_id",
    sql: `SELECT * FROM node_source_anchors WHERE ${ACCEPTED_ANCHOR} AND id IN (${marks(chunk.length)})`,
    params: [ws, ...chunk],
    reserve: chunk.length,
  }));
}

export function sourceMeta(ws: string, sourceId: string): Planned {
  return {
    label: "source_meta",
    sql: `SELECT id, kind, name, origin, content_hash FROM sources WHERE id = ? AND workspace_id = ?`,
    params: [sourceId, ws],
    reserve: 1,
  };
}

/**
 * Overlay of #24 source metadata at revision `r` (§7.3): the first correction NOT visible at `r` carries the value at
 * `r` in its `before`. One seek on `idx_source_meta_head`; issued in the same read batch as the live `sources` row.
 */
export function sourceMetaAt(ws: string, sourceId: string, r: number): Planned {
  return {
    label: "source_meta_at",
    sql: `SELECT before FROM source_metadata_changes WHERE workspace_id = ? AND source_id = ? AND head_at_write >= ? ORDER BY head_at_write, seq LIMIT 1`,
    params: [ws, sourceId, r],
    reserve: 1,
  };
}

export function sourceLineBlocks(ws: string, sourceId: string, fromBlock: number, toBlock: number): Planned {
  return {
    label: "source_lines",
    sql: `SELECT block, byte_offset FROM graph_source_lines WHERE workspace_id = ? AND source_id = ? AND block BETWEEN ? AND ? ORDER BY block`,
    params: [ws, sourceId, fromBlock, toBlock],
    reserve: toBlock - fromBlock + 1,
  };
}

/**
 * Like `sourceLineBlocks`, plus the source's last row (the terminal row of an indexed source) so that "no rows at all"
 * means exactly "unindexed": a cited line far beyond the end of an indexed source still returns the terminal row.
 */
export function sourceLineBlocksWithTail(ws: string, sourceId: string, fromBlock: number, toBlock: number): Planned {
  return {
    label: "source_lines",
    // Two primary-key probes: the cited range, and the last row (index descent, LIMIT 1). Rows in both are the same row twice; callers key by block.
    sql: `SELECT block, byte_offset FROM graph_source_lines WHERE workspace_id = ? AND source_id = ? AND block BETWEEN ? AND ? UNION ALL SELECT block, byte_offset FROM (SELECT block, byte_offset FROM graph_source_lines WHERE workspace_id = ? AND source_id = ? ORDER BY block DESC LIMIT 1)`,
    params: [ws, sourceId, fromBlock, toBlock, ws, sourceId],
    reserve: toBlock - fromBlock + 2,
  };
}

export function sourceSpan(ws: string, sourceId: string, fromByte: number, length: number): Planned {
  return {
    label: "source_span",
    sql: `SELECT substr(CAST(content AS BLOB), ?, ?) AS chunk FROM sources WHERE id = ? AND workspace_id = ?`,
    params: [fromByte, length, sourceId, ws],
    reserve: 1,
    bytes: length,
  };
}

export function termPostings(ws: string, term: string, limit: number): Planned {
  return {
    label: "term_postings",
    sql: `SELECT node_id, entity_type, entity_id, field, tfw FROM graph_search_terms WHERE workspace_id = ? AND term = ? ORDER BY w DESC, node_id LIMIT ?`,
    params: [ws, term, limit],
    reserve: limit,
  };
}

// ---- row mappers ----------------------------------------------------------------------------------------------

export type NodeState = ExplorationNode;
export type EdgeState = ExplorationEdge;
export type AnchorState = NodeSourceAnchor;

export const nodeFromRow = (row: unknown): NodeState => toNode(row as NodeRow);
export const edgeFromRow = (row: unknown): EdgeState => toEdge(row as EdgeRow);
export const anchorFromRow = (row: unknown): AnchorState => toNodeSourceAnchor(row as NodeSourceAnchorRow);

export interface SourceMeta {
  id: string;
  kind: SourceKind;
  name: string;
  origin: SourceOrigin;
  contentHash: string | null;
}
export function sourceMetaFromRow(row: unknown): SourceMeta {
  const r = row as { id: string; kind: SourceKind; name: string; origin: string | null; content_hash: string | null };
  return { id: r.id, kind: r.kind, name: r.name, origin: normalizeSourceOrigin(r.origin), contentHash: r.content_hash };
}

export type { ClaimAttribution, FrontierState };
