import { beforeAll, describe, expect, it } from "vitest";
import { GraphQueryService } from "../../src/retrieval/service";
import type { QueryContext } from "../../src/retrieval/types";
import type { ReadResult, SqlDatabase, SqlStatement } from "../../src/storage/sql";
import { buildExpectations } from "../fixtures/retrievalExpectations";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let seen: Map<string, SqlStatement>;
let spy: SqlDatabase;

/** Records every distinct statement the read path sends, and counts any write attempt. */
function spyOn(inner: NodeSqliteDatabase, sink: Map<string, SqlStatement>, writes: { n: number }): SqlDatabase {
  return {
    all: (sql, params) => inner.all(sql, params),
    first: (sql, params) => inner.first(sql, params),
    batch: async (statements) => {
      writes.n += statements.length;
      return inner.batch(statements);
    },
    readBatch: async (statements: SqlStatement[]): Promise<ReadResult[]> => {
      for (const s of statements) if (!sink.has(s.sql)) sink.set(s.sql, s);
      return inner.readBatch(statements);
    },
    readSnapshot: (statements) => inner.readSnapshot(statements),
  };
}

const writes = { n: 0 };

async function battery(svc: GraphQueryService): Promise<void> {
  const r = fx.seqs.after_merge!;
  await svc.search(ctx, { query: "提现延迟导致的跨所价差", limit: 10 });
  await svc.search(ctx, { query: "withdrawal delay arbitrage spread", limit: 10, filters: { nodeTypes: ["finding"], perspectives: ["external"] } });
  await svc.search(ctx, { query: "commonterm" });
  await svc.search(ctx, { query: "renamed-probe", limit: 5, revision: r });
  await svc.getNodes(ctx, { ids: ["hub", "anchor-heavy", "large-source-node", "exact-bytes-node", "nope"], evidencePerNode: 3 });
  await svc.getNeighborhood(ctx, { ids: ["hub"], direction: "both", depth: 2, fanout: 4 });
  await svc.getNeighborhood(ctx, { ids: ["t00-root"], direction: "both", depth: 3, fanout: 4, revision: r });
  await svc.getNeighborhood(ctx, { ids: ["merge-into"], direction: "both", depth: 1, fanout: 2, revision: fx.seqs.r_before_merge });
  await svc.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread" });
  await svc.retrieveContext(ctx, { purpose: "patch_matching", query: "提现延迟导致的跨所价差" });
  await svc.retrieveContext(ctx, { purpose: "focus", focus: ["large-source-node", "exact-bytes-node", "anchor-heavy"] });
  await svc.getEvidence(ctx, { refs: [{ nodeId: "exact-bytes-node", anchorId: null, sourceId: fx.sources.exact! }] });
}

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  seen = new Map();
  spy = spyOn(db, seen, writes);
  await battery(new GraphQueryService(spy));
}, 120_000);

const GUARDED = ["nodes", "edges", "node_source_anchors", "graph_search_terms", "graph_revision_changes", "graph_revisions", "sources", "graph_source_lines", "frontiers", "source_metadata_changes"];

