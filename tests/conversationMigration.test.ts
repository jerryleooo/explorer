import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";
import { textPlan } from "./conversationHelpers";

const DRIVERS: Array<[string, (sqlite: DatabaseSync) => SqlDatabase]> = [
  ["NodeSqliteDatabase", (sqlite) => new NodeSqliteDatabase(sqlite)],
  ["D1SqlDatabase(d1Shim)", (sqlite) => new D1SqlDatabase(new D1Shim({ sqlite, skipMigrations: true }).asD1Database())],
];
const dir = join(import.meta.dirname, "..", "migrations");
const apply = (db: DatabaseSync, file: string) => db.exec(readFileSync(join(dir, file), "utf8"));
const columns = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

describe.each(DRIVERS)("[%s] migration 0007 seeded -> 0008 conversation ingestion", (_name, wrap) => {
  it("is additive: existing rows and #6 reads are unchanged, new tables and columns exist, and a turn works on the migrated database", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    for (const f of ["0001_init.sql", "0002_spatial_layout.sql", "0003_source_and_claim_attribution.sql", "0004_graph_revisions.sql", "0005_map_presentation.sql", "0006_attribution_corrections.sql", "0007_interchange.sql"]) apply(raw, f);
    raw.exec(`
      INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES ('s1', 'default', 'markdown', 'personal', 'notes.md', 'Q: Is it cached?', '2026-11-01T00:00:00.000Z');
      INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, created_at, resolved_at)
        VALUES ('p1', 'default', 's1', 'open', 'General', '{"capabilityId":"heuristic","capabilityVersion":"1"}', '[]', '2026-11-01T00:00:00.000Z', NULL);
      INSERT INTO nodes (id, workspace_id, proposal_id, type, title, body, status, domain, source_refs, claim_origin, x, y, pinned, authorship, generation_type, provenance, approved_by_human, created_at, updated_at)
        VALUES ('n1', 'default', NULL, 'question', 'Is it cached?', '', 'open', 'General', '["s1"]', 'personal', 10, 10, 0, 'human', 'import', '{"generationType":"import","sourceId":"s1"}', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    const before = {
      nodes: raw.prepare("SELECT * FROM nodes ORDER BY id").all(),
      proposals: raw.prepare("SELECT id, source_id, status, domain FROM proposals").all(),
      sources: raw.prepare("SELECT * FROM sources").all(),
    };
    apply(raw, "0008_conversation_ingestion.sql");

    expect(raw.prepare("SELECT * FROM nodes ORDER BY id").all()).toEqual(before.nodes);
    expect(raw.prepare("SELECT id, source_id, status, domain FROM proposals").all()).toEqual(before.proposals);
    expect(raw.prepare("SELECT * FROM sources").all()).toEqual(before.sources);
    expect(columns(raw, "proposals")).toEqual(expect.arrayContaining(["turn_id", "supersedes_proposal_id"]));
    const proposal = raw.prepare("SELECT turn_id, supersedes_proposal_id FROM proposals WHERE id = 'p1'").get() as Record<string, unknown>;
    expect(proposal.turn_id).toBeNull();
    expect(proposal.supersedes_proposal_id).toBeNull();
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
    for (const t of ["conversation_threads", "conversation_turns", "conversation_turn_attempts", "conversation_thread_locks", "conversation_turn_outcomes", "conversation_messages", "proposal_sources"]) {
      expect(tables).toContain(t);
    }
    const indexes = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_turns_thread", "idx_messages_thread"]));

    const repo = new SqlGraphRepository(wrap(raw), { now: () => new Date("2026-12-09T10:00:00.000Z") });
    expect((await repo.getGraph()).nodes.map((n) => n.id)).toEqual(["n1"]);
    expect((await repo.getProposal("p1")).proposal.turnId).toBeUndefined();
    await expect(repo.getProposalDiff("p1")).resolves.toBeTruthy();
    expect((await repo.conversation.getThread()).persisted).toBe(false);

    const admitted = await repo.conversation.admitTurn(textPlan("m1", "Hypothesis: it is cached"));
    expect(admitted.turn.status).toBe("processing");
    const exported = await repo.exportAll();
    expect(exported.conversationTurns).toHaveLength(1);
    expect(exported.nodes.map((n) => n.id)).toContain("n1");
  });

  it("a database that never applied 0008 still exports (empty conversation sections)", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    for (const f of ["0001_init.sql", "0002_spatial_layout.sql", "0003_source_and_claim_attribution.sql", "0004_graph_revisions.sql", "0005_map_presentation.sql", "0006_attribution_corrections.sql", "0007_interchange.sql"]) apply(raw, f);
    const dump = await new SqlGraphRepository(wrap(raw)).exportAll();
    expect(dump.conversationThreads).toEqual([]);
    expect(dump.proposalSources).toEqual([]);
  });
});
