export type SqlValue = string | number | null;

export interface SqlStatement {
  sql: string;
  params?: SqlValue[];
}

/** One statement result of `readBatch`; `rowsRead` is the driver's scanned-row count, or null when it is not exposed. */
export interface ReadResult {
  rows: unknown[];
  rowsRead: number | null;
}

/** Minimal SQLite-dialect driver port, implemented by D1 (hosted) and local SQLite (tests / future desktop). */
export interface SqlDatabase {
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null>;
  /** Runs the statements atomically, in order. */
  batch(statements: SqlStatement[]): Promise<void>;
  /**
   * Runs read-only statements in ONE snapshot (D1: `db.batch()`; SQLite: a single transaction) and returns every
   * statement's rows. A statement cannot take a value from another statement's result in the same call.
   */
  readBatch(statements: SqlStatement[]): Promise<ReadResult[]>;
  /**
   * Runs read-only statements in ONE read transaction and returns each statement's rows, so all of them see the same
   * database state (D1: a single `db.batch()` of SELECTs, which D1 executes as one transaction; local SQLite:
   * BEGIN … COMMIT on one connection). Never split across calls: a consistent export depends on it (spec §5.2).
   */
  readSnapshot(statements: SqlStatement[]): Promise<Array<Array<Record<string, unknown>>>>;
}

/**
 * The database's time when the statement runs, in the format of `toISOString()`. A bound timestamp is as old as the
 * statement, so a rule that must hold at commit compares against this. It is one instant throughout a statement.
 */
export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const SCHEMA_MISMATCH_RE = /\b(?:has no column named|no such column|no such table)\b/i;

/** Detects SQLite/D1 schema errors that indicate pending migrations have not been applied. */
export function isSchemaMigrationError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : null;
    if (message && SCHEMA_MISMATCH_RE.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}
