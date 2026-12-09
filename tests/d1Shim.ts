import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqlValue } from "../src/storage/sql";

export interface D1ShimOptions {
  /** If provided, fails on the N-th (1-based) statement of the next batch() call to test atomic rollback. */
  failAtStatementIndex?: number | null;
  /** Optional hook invoked right before executing a batch() (used for concurrency barrier tests). */
  beforeBatch?: (statements: Array<{ sql: string; params: SqlValue[] }>) => Promise<void> | void;
  /** Optional existing DatabaseSync to share across multiple repositories / reloads. */
  sqlite?: DatabaseSync;
  /** Skip running migrations (when using a pre-seeded sqlite instance). */
  skipMigrations?: boolean;
}

function assertBindable(params: SqlValue[]): void {
  if (params.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
}

class ShimPreparedStatement {
  readonly sql: string;
  readonly params: SqlValue[];

  constructor(
    private readonly db: DatabaseSync,
    sql: string,
    params: SqlValue[] = [],
  ) {
    this.sql = sql;
    this.params = params;
  }

  bind(...values: SqlValue[]): ShimPreparedStatement {
    return new ShimPreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    assertBindable(this.params);
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) return (row[colName] as T) ?? null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
    assertBindable(this.params);
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results, success: true, meta: {} };
  }

  async run(): Promise<{ success: true; meta: Record<string, unknown> }> {
    this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: {} };
  }
}

/**
 * D1-compatible shim over `node:sqlite` implementing `prepare/bind/first/all/batch`
 * with atomic batches and NO interactive transactions exposed.
 * Enforces D1's 100 bound-parameter limit per statement.
 */
export class D1Shim {
  readonly sqlite: DatabaseSync;
  failAtStatementIndex: number | null;
  beforeBatch?: D1ShimOptions["beforeBatch"];
  lastBatchStatementCount = 0;

  constructor(options: D1ShimOptions = {}) {
    this.failAtStatementIndex = options.failAtStatementIndex ?? null;
    this.beforeBatch = options.beforeBatch;
    if (options.sqlite) {
      this.sqlite = options.sqlite;
    } else {
      this.sqlite = new DatabaseSync(":memory:");
      this.sqlite.exec("PRAGMA foreign_keys = ON");
      if (!options.skipMigrations) {
        const dir = join(import.meta.dirname, "..", "migrations");
        for (const file of readdirSync(dir).sort()) {
          this.sqlite.exec(readFileSync(join(dir, file), "utf8"));
        }
      }
    }
  }

  prepare(sql: string): ShimPreparedStatement {
    return new ShimPreparedStatement(this.sqlite, sql);
  }

  async batch<T = unknown>(statements: ShimPreparedStatement[]): Promise<Array<{ results: T[]; success: true; meta: Record<string, unknown> }>> {
    this.lastBatchStatementCount = statements.length;
    if (this.beforeBatch) {
      await this.beforeBatch(statements.map((s) => ({ sql: s.sql, params: s.params })));
    }
    const failAt = this.failAtStatementIndex;
    this.sqlite.exec("BEGIN");
    try {
      const results: Array<{ results: T[]; success: true; meta: Record<string, unknown> }> = [];
      for (let i = 0; i < statements.length; i++) {
        const s = statements[i]!;
        assertBindable(s.params);
        if (failAt != null && i + 1 === failAt) {
          throw new Error(`INJECTED_WRITE_FAILURE at statement ${i + 1}`);
        }
        if (/^\s*(SELECT|WITH)\b/i.test(s.sql)) {
          const rows = this.sqlite.prepare(s.sql).all(...s.params) as T[];
          results.push({ results: rows, success: true, meta: { rows_read: rows.length } });
        } else {
          this.sqlite.prepare(s.sql).run(...s.params);
          results.push({ results: [], success: true, meta: {} });
        }
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  asD1Database(): D1Database {
    return this as unknown as D1Database;
  }
}
