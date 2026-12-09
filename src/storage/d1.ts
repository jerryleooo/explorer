import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "./sql";

export class D1SqlDatabase implements SqlDatabase {
  constructor(private readonly db: D1Database) {}

  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    const { results } = await this.db.prepare(sql).bind(...params).all<T>();
    return results;
  }

  first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return this.db.prepare(sql).bind(...params).first<T>();
  }

  async batch(statements: SqlStatement[]): Promise<void> {
    if (statements.length === 0) return;
    await this.db.batch(statements.map((s) => this.db.prepare(s.sql).bind(...(s.params ?? []))));
  }

  async readBatch(statements: SqlStatement[]): Promise<ReadResult[]> {
    if (statements.length === 0) return [];
    const results = await this.db.batch(statements.map((s) => this.db.prepare(s.sql).bind(...(s.params ?? []))));
    return results.map((r) => {
      const rowsRead = (r.meta as { rows_read?: unknown } | undefined)?.rows_read;
      return { rows: (r.results ?? []) as unknown[], rowsRead: typeof rowsRead === "number" ? rowsRead : null };
    });
  }

  async readSnapshot(statements: SqlStatement[]): Promise<Array<Array<Record<string, unknown>>>> {
    if (statements.length === 0) return [];
    const results = await this.db.batch<Record<string, unknown>>(statements.map((s) => this.db.prepare(s.sql).bind(...(s.params ?? []))));
    return results.map((result) => result.results ?? []);
  }
}
