import type { ReadResult, SqlDatabase, SqlStatement } from "../storage/sql";
import { ensureRetrievalReady, type EnsureOptions } from "./searchIndex";

/**
 * Wraps a database so that every successful batch that wrote a graph revision is followed, as a SEPARATE step, by a
 * bounded `ensureRetrievalReady` (§5.6). A failure of index maintenance is logged with an error code only and never
 * affects the canonical write that already committed.
 */
export function withIndexMaintenance(db: SqlDatabase, workspaceId: string, opts: EnsureOptions = {}): SqlDatabase {
  return {
    all: (sql, params) => db.all(sql, params),
    first: (sql, params) => db.first(sql, params),
    readBatch: (statements: SqlStatement[]): Promise<ReadResult[]> => db.readBatch(statements),
    readSnapshot: (statements: SqlStatement[]) => db.readSnapshot(statements),
    async batch(statements: SqlStatement[]): Promise<void> {
      await db.batch(statements);
      if (!statements.some((s) => s.sql.startsWith("INSERT INTO graph_revisions ("))) return;
      try {
        await ensureRetrievalReady(db, workspaceId, opts);
      } catch (err) {
        console.warn(JSON.stringify({ event: "search_index_maintenance_failed", code: err instanceof Error ? err.name : "UNKNOWN" }));
      }
    },
  };
}
