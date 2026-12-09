import { DatabaseSync } from "node:sqlite";
import { D1SqlDatabase } from "../src/storage/d1";
import type { AdmissionPlan, OutcomeMessage } from "../src/conversation/types";
import type { CompleteTurnInput } from "../src/conversation/repository";
import type { ReadResult, SqlDatabase, SqlStatement, SqlValue } from "../src/storage/sql";
import { SqlGraphRepository, type RepositoryOptions } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

export type DriverFactory = () => { db: SqlDatabase; sqlite: DatabaseSync };

export const DRIVERS: Array<[string, DriverFactory]> = [
  [
    "NodeSqliteDatabase",
    () => {
      const db = new NodeSqliteDatabase();
      return { db, sqlite: db.db };
    },
  ],
  [
    "D1SqlDatabase(d1Shim)",
    () => {
      const shim = new D1Shim();
      return { db: new D1SqlDatabase(shim.asD1Database()), sqlite: shim.sqlite };
    },
  ],
];

/** Wraps a driver so the next batch can be broken at one chosen statement, which makes the engine roll the whole batch back. */
export class FaultDatabase implements SqlDatabase {
  failAt: number | null = null;
  lastBatchSize = 0;
  constructor(private readonly inner: SqlDatabase) {}
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]> {
    return this.inner.all<T>(sql, params);
  }
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null> {
    return this.inner.first<T>(sql, params);
  }
  readBatch(statements: SqlStatement[]): Promise<ReadResult[]> {
    return this.inner.readBatch(statements);
  }
  readSnapshot(statements: SqlStatement[]) {
    return this.inner.readSnapshot(statements);
  }
  async batch(statements: SqlStatement[]): Promise<void> {
    this.lastBatchSize = statements.length;
    if (this.failAt !== null && this.failAt < statements.length) {
      const at = this.failAt;
      this.failAt = null;
      statements = statements.map((s, i) => (i === at ? { sql: "SELECT * FROM __injected_fault__", params: [] } : s));
    }
    return this.inner.batch(statements);
  }
}

export function clock(start = "2026-12-09T10:00:00.000Z") {
  let t = Date.parse(start);
  let n = 0;
  return {
    now: () => new Date(t),
    advance: (ms: number) => void (t += ms),
    newId: () => `id-${String(++n).padStart(4, "0")}`,
  };
}

export function makeRepo(db: SqlDatabase, opts: Partial<RepositoryOptions> & { clock?: ReturnType<typeof clock> } = {}) {
  const c = opts.clock ?? clock();
  const repo = new SqlGraphRepository(db, { now: c.now, newId: c.newId, ...opts });
  return { repo, clock: c };
}

export const textPlan = (clientTurnId: string, content: string, extra: Partial<AdmissionPlan> = {}): AdmissionPlan => ({
  clientTurnId,
  requestHash: `hash:${clientTurnId}:${content}`,
  intent: "organize",
  mode: "structural",
  focus: {},
  includeDrafts: false,
  inputs: [{ type: "source", messageKind: "text", name: "Pasted text", kind: "text", origin: "personal", content }],
  ...extra,
});

export const doneMessage = (): ((p: unknown) => OutcomeMessage) => () => ({ kind: "summary", body: "done", payload: {} });

export function completionFor(
  turnId: string,
  attempt: number,
  sourceId: string,
  baseSeq: number,
  titles: string[],
  message: CompleteTurnInput["message"] = () => ({ kind: "summary", body: "done", payload: {} }),
): CompleteTurnInput {
  return {
    turnId,
    attempt,
    message,
    producer: { capabilityId: "structural", capabilityVersion: "1" },
    manifest: { retrieval: "not_used" },
    build: {
      baseSeq,
      sources: [{ id: sourceId, name: "Pasted text", origin: "personal", kind: "text" }],
      domain: "General",
      extractor: { capabilityId: "structural", capabilityVersion: "1" },
      mergeCandidates: [],
      operations: titles.map((title) => ({ kind: "add_node" as const, node: { type: "hypothesis" as const, title, sourceId } })),
    },
  };
}
