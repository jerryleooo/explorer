import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, (sqlite: DatabaseSync) => SqlDatabase]> = [
  ["NodeSqliteDatabase", (sqlite) => new NodeSqliteDatabase(sqlite)],
  ["D1SqlDatabase(d1Shim)", (sqlite) => new D1SqlDatabase(new D1Shim({ sqlite, skipMigrations: true }).asD1Database())],
];

describe.each(DRIVERS)("[%s] AC6: migration 0001-0003 seeded -> 0004 preserves all data and establishes labelled baseline", (_name, wrap) => {
  it("migrates live pre-0004 data without loss, synthesizes open draft ops with stable IDs, marks legacy resolved proposal unavailable, and exports all sections", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec("PRAGMA foreign_keys = ON");
    const migrationsDir = join(import.meta.dirname, "..", "migrations");
    rawDb.exec(readFileSync(join(migrationsDir, "0001_init.sql"), "utf8"));
    rawDb.exec(readFileSync(join(migrationsDir, "0002_spatial_layout.sql"), "utf8"));
    rawDb.exec(readFileSync(join(migrationsDir, "0003_source_and_claim_attribution.sql"), "utf8"));

    // Seed pre-0004 data: sources, accepted nodes, accepted edge, frontier, open proposal with drafts, accepted proposal, node_revisions, session_events
    rawDb.exec(`
      INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES
        ('src-1', 'default', 'markdown', 'personal', 'legacy-notes.md', 'Q: Legacy question?', '2026-11-01T00:00:00.000Z'),
        ('src-2', 'default', 'markdown', 'external', 'legacy-open.md', 'Evidence: Legacy draft evidence', '2026-11-02T00:00:00.000Z');

      INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, created_at, resolved_at) VALUES
        ('prop-accepted', 'default', 'src-1', 'accepted', 'Legacy', '{"capabilityId":"heuristic","capabilityVersion":"1"}', '[]', '2026-11-01T00:00:00.000Z', '2026-11-01T01:00:00.000Z'),
        ('prop-open', 'default', 'src-2', 'open', 'Legacy', '{"capabilityId":"heuristic","capabilityVersion":"1"}', '[]', '2026-11-02T00:00:00.000Z', NULL);

      INSERT INTO nodes (id, workspace_id, proposal_id, type, title, body, status, domain, source_refs, claim_origin,
        x, y, pinned, authorship, generation_type, provenance, approved_by_human, approved_at, created_at, updated_at) VALUES
        ('acc-q', 'default', NULL, 'question', 'Legacy question?', '', 'open', 'Legacy', '["src-1"]', 'personal',
          100, 100, 0, 'human', 'import', '{"generationType":"import","sourceId":"src-1"}', 1, '2026-11-01T01:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T01:00:00.000Z'),
        ('acc-h', 'default', NULL, 'hypothesis', 'Legacy hypothesis', '', 'open', 'Legacy', '["src-1"]', 'personal',
          300, 100, 0, 'human', 'import', '{"generationType":"import","sourceId":"src-1"}', 1, '2026-11-01T01:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T01:00:00.000Z'),
        ('draft-e', 'default', 'prop-open', 'evidence', 'Legacy draft evidence', '', 'open', 'Legacy', '["src-2"]', 'external',
          NULL, NULL, 0, 'human', 'import', '{"generationType":"import","sourceId":"src-2","anchor":{"lineStart":1,"lineEnd":1,"quote":"Evidence: Legacy draft evidence"}}', 0, NULL, '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z');

      INSERT INTO edges (id, workspace_id, proposal_id, source_node_id, target_node_id, type, metadata, authorship, generation_type, provenance, approved_by_human, approved_at, created_at) VALUES
        ('acc-edge', 'default', NULL, 'acc-q', 'acc-h', 'led_to', '{}', 'human', 'import', '{"generationType":"import"}', 1, '2026-11-01T01:00:00.000Z', '2026-11-01T00:00:00.000Z'),
        ('draft-edge', 'default', 'prop-open', 'draft-e', 'acc-h', 'supports', '{}', 'human', 'import', '{"generationType":"import"}', 0, NULL, '2026-11-02T00:00:00.000Z');

      INSERT INTO frontiers (node_id, workspace_id, potential, uncertainty, next_action, authorship, generation_type, approved_by_human, last_explored_at, created_at) VALUES
        ('acc-h', 'default', 'high', 'medium', 'Validate legacy hypothesis', 'human', 'human', 1, '2026-11-01T01:00:00.000Z', '2026-11-01T01:00:00.000Z');

      INSERT INTO node_revisions (id, workspace_id, node_id, previous_revision_id, content, actor_type, generation_type, provenance, session_id, created_at) VALUES
        ('nr-1', 'default', 'acc-q', NULL, '{"type":"question","title":"Legacy question?","body":"","status":"open","stopNote":null,"confidence":null,"domain":"Legacy"}', 'human', 'import', '{"generationType":"import"}', NULL, '2026-11-01T00:00:00.000Z');

      INSERT INTO session_events (id, workspace_id, session_id, actor_type, event_type, entity_type, entity_id, before, after, timestamp) VALUES
        ('ev-1', 'default', NULL, 'human', 'created', 'node', 'acc-q', NULL, '{"id":"acc-q"}', '2026-11-01T00:00:00.000Z');
    `);

    // Apply 0004 migration on top of live data
    rawDb.exec(readFileSync(join(migrationsDir, "0004_graph_revisions.sql"), "utf8"));
    // The repository reads the current schema (source details, claim basis); 0004's own effects are asserted below.
    rawDb.exec(readFileSync(join(migrationsDir, "0006_attribution_corrections.sql"), "utf8"));

    const repo = new SqlGraphRepository(wrap(rawDb), {
      now: () => new Date("2026-12-08T10:00:00.000Z"),
    });

    // Baseline seq 0 created lazily with historyComplete = false and explicit label
    const head = await repo.getHead();
    expect(head.seq).toBe(0);
    expect(head.revision.kind).toBe("baseline");
    expect(head.revision.historyComplete).toBe(false);
    expect(head.revision.label).toContain("earlier history is not reconstructable");

    // All existing accepted rows are preserved
    const graph = await repo.getGraph();
    expect(graph.nodes.map((n) => n.id).sort()).toEqual(["acc-h", "acc-q"]);
    expect(graph.edges.map((e) => e.id)).toEqual(["acc-edge"]);
    expect(graph.nodes.find((n) => n.id === "acc-h")?.frontier?.nextAction).toBe("Validate legacy hypothesis");

    // Legacy accepted proposal reports { available: false, reason: "pre_revision_input" }
    const legacyAcceptedDiff = await repo.getProposalDiff("prop-accepted");
    expect(legacyAcceptedDiff).toEqual({
      available: false,
      proposalId: "prop-accepted",
      reason: "pre_revision_input",
    });

    // Legacy open proposal synthesizes operations with the SAME stable draft IDs and stays reviewable
    const openView = await repo.getProposal("prop-open");
    expect(openView.proposal.baseRevisionSeq).toBe(0);
    expect(openView.operations).toHaveLength(2);
    expect(openView.operations.map((o) => o.op)).toEqual([
      { kind: "add_node", nodeId: "draft-e" },
      { kind: "add_edge", edgeId: "draft-edge" },
    ]);
    expect(openView.operations.every((o) => o.decision?.legacy === true)).toBe(true);
    expect(await repo.getProposalDiff("prop-open")).toMatchObject({ inputBaseKind: "migrated_baseline", historyComplete: false });

    // Accepting the legacy open proposal commits revision 1 preserving stable draft IDs
    const accepted = await repo.acceptProposal("prop-open");
    expect(accepted.status).toBe("accepted");
    const graphAfter = await repo.getGraph();
    expect(graphAfter.nodes.some((n) => n.id === "draft-e")).toBe(true);
    expect(graphAfter.edges.some((e) => e.id === "draft-edge")).toBe(true);

    // Baseline-based diff propagates historyComplete = false and explicit baseline label
    const fromBaseline = await repo.diffRevisions("baseline", "head");
    expect(fromBaseline.historyComplete).toBe(false);
    expect(fromBaseline.label).toContain("earlier history is not reconstructable");
    expect(fromBaseline.summary).toMatchObject({ nodesAdded: 1, edgesAdded: 1 });

    // Export preserves legacy sections AND adds all new 0004 sections
    const exported = await repo.exportAll();
    expect(exported.version).toBe(1);
    expect(exported.revisions).toHaveLength(1);
    expect(exported.events.some((e) => e.id === "ev-1")).toBe(true);
    expect(exported.graphRevisions).toHaveLength(2);
    expect(exported.revisionChanges.length).toBeGreaterThan(0);
    expect(exported.proposalOperations).toHaveLength(2);
    expect(exported.cursors).toEqual([{ name: "last_seen", revisionSeq: 0, updatedAt: "2026-12-08T10:00:00.000Z" }]);
  });
});