describe("retrieval gates", () => {
  it("the battery exercised every statement family", () => {
    const sql = [...seen.keys()].join("\n");
    for (const part of ["FROM nodes n", "FROM edges", "FROM node_source_anchors", "graph_search_terms", "graph_revision_changes", "graph_revisions", "graph_source_lines", "substr(CAST(content AS BLOB)", "FROM sources", "graph_search_index_state", "source_metadata_changes", "UNION ALL"]) {
      expect(sql, part).toContain(part);
    }
  });

  it("D1 limits gate: ≤ 100 bound parameters and ≤ 5 compound SELECT terms in every statement", () => {
    for (const s of seen.values()) {
      expect((s.params ?? []).length, s.sql.slice(0, 80)).toBeLessThanOrEqual(100);
      expect((s.sql.match(/UNION ALL/g) ?? []).length + 1, s.sql.slice(0, 80)).toBeLessThanOrEqual(5);
    }
  });

  it("plan gate: no full scan of a guarded table and no unbounded temp b-tree in any statement the read path sends", async () => {
    const bad: string[] = [];
    for (const stmt of seen.values()) {
      const plan = await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${stmt.sql}`, stmt.params ?? []);
      for (const { detail } of plan) {
        const scan = /^SCAN (\w+)/.exec(detail);
        if (scan && GUARDED.includes(scan[1]!)) bad.push(`${detail} :: ${stmt.sql.slice(0, 90)}`);
        if (/TEMP B-TREE/.test(detail) && !/ORDER BY|DISTINCT/.test(detail)) bad.push(`${detail} :: ${stmt.sql.slice(0, 90)}`);
        // The posting read and edge windows must end in the index order: a sort step would examine the whole range.
        if (/TEMP B-TREE FOR ORDER BY/.test(detail) && /graph_search_terms|FROM edges|node_source_anchors/.test(stmt.sql)) bad.push(`${detail} :: ${stmt.sql.slice(0, 90)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every edge, anchor and posting statement uses its dedicated index", async () => {
    const want: Array<[RegExp, RegExp]> = [
      [/FROM edges WHERE .*source_node_id = \? AND type/, /idx_edges_acc_src_type/],
      [/FROM edges WHERE .*target_node_id = \? AND type/, /idx_edges_acc_tgt_type/],
      // Induced-edge blocks: both IN lists must constrain the index (a source-only prefix would examine a hub's whole range).
      [/FROM edges WHERE .*source_node_id IN .*target_node_id IN/, /idx_edges_acc_pair \(workspace_id=\? AND source_node_id=\? AND target_node_id=\?\)/],
      [/FROM node_source_anchors WHERE .*node_id = \?/, /idx_anchors_acc_node/],
      [/FROM graph_search_terms WHERE .*term = \?/, /idx_search_terms_rank/],
      [/FROM source_metadata_changes WHERE/, /idx_source_meta_head/],
    ];
    for (const [pattern, index] of want) {
      const stmts = [...seen.values()].filter((s) => pattern.test(s.sql.replace(/\s+/g, " ")));
      expect(stmts.length, String(pattern)).toBeGreaterThan(0);
      for (const s of stmts) {
        const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${s.sql}`, s.params ?? [])).map((p) => p.detail).join("\n");
        expect(plan, s.sql.slice(0, 80)).toMatch(index);
      }
    }
  });

  it("no-writes gate: the whole battery performs no write on the read path", async () => {
    expect(writes.n).toBe(0);
    const before = (await db.first<{ n: number }>(`SELECT total_changes() AS n`))!.n;
    const counts = async () => Promise.all(["nodes", "edges", "graph_search_terms", "graph_search_index_state", "graph_revisions", "graph_source_lines"].map(async (t) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n));
    const c0 = await counts();
    await battery(new GraphQueryService(db));
    expect((await db.first<{ n: number }>(`SELECT total_changes() AS n`))!.n).toBe(before);
    expect(await counts()).toEqual(c0);
  });

  it("reservation gate: rows examined never exceed the reservation and a tight cap stops later statements", async () => {
    const tight = new GraphQueryService(db, { limits: { maxRowsExamined: 60 } });
    const r = await tight.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread" });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("work_cap");
    expect(r.trace.rowsScanned).toBeLessThanOrEqual(60);
    const caps = new GraphQueryService(db, { limits: { maxStatements: 12, roundStatements: 12 } });
    const s = await caps.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread" });
    expect(s.trace.statements).toBeLessThanOrEqual(12);
    const { cases } = buildExpectations(fx);
    for (const c of cases.slice(0, 6)) {
      const full = await new GraphQueryService(db).retrieveContext(ctx, { purpose: c.purpose, query: c.query });
      expect(full.trace.rowsScanned).toBeLessThan(50_000);
      expect(full.trace.rounds).toBeLessThanOrEqual(12);
      expect(full.trace.statements).toBeLessThanOrEqual(400);
    }
  });
});
