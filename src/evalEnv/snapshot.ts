import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, rawJson, sha256 } from "./digest";

/** Layout tables are presentation state, not graph knowledge (consistent with #6 §5.1). */
export const LAYOUT_TABLES: ReadonlySet<string> = new Set(["map_placements", "map_layout_versions", "map_layout_guards"]);

/** Tables the proposal → decide → commit path may legitimately write (C2, after test apply). `sources` is not one. */
export const COMMIT_PATH_TABLES: ReadonlySet<string> = new Set([
  "proposals",
  "proposal_operations",
  "proposal_review_log",
  "proposal_creation_requests",
  "nodes",
  "edges",
  "frontiers",
  "node_revisions",
  "node_source_anchors",
  "graph_revisions",
  "graph_revision_changes",
  "graph_cursors",
  "session_events",
  "exploration_sessions",
  // Derived retrieval index (#20) maintained by the commit path.
  "graph_search_terms",
  "graph_search_index_state",
  "graph_search_index_fence",
  "graph_source_lines",
]);

/** Tables that hold graph knowledge: they must be byte-identical for qa / noop outcomes (C3). */
export const KNOWLEDGE_TABLES: ReadonlySet<string> = new Set(["nodes", "edges", "frontiers", "node_source_anchors", "graph_revisions", "graph_revision_changes"]);

/**
 * Columns stamped from the wall clock by migration defaults (#20's index-state row is inserted at migration time), which no
 * injected clock can reach. Excluded so the digest stays a function of (case, seed) alone.
 */
const WALL_CLOCK_COLUMNS: Record<string, readonly string[]> = { graph_search_index_state: ["updated_at"] };

export type TableHashes = Record<string, string>;

function tableNames(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>;
  return rows.map((r) => r.name).filter((n) => !LAYOUT_TABLES.has(n) && !n.startsWith("_cf_"));
}

/** Per-table SHA-256 of rows ordered by primary key (rowid when there is none). */
export function tableHashes(db: DatabaseSync): TableHashes {
  const out: TableHashes = {};
  for (const table of tableNames(db)) {
    const info = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; pk: number }>;
    const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
    const order = pk.length > 0 ? pk.join(", ") : "rowid";
    const drop = new Set(WALL_CLOCK_COLUMNS[table] ?? []);
    const rows = (db.prepare(`SELECT * FROM "${table}" ORDER BY ${order}`).all() as Array<Record<string, unknown>>).map((r) => (drop.size === 0 ? r : Object.fromEntries(Object.entries(r).filter(([k]) => !drop.has(k)))));
    out[table] = sha256(rawJson(rows));
  }
  return out;
}

export function changedTables(before: TableHashes, after: TableHashes): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((n) => before[n] !== after[n]).sort();
}

export function snapshotDigest(hashes: TableHashes, head: { seq: number; revisionId: string }): string {
  return sha256(canonicalJson({ tables: hashes, head }));
}
