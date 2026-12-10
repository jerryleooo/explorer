import { DatabaseSync } from "node:sqlite";
import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "../../src/storage/sql";

/** `SqlDatabase` over an existing local SQLite file (e.g. the `wrangler` local D1 state). Never migrates. */
export class FileSqliteDatabase implements SqlDatabase {
  readonly db: DatabaseSync;

  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.db = new DatabaseSync(path, { readOnly: options.readOnly === true });
    this.db.exec("PRAGMA foreign_keys = ON");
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

  async readBatch(statements: SqlStatement[]): Promise<ReadResult[]> {
    this.db.exec("BEGIN");
    try {
      return statements.map((s) => ({ rows: this.db.prepare(s.sql).all(...(s.params ?? [])) as unknown[], rowsRead: null }));
    } finally {
      this.db.exec("COMMIT");
    }
  }

  close(): void {
    this.db.close();
  }
}
