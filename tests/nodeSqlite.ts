import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "../src/storage/sql";

/** Local SQLite driver used to prove the repository stays within the D1/SQLite common subset. */
export class NodeSqliteDatabase implements SqlDatabase {
  readonly db: DatabaseSync;

  /** Pass an already migrated database to wrap it as is. */
  constructor(existing?: DatabaseSync) {
    this.db = existing ?? new DatabaseSync(":memory:");
    if (existing) return;
    this.db.exec("PRAGMA foreign_keys = ON");
    const dir = join(import.meta.dirname, "..", "migrations");
    for (const file of readdirSync(dir).sort()) this.db.exec(readFileSync(join(dir, file), "utf8"));
  }

  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }

  async readSnapshot(statements: SqlStatement[]): Promise<Array<Array<Record<string, unknown>>>> {
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => this.db.prepare(s.sql).all(...(s.params ?? [])) as Array<Record<string, unknown>>);
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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

  /** One snapshot: a single transaction around every read. */
  async readBatch(statements: SqlStatement[]): Promise<ReadResult[]> {
    this.db.exec("BEGIN");
    try {
      return statements.map((s) => {
        const rows = this.db.prepare(s.sql).all(...(s.params ?? [])) as unknown[];
        return { rows, rowsRead: null };
      });
    } finally {
      this.db.exec("COMMIT");
    }
  }
}
