import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { D1SqlDatabase } from "../storage/d1";
import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "../storage/sql";

export type DriverName = "node" | "node-file" | "d1shim" | "local-d1";
export const DRIVERS: readonly DriverName[] = ["node", "node-file", "d1shim", "local-d1"];

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "..", "migrations");

export function migrationFiles(): Array<{ name: string; sql: string }> {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") }));
}

/** `node:sqlite` as a `SqlDatabase`: the D1/SQLite common subset the repository is written against. */
class NodeSqlDatabase implements SqlDatabase {
  constructor(readonly db: DatabaseSync) {}
  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }
  async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }
  async batch(statements: SqlStatement[]): Promise<void> {
    this.db.exec("BEGIN");
    try {
      for (const s of statements) this.db.prepare(s.sql).run(...(s.params ?? []));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async readSnapshot(statements: SqlStatement[]): Promise<Array<Array<Record<string, unknown>>>> {
    return (await this.readBatch(statements)).map((r) => r.rows as Array<Record<string, unknown>>);
  }
  /** One snapshot: a single transaction around every read. */
  async readBatch(statements: SqlStatement[]): Promise<ReadResult[]> {
    this.db.exec("BEGIN");
    try {
      return statements.map((s) => ({ rows: this.db.prepare(s.sql).all(...(s.params ?? [])) as unknown[], rowsRead: null }));
    } finally {
      this.db.exec("COMMIT");
    }
  }
}

function assertBindable(params: SqlValue[]): void {
  if (params.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
}

class ShimStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: SqlValue[] = [],
  ) {}
  bind(...values: SqlValue[]): ShimStatement {
    return new ShimStatement(this.db, this.sql, values);
  }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    assertBindable(this.params);
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return col !== undefined ? ((row[col] as T) ?? null) : (row as T);
  }
  async all<T = Record<string, unknown>>() {
    assertBindable(this.params);
    return { results: this.db.prepare(this.sql).all(...this.params) as T[], success: true as const, meta: {} };
  }
  async run() {
    assertBindable(this.params);
    this.db.prepare(this.sql).run(...this.params);
    return { success: true as const, meta: {} };
  }
}

/** D1-shaped shim (prepare/bind/first/all/batch, atomic batch, 100-parameter limit) over `node:sqlite`. */
class D1Shim {
  constructor(readonly sqlite: DatabaseSync) {}
  prepare(sql: string): ShimStatement {
    return new ShimStatement(this.sqlite, sql);
  }
  async batch(statements: ShimStatement[]) {
    this.sqlite.exec("BEGIN");
    try {
      const out: Array<{ results: unknown[]; success: true; meta: Record<string, unknown> }> = [];
      for (const s of statements) {
        assertBindable(s.params);
        if (/^\s*(SELECT|WITH)\b/i.test(s.sql)) {
          const rows = this.sqlite.prepare(s.sql).all(...s.params) as unknown[];
          out.push({ results: rows, success: true as const, meta: { rows_read: rows.length } });
        } else {
          this.sqlite.prepare(s.sql).run(...s.params);
          out.push({ results: [], success: true as const, meta: {} });
        }
      }
      this.sqlite.exec("COMMIT");
      return out;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

export interface EvalDatabase {
  readonly driver: DriverName;
  /** The port the production repository is built on. */
  readonly sql: SqlDatabase;
  /** Direct handle for evaluator-only snapshots and clones. Never reachable from an agent. */
  readonly sqlite: DatabaseSync;
  /** Throw-away copy of the current contents, using the same driver. */
  clone(): Promise<EvalDatabase>;
  close(): void | Promise<void>;
}

function wrap(driver: DriverName, sqlite: DatabaseSync, cleanup: () => void): EvalDatabase {
  const sql: SqlDatabase = driver === "d1shim" ? new D1SqlDatabase(new D1Shim(sqlite) as unknown as D1Database) : new NodeSqlDatabase(sqlite);
  let closed = false;
  return {
    driver,
    sql,
    sqlite,
    async clone() {
      const dir = mkdtempSync(join(tmpdir(), "explorer-eval-clone-"));
      const file = join(dir, "clone.db");
      await backup(sqlite, file);
      const copy = new DatabaseSync(file);
      copy.exec("PRAGMA foreign_keys = ON");
      return wrap(driver, copy, () => rmSync(dir, { recursive: true, force: true }));
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        sqlite.close();
      } finally {
        cleanup();
      }
    },
  };
}

/** Creates a fresh database with every `migrations/*` applied in order (the files production uses). */
export async function createEvalDatabase(driver: DriverName, opts: { dir?: string } = {}): Promise<EvalDatabase> {
  if (driver === "local-d1") return createLocalD1(opts.dir);
  let sqlite: DatabaseSync;
  let cleanup = () => {};
  if (driver === "node-file") {
    const dir = mkdtempSync(join(opts.dir ?? tmpdir(), "explorer-eval-db-"));
    sqlite = new DatabaseSync(join(dir, "trial.db"));
    cleanup = () => rmSync(dir, { recursive: true, force: true });
  } else {
    sqlite = new DatabaseSync(":memory:");
  }
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const { sql } of migrationFiles()) sqlite.exec(sql);
  return wrap(driver, sqlite, cleanup);
}

/** Use Wrangler's bundled Miniflare in-process. The Git checkout, production Worker and network are outside this driver. */
async function createLocalD1(parent = tmpdir(), source?: DatabaseSync): Promise<EvalDatabase> {
  const require = createRequire(import.meta.url);
  const wranglerRequire = createRequire(require.resolve("wrangler/package.json"));
  const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare") as {
    convertV4MiniflareOptions: (options: Record<string, unknown>) => Record<string, unknown>;
    Miniflare: new (options: Record<string, unknown>) => {
      getD1Database(binding: string): Promise<D1Database>;
      dispose(): Promise<void>;
    };
  };
  const directory = mkdtempSync(join(parent, "explorer-eval-d1-"));
  const miniflare = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1",
    resourcePersistencePath: directory,
    logRequests: false,
    workers: [{
      name: "explorer-local-eval",
      modules: true,
      script: "export default {fetch() { return new Response(null, {status: 404}); }}",
      d1Databases: { DB: "eval" },
      compatibilityDate: "2026-10-20",
    }],
  }));
  let sqlite: DatabaseSync | undefined;
  try {
    const d1 = await miniflare.getD1Database("DB");
    await d1.prepare("SELECT 1").first();
    const objects = join(directory, "d1", "miniflare-D1DatabaseObject");
    const filenames = readdirSync(objects).filter((name) => /^[a-f0-9]{64}\.sqlite$/.test(name));
    if (filenames.length !== 1) throw new Error("expected exactly one disposable local D1 database");
    const filename = join(objects, filenames[0]!);
    if (source) await backup(source, filename);
    else {
      const writer = new DatabaseSync(filename);
      try {
        writer.exec("PRAGMA foreign_keys = ON");
        for (const { sql } of migrationFiles()) writer.exec(sql);
      } finally {
        writer.close();
      }
    }
    sqlite = new DatabaseSync(filename, { readOnly: true });
    const snapshot = sqlite;
    let closed = false;
    return {
      driver: "local-d1",
      sql: new D1SqlDatabase(d1),
      sqlite: snapshot,
      clone: () => createLocalD1(parent, snapshot),
      async close() {
        if (closed) return;
        closed = true;
        try {
          snapshot.close();
        } finally {
          await miniflare.dispose();
          rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    sqlite?.close();
    await miniflare.dispose();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
