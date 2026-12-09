import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Extraction } from "../src/domain/types";
import type { ExtractionInput, GraphExtractor } from "../src/import/extraction";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { NodeSqliteDatabase } from "./nodeSqlite";

const dir = join(import.meta.dirname, "..", "migrations");
const files = readdirSync(dir).sort();
const MIGRATION = "0009_graph_search_index.sql";

function sqliteAt(upTo: string): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const f of files) if (f <= upTo) sqlite.exec(readFileSync(join(dir, f), "utf8"));
  return sqlite;
}

const names = (sqlite: DatabaseSync, type: string) => (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`).all(type) as Array<{ name: string }>).map((r) => r.name);

describe("AC4 migration 0009", () => {
  it("creates exactly four tables and seven indexes on a fresh database, and is idempotent", () => {
    const before = sqliteAt("0008_conversation_ingestion.sql");
    const tables0 = names(before, "table");
    const indexes0 = names(before, "index");
    expect(tables0).not.toContain("graph_search_terms");
    const sql = readFileSync(join(dir, MIGRATION), "utf8");
    expect(sql).not.toMatch(/\b(DROP|ALTER|DELETE|UPDATE)\b/i);
    expect((sql.match(/CREATE (?:TABLE|INDEX) (?!IF NOT EXISTS)/g) ?? []).length).toBe(0);
    before.exec(sql);
    const tables1 = names(before, "table");
    const indexes1 = names(before, "index");
    expect(tables1.filter((t) => !tables0.includes(t)).sort()).toEqual(["graph_search_index_fence", "graph_search_index_state", "graph_search_terms", "graph_source_lines"]);
    expect(indexes1.filter((i) => !indexes0.includes(i)).filter((i) => i.startsWith("idx_")).sort()).toEqual(
      ["idx_anchors_acc_node", "idx_edges_acc_pair", "idx_edges_acc_src_type", "idx_edges_acc_tgt_type", "idx_search_terms_node", "idx_search_terms_rank", "idx_source_meta_head"],
    );
    // The partial indexes carry the accepted predicate as their WHERE (merged #6: draft rows have a proposal id).
    for (const name of ["idx_edges_acc_pair", "idx_edges_acc_src_type", "idx_edges_acc_tgt_type", "idx_anchors_acc_node"]) {
      const row = before.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(name) as { sql: string };
      expect(row.sql).toMatch(/WHERE proposal_id IS NULL/);
    }
    // Re-applying changes nothing.
    before.exec(sql);
    expect(names(before, "table")).toEqual(tables1);
    expect(names(before, "index")).toEqual(indexes1);
    // The fence refuses a lost lease as a whole batch.
    expect(() => before.exec(`INSERT INTO graph_search_index_fence (ok) VALUES (0)`)).toThrow();
  });

  it("applies cleanly on top of a populated 0008 database without touching its rows", async () => {
    const sqlite = sqliteAt("0008_conversation_ingestion.sql");
    const db = new NodeSqliteDatabase(sqlite);
    const repo = new SqlGraphRepository(db, { maintainSearchIndex: false });
    await repo.createProposal({
      source: { kind: "markdown", origin: "personal", name: "a.md", content: "# Is the spread real?\n## Thin liquidity explains it" },
      domain: "d",
      extraction: await new HeuristicExtractor().extract({ source: { kind: "markdown", origin: "personal", name: "a.md", content: "# Is the spread real?\n## Thin liquidity explains it" }, existing: [], domainHint: "" }),
      mergeCandidates: [],
      inputKind: "import",
    });
    const snapshot = () => JSON.stringify(["nodes", "edges", "sources", "node_source_anchors", "proposals"].map((t) => sqlite.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
    const before = snapshot();
    sqlite.exec(readFileSync(join(dir, MIGRATION), "utf8"));
    expect(snapshot()).toBe(before);
  });
});

/** Captures what the extractor was shown, otherwise behaves like the structural extractor. */
class SpyExtractor implements GraphExtractor {
  readonly info = { capabilityId: "spy", capabilityVersion: "1" };
  seen: ExtractionInput | null = null;
  async extract(input: ExtractionInput): Promise<Extraction> {
    this.seen = input;
    return new HeuristicExtractor().extract(input);
  }
}

describe("AC4 first AI import on an upgraded database", () => {
  async function upgraded(): Promise<{ repo: SqlGraphRepository; sqlite: DatabaseSync }> {
    const sqlite = sqliteAt("0008_conversation_ingestion.sql");
    const db = new NodeSqliteDatabase(sqlite);
    const seed = new SqlGraphRepository(db, { maintainSearchIndex: false });
    // 120 nodes = 3 ranges: one import's default step budget (20) builds the whole index. The distant node is the last one.
    for (let chunk = 0; chunk < 3; chunk++) {
      const created = await seed.createPatchProposal({
        domain: "d",
        operations: Array.from({ length: 50 }, (_, i) => {
          const n = chunk * 50 + i;
          return { opId: `o${n}`, kind: "add_node" as const, node: { id: `n${String(n).padStart(4, "0")}`, type: "hypothesis" as const, title: n === 119 ? "withdrawal delay arbitrage spread" : `filler topic ${n}`, body: "", domain: "d" } };
        }),
      });
      await seed.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `k${chunk}` });
    }
    sqlite.exec(readFileSync(join(dir, MIGRATION), "utf8"));
    return { repo: new SqlGraphRepository(db, { maintainSearchIndex: false }), sqlite };
  }

  it("builds the index on the first import and shows the model the distant node", async () => {
    const { repo, sqlite } = await upgraded();
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_search_terms`).get() as { n: number }).n).toBe(0);
    const spy = new SpyExtractor();
    const proposal = await importSource(repo, spy, { kind: "markdown", origin: "personal", name: "notes.md", content: "# Why does the withdrawal delay arbitrage spread persist?" });
    expect(proposal.id).toBeTruthy();
    expect(spy.seen!.existing.map((n) => n.id)).toContain("n0119");
    expect(spy.seen!.existing.length).toBeLessThanOrEqual(120);
    const state = sqlite.prepare(`SELECT status, indexed_through_seq FROM graph_search_index_state`).get() as { status: string; indexed_through_seq: number };
    expect(state.status).toBe("ready");
  });

  it("a build forced to stop early fails the import with SEARCH_INDEX_UNAVAILABLE, and the retry completes", async () => {
    const { repo } = await upgraded();
    const limited = Object.create(repo) as SqlGraphRepository;
    limited.ensureRetrievalReady = (opts) => repo.ensureRetrievalReady({ ...opts, maxSteps: 1 });
    const spy = new SpyExtractor();
    const request = { kind: "markdown" as const, origin: "personal" as const, name: "notes.md", content: "# Why does the withdrawal delay arbitrage spread persist?", idempotencyKey: "retry-1" };
    await expect(importSource(limited, spy, request)).rejects.toMatchObject({ code: "SEARCH_INDEX_UNAVAILABLE" });
    expect(spy.seen).toBeNull();
    const done = await importSource(repo, spy, request);
    expect(done.id).toBeTruthy();
    expect(spy.seen!.existing.map((n) => n.id)).toContain("n0119");
  });
});
