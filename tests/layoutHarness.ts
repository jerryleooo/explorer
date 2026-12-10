import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase, SqlStatement } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

// Auth is exercised in access.test.ts; these harnesses test the API behind it.
const app = createApp(async (_c, next) => next());

export const DRIVER_NAMES = ["NodeSqliteDatabase", "D1SqlDatabase(d1Shim)"] as const;
export type DriverName = (typeof DRIVER_NAMES)[number];

export const NOW = () => new Date("2026-12-09T09:00:00.000Z");

export interface Gate {
  /** Runs once, after a writer's reads and before its next batch. */
  run?: () => Promise<unknown>;
  /** Rewrites the statements of the next batch, for failure injection. */
  rewrite?: (statements: SqlStatement[]) => SqlStatement[];
}

/** Wraps a database so tests can interleave a second writer, or break a batch part way. */
export function gated(db: SqlDatabase, gate: Gate): SqlDatabase {
  return {
    all: (sql, params) => db.all(sql, params),
    first: (sql, params) => db.first(sql, params),
    readBatch: (statements) => db.readBatch(statements),
    readSnapshot: (statements) => db.readSnapshot(statements),
    batch: async (statements) => {
      const run = gate.run;
      gate.run = undefined;
      await run?.();
      const rewrite = gate.rewrite;
      gate.rewrite = undefined;
      return db.batch(rewrite ? rewrite(statements) : statements);
    },
  };
}

export interface Harness {
  driver: DriverName;
  sqlite: DatabaseSync;
  shim: D1Shim;
  db: SqlDatabase;
  gate: Gate;
  repo: SqlGraphRepository;
  repoFor: (workspaceId: string) => SqlGraphRepository;
  req: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;
}

/** One migrated database per call. Both drivers run the same SQLite; the HTTP app always goes through the D1 shim. */
export function makeHarness(driver: DriverName): Harness {
  let sqlite: DatabaseSync;
  let db: SqlDatabase;
  let shim: D1Shim;
  if (driver === "NodeSqliteDatabase") {
    const node = new NodeSqliteDatabase();
    sqlite = node.db;
    db = node;
    shim = new D1Shim({ sqlite, skipMigrations: true });
  } else {
    shim = new D1Shim();
    sqlite = shim.sqlite;
    db = new D1SqlDatabase(shim.asD1Database());
  }
  const gate: Gate = {};
  const wrapped = gated(db, gate);
  const repoFor = (workspaceId: string) => new SqlGraphRepository(wrapped, { workspaceId, now: NOW });
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const req: Harness["req"] = async (method, path, body) => {
    const res = await app.request(
      `http://localhost/api${path}`,
      { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
    );
    const text = res.status === 204 ? "" : await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  };
  return { driver, sqlite, shim, db, gate, repo: repoFor("default"), repoFor, req };
}

export interface Spatial {
  x: number | null;
  y: number | null;
  pinned: boolean;
}

/** Normalized spatial state straight from the tables, for assertions that must not go through the repository. */
export function nodeRows(sqlite: DatabaseSync, workspaceId = "default"): Map<string, Spatial> {
  const rows = sqlite.prepare(`SELECT id, x, y, pinned FROM nodes WHERE workspace_id = ?`).all(workspaceId) as Array<{ id: string; x: number | null; y: number | null; pinned: number }>;
  return new Map(rows.map((r) => [r.id, normalize(r.x, r.y, r.pinned === 1)]));
}

export function placementRows(sqlite: DatabaseSync, workspaceId = "default"): Map<string, Spatial & { width: number | null; height: number | null }> {
  const rows = sqlite
    .prepare(`SELECT node_id, x, y, width, height, pinned FROM map_placements WHERE workspace_id = ? AND view_id = 'hybrid-map'`)
    .all(workspaceId) as Array<{ node_id: string; x: number | null; y: number | null; width: number | null; height: number | null; pinned: number }>;
  return new Map(rows.map((r) => [r.node_id, { ...normalize(r.x, r.y, r.pinned === 1), width: r.width, height: r.height }]));
}

function normalize(x: number | null, y: number | null, pinned: boolean): Spatial {
  const placed = x !== null && y !== null;
  return { x: placed ? x : null, y: placed ? y : null, pinned: placed && pinned };
}

export function layoutVersion(sqlite: DatabaseSync, workspaceId = "default"): number {
  const row = sqlite.prepare(`SELECT version FROM map_layout_versions WHERE workspace_id = ? AND view_id = 'hybrid-map'`).get(workspaceId) as { version: number } | undefined;
  return row?.version ?? 0;
}

/** Invariant M1: every node has a Hybrid Map row with the same normalized x, y and pin. Returns the mismatches. */
export function m1Violations(sqlite: DatabaseSync, workspaceId = "default"): string[] {
  const nodes = nodeRows(sqlite, workspaceId);
  const placements = placementRows(sqlite, workspaceId);
  const out: string[] = [];
  for (const [id, node] of nodes) {
    const row = placements.get(id);
    if (!row) out.push(`${id}: no placement row`);
    else if (row.x !== node.x || row.y !== node.y || row.pinned !== node.pinned) {
      out.push(`${id}: node ${JSON.stringify(node)} vs placement ${JSON.stringify({ x: row.x, y: row.y, pinned: row.pinned })}`);
    }
  }
  return out;
}

/** Counts of everything a layout write must leave alone (spec I7). */
export function knowledgeFingerprint(sqlite: DatabaseSync, workspaceId = "default") {
  const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId) as { n: number }).n;
  return {
    revisions: count("graph_revisions"),
    changes: count("graph_revision_changes"),
    cursors: JSON.stringify(sqlite.prepare(`SELECT name, revision_seq FROM graph_cursors WHERE workspace_id = ? ORDER BY name`).all(workspaceId)),
    nodeRevisions: count("node_revisions"),
    events: count("session_events"),
    frontiers: JSON.stringify(sqlite.prepare(`SELECT node_id, last_explored_at FROM frontiers WHERE workspace_id = ? ORDER BY node_id`).all(workspaceId)),
    knowledge: JSON.stringify(
      sqlite.prepare(`SELECT id, type, title, body, status, domain, authorship, approved_by_human, updated_at FROM nodes WHERE workspace_id = ? ORDER BY id`).all(workspaceId),
    ),
  };
}

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");

export interface LegacyDb {
  sqlite: DatabaseSync;
  db: SqlDatabase;
  /** Applies the presentation migration on top of whatever the test seeded. */
  migrate: () => void;
  repoFor: (workspaceId: string, now?: () => Date) => SqlGraphRepository;
}

/** A database at migration 0004, the state of main before #8, for seeding legacy rows. */
export function legacyDb(driver: DriverName): LegacyDb {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init.sql", "0002_spatial_layout.sql", "0003_source_and_claim_attribution.sql", "0004_graph_revisions.sql"]) {
    sqlite.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  // The repository writes the attribution columns (S3); they are independent of the map store this harness migrates.
  sqlite.exec(readFileSync(join(MIGRATIONS, "0006_attribution_corrections.sql"), "utf8"));
  const db: SqlDatabase = driver === "NodeSqliteDatabase" ? new NodeSqliteDatabase(sqlite) : new D1SqlDatabase(new D1Shim({ sqlite, skipMigrations: true }).asD1Database());
  return {
    sqlite,
    db,
    migrate: () => sqlite.exec(readFileSync(join(MIGRATIONS, "0005_map_presentation.sql"), "utf8")),
    repoFor: (workspaceId, now = NOW) => new SqlGraphRepository(db, { workspaceId, now }),
  };
}

/** A node row as the pre-#8 build wrote it: coordinates and pin on `nodes` only. */
export function insertLegacyNode(sqlite: DatabaseSync, id: string, ws: string, x: number | null, y: number | null, pinned: number, proposalId: string | null = null): void {
  sqlite
    .prepare(
      `INSERT INTO nodes (id, workspace_id, proposal_id, type, title, body, status, domain, source_refs, claim_origin, x, y, pinned, authorship, generation_type, provenance, approved_by_human, created_at, updated_at)
       VALUES (?, ?, ?, 'question', ?, '', 'open', 'd', '[]', 'personal', ?, ?, ?, 'human', 'import', '{"generationType":"import"}', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    )
    .run(id, ws, proposalId, id, x, y, pinned);
}
