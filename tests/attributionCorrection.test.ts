import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { STRUCTURAL_EVIDENCE, allowedClaimBasis, attributionViolation, originallyExtractedAs } from "../src/domain/attribution";
import { ConflictError, UnprocessableError, ValidationError, type GraphRepository } from "../src/domain/repository";
import { SOURCE_ORIGINS, type ExplorationNode, type Extraction, type SourceOrigin } from "../src/domain/types";
import type { GraphExtractor } from "../src/import/extraction";
import { HeuristicExtractor, deriveFromSourceOrigin, isQuotedLine } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import type { RetrievalPort } from "../src/retrieval/port";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";
import { decideConfirmed, mergeConfirmed } from "./fixtures/confirmMerge";

const app = createApp(async (_c, next) => next());

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");
const NOW = () => new Date("2026-12-09T10:00:00.000Z");

/** The canonical 7-line mixed sample of the attribution spec (§8, C2/C4). */
const MIXED = [
  "# HBM Supply Research",
  "Me: Q: Will HBM supply remain constrained through 2027?",
  "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
  "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
  "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
  "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
  "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
].join("\n");

type Options = ConstructorParameters<typeof SqlGraphRepository>[1];

const DRIVERS: Array<[string, () => { db: SqlDatabase }]> = [
  ["NodeSqliteDatabase", () => ({ db: new NodeSqliteDatabase() })],
  ["D1SqlDatabase(d1Shim)", () => ({ db: new D1SqlDatabase(new D1Shim().asD1Database()) })],
];

async function importAccepted(repo: GraphRepository & RetrievalPort, name: string, origin: SourceOrigin, content: string) {
  const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin, name, content });
  await repo.acceptProposal(proposal.id);
  const nodes = (await repo.getGraph()).nodes.filter((n) => n.provenance.sourceId === proposal.sourceId);
  return { proposal, sourceId: proposal.sourceId!, byLine: (line: number) => nodes.find((n) => n.provenance.anchor?.lineStart === line)! };
}

describe("claim basis is assigned by the writer", () => {
  it("marks heuristic lines by their cue and never trusts a basis from model output", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: NOW });
    const { byLine } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    expect([2, 3, 4, 5].map((l) => byLine(l).claimAttribution.basis)).toEqual(["content", "content", "content", "content"]);
    expect([6, 7].map((l) => byLine(l).claimAttribution.basis)).toEqual(["source", "source"]);

    const model: GraphExtractor = {
      info: { capabilityId: "fixture-model", capabilityVersion: "1" },
      async extract(): Promise<Extraction> {
        return {
          domain: "HBM",
          nodes: [
            // A model trying to claim the importer's marker is ignored.
            { key: "a", type: "evidence", title: "Model extracted claim", body: "", generationType: "ai_extracted", confidence: 0.5, anchor: null, claimAttribution: { origin: "external", speaker: null, evidence: "Inherited from external source" }, claimBasis: "source", frontier: null },
            { key: "b", type: "hypothesis", title: "Model generated idea", body: "", generationType: "ai_generated", confidence: 0.5, anchor: null, claimAttribution: { origin: "personal", speaker: null, evidence: null }, frontier: null },
          ],
          edges: [],
          mergeCandidates: [],
          extractor: { capabilityId: "fixture-model", capabilityVersion: "1" },
        };
      },
    };
    const proposal = await importSource(repo, model, { kind: "text", origin: "external", name: "model.txt", content: "anything" });
    await repo.acceptProposal(proposal.id);
    const nodes = (await repo.getGraph()).nodes.filter((n) => n.provenance.sourceId === proposal.sourceId);
    expect(nodes.find((n) => n.title === "Model extracted claim")!.claimAttribution.basis).toBe("model");
    const generated = nodes.find((n) => n.title === "Model generated idea")!.claimAttribution;
    expect(generated).toMatchObject({ origin: "ai", basis: "generated" });
  });

  it("only honours a basis consistent with who wrote the node", () => {
    expect(allowedClaimBasis("import", "source")).toBe("source");
    expect(allowedClaimBasis("ai_extracted", "source")).toBeUndefined();
    expect(allowedClaimBasis("ai_generated", "human")).toBeUndefined();
    expect(allowedClaimBasis("human", "source")).toBeUndefined();
  });

  it("stamps manual nodes human and merged nodes merge", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: NOW });
    const a = (await repo.createNode({ type: "hypothesis", title: "A" })).node;
    const b = (await repo.createNode({ type: "hypothesis", title: "B", claimAttribution: { origin: "external", speaker: "X" } })).node;
    expect(a.claimAttribution.basis).toBe("human");
    expect((await mergeConfirmed(repo, b.id, a.id)).claimAttribution).toMatchObject({ origin: "mixed", basis: "merge" });
  });
});

describe("C3: migration 0006 backfills claim_basis from provable writers only", () => {
  const seed = (db: DatabaseSync) => {
    for (const file of ["0001_init.sql", "0002_spatial_layout.sql", "0003_source_and_claim_attribution.sql", "0004_graph_revisions.sql"]) {
      db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
    }
    db.exec(`INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at)
             VALUES ('src', 'default', 'markdown', 'external', 'seed.md', 'x', '2026-11-01T00:00:00.000Z')`);
    const insert = (id: string, origin: string, evidence: string | null, authorship: string, provenance: object) =>
      db
        .prepare(
          `INSERT INTO nodes (id, workspace_id, type, title, body, status, domain, source_refs, claim_origin, claim_evidence, x, y, pinned,
             authorship, generation_type, provenance, approved_by_human, approved_at, created_at, updated_at)
           VALUES (?, 'default', 'evidence', ?, '', 'open', 'D', '["src"]', ?, ?, 0, 0, 0, ?, ?, ?, 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
        )
        .run(id, id, origin, evidence, authorship, (provenance as { generationType: string }).generationType, JSON.stringify(provenance));
    const imported = { generationType: "import", sourceId: "src", capabilityId: "structural-import", capabilityVersion: "1" };
    insert("s-personal", "personal", "Inherited from personal source", "human", imported);
    insert("s-external", "external", "Inherited from external source", "human", imported);
    insert("s-quoted", "external", "Quoted line in external source", "human", imported);
    insert("s-blockquote", "unknown", "Unattributed blockquote", "human", imported);
    insert("s-unknown", "unknown", null, "human", imported);
    // Rows older than capability stamps carry none and can only have come from the structural importer.
    insert("s-unstamped", "personal", "Inherited from personal source", "human", { generationType: "import", sourceId: "src" });
    // A typed patch may carry the same generationType and evidence, but it is not the structural writer.
    insert("typed-patch-same-fields", "external", "Inherited from external source", "human", { ...imported, capabilityId: "typed-patch" });
    insert("typed-patch-unknown", "unknown", null, "human", { ...imported, capabilityId: "typed-patch" });
    insert("model-same-string", "external", "Inherited from external source", "ai", { generationType: "ai_extracted", sourceId: "src" });
    insert("model-pre0003", "unknown", null, "ai", { generationType: "ai_extracted", sourceId: "src" });
    insert("manual-unknown", "unknown", null, "human", { generationType: "human" });
    insert("manual-personal", "personal", null, "human", { generationType: "human" });
    insert("merged", "external", "Inherited from external source", "human", { ...imported, mergedCount: 1 });
    insert("speaker-cue", "external", "external speaker prefix (Analyst)", "human", imported);
  };

  it("makes only structural rows `source`, keeps every other row legacy, and starts sources at seq 0", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    seed(db);
    db.exec(readFileSync(join(MIGRATIONS, "0006_attribution_corrections.sql"), "utf8"));
    const basis = Object.fromEntries((db.prepare(`SELECT id, claim_basis FROM nodes`).all() as Array<{ id: string; claim_basis: string }>).map((r) => [r.id, r.claim_basis]));
    expect(basis).toEqual({
      "s-personal": "source",
      "s-external": "source",
      "s-quoted": "source",
      "s-blockquote": "source",
      "s-unknown": "source",
      "s-unstamped": "source",
      "typed-patch-same-fields": "legacy",
      "typed-patch-unknown": "legacy",
      "model-same-string": "legacy",
      "model-pre0003": "legacy",
      "manual-unknown": "legacy",
      "manual-personal": "legacy",
      merged: "merge",
      "speaker-cue": "legacy",
    });
    expect(db.prepare(`SELECT metadata_seq FROM sources`).all()).toEqual([{ metadata_seq: 0 }]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM source_metadata_changes`).get()).toEqual({ n: 0 });
  });

  it("fails if the importer's evidence strings drift from the backfill", () => {
    const sql = readFileSync(join(MIGRATIONS, "0006_attribution_corrections.sql"), "utf8");
    for (const evidence of STRUCTURAL_EVIDENCE) expect(sql).toContain(`'${evidence}'`);
    const emitted = new Set<string | null>();
    for (const origin of SOURCE_ORIGINS) for (const quoted of [false, true]) emitted.add(deriveFromSourceOrigin(origin, quoted).evidence);
    emitted.delete(null);
    expect([...emitted].sort()).toEqual([...STRUCTURAL_EVIDENCE].sort());
  });
});

describe("shared line parsing", () => {
  it("treats a list-marked blockquote as quoted both at import and on reapply", () => {
    expect(isQuotedLine("> Evidence: x")).toBe(true);
    expect(isQuotedLine("- > Evidence: x")).toBe(true);
    expect(isQuotedLine("1. > Evidence: x")).toBe(true);
    expect(isQuotedLine("- Evidence: x")).toBe(false);
  });
});

describe.each(DRIVERS)("[%s] C4: PATCH source details and reapply", (_name, make) => {
  const setup = async (options: Options = {}) => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW, ...options });
    const sample = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    return { db, repo, ...sample };
  };

  it("dry-runs, applies with the dry run's expected state, and audits exactly what changed", async () => {
    const { repo, sourceId, byLine } = await setup();
    const headBefore = (await repo.getHead()).seq;
    const dry = await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true, dryRun: true });
    expect(dry.updatedNodeIds).toEqual([byLine(7).id]);
    expect(dry.skipped).toEqual({ content: 4, model: 0, generated: 0, human: 0, merge: 0, legacy: 0, unchanged: 1 });
    expect((await repo.getSource(sourceId)).origin).toBe("mixed");
    expect((await repo.getHead()).seq).toBe(headBefore);
    expect(await repo.listSourceHistory(sourceId)).toEqual([]);

    const done = await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true, reason: "My own notes", expected: dry.expected });
    expect(done.updatedNodeIds).toEqual(dry.updatedNodeIds);
    expect(done.source.origin).toBe("personal");
    expect((await repo.getSource(sourceId)).content).toBe(MIXED);

    const l7 = (await repo.getNode(byLine(7).id))!;
    expect(l7.claimAttribution).toEqual({
      origin: "personal",
      speaker: null,
      evidence: "Inherited from personal source; source reclassified by you",
      basis: "source",
    });
    // L6 is a blockquote in a non-external source: it re-derives to what it already is, so it is not written.
    expect((await repo.getNode(byLine(6).id))!).toEqual(byLine(6));
    for (const line of [2, 3, 4, 5]) expect(await repo.getNode(byLine(line).id)).toEqual(byLine(line));

    const history = await repo.listSourceHistory(sourceId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      seq: 1,
      reason: "My own notes",
      graphRevisionSeq: headBefore + 1,
      headAtWrite: headBefore,
      before: { origin: "mixed" },
      after: { origin: "personal" },
    });
    expect((await repo.getHead()).seq).toBe(headBefore + 1);
    const diff = await repo.diffRevisions(headBefore, headBefore + 1);
    expect(diff.entries.map((e) => e.entityId)).toEqual([byLine(7).id]);
    expect(JSON.stringify(diff.entries[0])).toContain("claimAttribution");
    const events = await repo.listEvents({ entityId: sourceId });
    expect(events.filter((e) => e.entityType === "source")).toHaveLength(1);
  });

  it("reads a list-marked blockquote as quoted when reclassifying", async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const { sourceId, byLine } = await importAccepted(repo, "report.md", "external", ["- > Evidence: Spot DRAM softened", "Evidence: Contract prices rose"].join("\n"));
    expect(byLine(1).claimAttribution.evidence).toBe("Quoted line in external source");
    const result = await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true });
    expect(result.updatedNodeIds.sort()).toEqual([byLine(1).id, byLine(2).id].sort());
    expect((await repo.getNode(byLine(1).id))!.claimAttribution).toMatchObject({ origin: "unknown", evidence: "Unattributed blockquote; source reclassified by you" });
    expect((await repo.getNode(byLine(2).id))!.claimAttribution).toMatchObject({ origin: "personal" });
  });

  it("writes metadata alone without a graph revision and keeps it across reload and in the export", async () => {
    const { db, repo, sourceId } = await setup();
    const head = (await repo.getHead()).seq;
    await repo.updateSource(sourceId, { author: "Analyst", publisher: "SemiAnalysis", originalUrl: "https://example.com/report", publishedAt: "2026-11" });
    expect((await repo.getHead()).seq).toBe(head);
    const [row] = await repo.listSourceHistory(sourceId);
    expect(row).toMatchObject({ seq: 1, graphRevisionSeq: null, headAtWrite: head });
    const reloaded = await new SqlGraphRepository(db, { now: NOW }).getSource(sourceId);
    expect(reloaded).toMatchObject({ author: "Analyst", publisher: "SemiAnalysis", originalUrl: "https://example.com/report", publishedAt: "2026-11", metadataSeq: 1 });
    const exported = await repo.exportAll();
    expect(exported.sources.find((s) => s.id === sourceId)).toMatchObject({ author: "Analyst", originalUrl: "https://example.com/report" });
    expect(exported.sourceMetadataChanges).toHaveLength(1);
    expect(exported.nodes.every((n) => n.claimAttribution.basis !== undefined)).toBe(true);
    // A request that changes nothing writes nothing.
    await repo.updateSource(sourceId, { author: "Analyst" });
    expect(await repo.listSourceHistory(sourceId)).toHaveLength(1);
  });

  it("returns STALE_HEAD with a fresh body when a node was corrected after the dry run", async () => {
    const { repo, sourceId, byLine } = await setup();
    const dry = await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true, dryRun: true });
    await repo.updateNode(byLine(7).id, { claimAttribution: { origin: "external", speaker: "Broker" } });
    const err = await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true, expected: dry.expected }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe("STALE_HEAD");
    expect(err.details.updatedNodeIds).toEqual([]);
    expect((await repo.getSource(sourceId)).origin).toBe("mixed");
    expect(await repo.listSourceHistory(sourceId)).toEqual([]);
  });

  it("checks the caller's expected state before treating a request as a no-op", async () => {
    const { repo, sourceId } = await setup();
    await repo.updateSource(sourceId, { author: "Someone Else" });
    const stale = await repo.updateSource(sourceId, { author: "Someone Else", expected: { metadataSeq: 0 } }).catch((e) => e);
    expect(stale).toBeInstanceOf(ConflictError);
    expect(stale.code).toBe("STALE_SOURCE");
    expect(stale.details.expected).toEqual({ metadataSeq: 1, headSeq: (await repo.getHead()).seq });
    // With the current state it is the no-op it always was.
    await repo.updateSource(sourceId, { author: "Someone Else", expected: { metadataSeq: 1 } });
    expect(await repo.listSourceHistory(sourceId)).toHaveLength(1);
  });

  it("lets exactly one of two racing metadata-only updates win", async () => {
    let race: (() => Promise<unknown>) | null = null;
    const { repo, sourceId } = await setup({
      beforeSourceCommit: async () => {
        const run = race;
        race = null;
        await run?.();
      },
    });
    race = () => repo.updateSource(sourceId, { author: "Second" });
    const err = await repo.updateSource(sourceId, { author: "First" }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe("STALE_SOURCE");
    expect((await repo.getSource(sourceId)).author).toBe("Second");
    expect(await repo.listSourceHistory(sourceId)).toHaveLength(1);

    const stale = await repo.updateSource(sourceId, { author: "Third", expected: { metadataSeq: 0 } }).catch((e) => e);
    expect(stale.code).toBe("STALE_SOURCE");
    expect((await repo.getSource(sourceId)).author).toBe("Second");
  });

  it("aborts the batch when a draft with source-basis nodes is accepted between a zero-node dry run and the write", async () => {
    let accept: (() => Promise<unknown>) | null = null;
    const { db } = make();
    const repo = new SqlGraphRepository(db, {
      now: NOW,
      beforeSourceCommit: async () => {
        const run = accept;
        accept = null;
        await run?.();
      },
    });
    await importAccepted(repo, "report.md", "mixed", "Evidence: Contract prices rose");
    // An open proposal from the same source whose structural draft nodes are not accepted yet.
    const pending = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin: "mixed", name: "report.md", content: "Q: Will prices keep rising?" });
    const dry = await repo.updateSource(pending.sourceId!, { origin: "external", reapplyToNodes: true, dryRun: true });
    expect(dry.updatedNodeIds).toEqual([]);

    // With the dry run's expected state: the graph moved, so it is rejected before any write.
    await repo.acceptProposal(pending.id);
    const stale = await repo.updateSource(pending.sourceId!, { origin: "external", reapplyToNodes: true, expected: dry.expected }).catch((e) => e);
    expect(stale.code).toBe("STALE_HEAD");
    expect(stale.details.updatedNodeIds).toHaveLength(1);
    expect((await repo.getSource(pending.sourceId!)).origin).toBe("mixed");

    // Without expected: the accept lands between the read and the write and the head barrier aborts the batch.
    const second = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin: "mixed", name: "other.md", content: "Q: Another question here?" });
    const dry2 = await repo.updateSource(second.sourceId!, { origin: "external", reapplyToNodes: true, dryRun: true });
    expect(dry2.updatedNodeIds).toEqual([]);
    accept = () => repo.acceptProposal(second.id);
    const raced = await repo.updateSource(second.sourceId!, { origin: "external", reapplyToNodes: true }).catch((e) => e);
    expect(raced).toBeInstanceOf(ConflictError);
    expect(raced.code).toBe("STALE_HEAD");
    expect((await repo.getSource(second.sourceId!)).origin).toBe("mixed");
    expect(await repo.listSourceHistory(second.sourceId!)).toEqual([]);

    // A retry re-derives the node that was accepted in between.
    const retry = await repo.updateSource(second.sourceId!, { origin: "external", reapplyToNodes: true });
    expect(retry.updatedNodeIds).toHaveLength(1);
  });

  it("rejects an unknown source and an unknown origin", async () => {
    const { repo, sourceId } = await setup();
    await expect(repo.updateSource("missing", { author: "x" })).rejects.toThrow(/not found/);
    await expect(repo.updateSource(sourceId, { origin: "bogus" as never })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("C4: HTTP validation and workspace isolation", () => {
  const harness = () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { now: NOW });
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(
        `http://localhost/api${path}`,
        { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    return { shim, repo, req };
  };

  it("accepts valid details and rejects bad input with 400, and a foreign workspace id with 404", async () => {
    const { shim, repo, req } = harness();
    const { sourceId } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const ok = await req("PATCH", `/sources/${sourceId}`, { author: "  Analyst ", publisher: "", originalUrl: "https://example.com/a", publishedAt: "2026-02-28" });
    expect(ok.status).toBe(200);
    expect(ok.body.source).toMatchObject({ author: "Analyst", publisher: null, metadataSeq: 1 });

    for (const bad of [
      { origin: "bogus" },
      { originalUrl: "javascript:alert(1)" },
      { originalUrl: "ftp://example.com/x" },
      { originalUrl: `https://example.com/${"a".repeat(2048)}` },
      { publishedAt: "2026-13-01" },
      { publishedAt: "2026-02-30" },
      { publishedAt: "yesterday" },
      { author: "a".repeat(201) },
      { reason: "r".repeat(281), author: "x" },
      {},
    ]) {
      expect((await req("PATCH", `/sources/${sourceId}`, bad)).status).toBe(400);
    }

    const other = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { now: NOW, workspaceId: "other" });
    const foreign = await importAccepted(other, "elsewhere.md", "external", "Evidence: elsewhere");
    expect((await req("PATCH", `/sources/${foreign.sourceId}`, { author: "x" })).status).toBe(404);
    expect((await req("GET", `/sources/${foreign.sourceId}/history`)).status).toBe(404);
    expect((await req("PATCH", "/sources/does-not-exist", { author: "x" })).status).toBe(404);

    const history = await req("GET", `/sources/${sourceId}/history`);
    expect(history.status).toBe(200);
    expect(history.body).toHaveLength(1);
  });

  it("returns the 409 body with a fresh preview", async () => {
    const { repo, req } = harness();
    const { sourceId } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    await req("PATCH", `/sources/${sourceId}`, { author: "A" });
    const stale = await req("PATCH", `/sources/${sourceId}`, { author: "B", expected: { metadataSeq: 0 } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "STALE_SOURCE", expected: { metadataSeq: 1 } });
  });
});

describe.each(DRIVERS)("[%s] C5: node attribution correction", (_name, make) => {
  const setup = async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const sample = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    return { db, repo, ...sample };
  };

  it("corrects L3 to personal with a reason, auditing before and after and leaving anchors alone", async () => {
    const { repo, sourceId, byLine } = await setup();
    const l3 = byLine(3);
    // The as-extracted evidence is an anchor row (#6); attach one to prove a correction never rewrites it.
    const attach = await repo.createPatchProposal({
      sourceId,
      operations: [{ kind: "attach_source", nodeId: l3.id, sourceId, anchor: { lineStart: 3, lineEnd: 3, quote: "Analyst quote" }, claimAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)", evidence: "as extracted" } }],
    });
    await repo.decideOperations(attach.proposal.id, { accept: "all", idempotencyKey: "attach-1" });
    const anchorsBefore = (await repo.exportAll()).sourceAnchors;
    expect(anchorsBefore.find((a) => a.nodeId === l3.id)?.claimAttribution).toMatchObject({ origin: "external", speaker: "Analyst (SemiAnalysis)" });
    const before = (await repo.getNode(l3.id))!;
    const head = (await repo.getHead()).seq;

    const corrected = await repo.updateNode(l3.id, {
      claimAttribution: { origin: "personal" },
      attributionReason: "I hold this view myself",
      expectedAttribution: { origin: before.claimAttribution.origin, speaker: before.claimAttribution.speaker },
    });
    expect(corrected.claimAttribution).toEqual({ origin: "personal", speaker: null, evidence: "Corrected by you: I hold this view myself", basis: "human" });
    expect({ a: corrected.authorship, g: corrected.provenance, h: corrected.approvedByHuman, t: corrected.title }).toEqual({
      a: before.authorship,
      g: before.provenance,
      h: before.approvedByHuman,
      t: before.title,
    });
    expect((await repo.exportAll()).sourceAnchors).toEqual(anchorsBefore);

    const revisions = await repo.listRevisions(l3.id);
    expect(revisions.at(-1)!.content.claimAttribution).toMatchObject({ origin: "personal", basis: "human" });
    const detail = await repo.getGraphRevision(head + 1);
    const change = detail.changes.find((c) => c.entityId === l3.id)!;
    expect((change.before as ExplorationNode).claimAttribution.origin).toBe("external");
    expect((change.after as ExplorationNode).claimAttribution.origin).toBe("personal");
  });

  it("writes nothing for a no-op and reports a stale correction with the current value", async () => {
    const { repo, byLine } = await setup();
    const l3 = byLine(3);
    const head = (await repo.getHead()).seq;
    await repo.updateNode(l3.id, { claimAttribution: { origin: l3.claimAttribution.origin, speaker: l3.claimAttribution.speaker } });
    expect((await repo.getHead()).seq).toBe(head);
    expect((await repo.getNode(l3.id))!.claimAttribution).toEqual(l3.claimAttribution);

    await repo.updateNode(l3.id, { claimAttribution: { origin: "mixed" } });
    const err = await repo.updateNode(l3.id, { claimAttribution: { origin: "personal" }, expectedAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" } }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe("STALE_ATTRIBUTION");
    expect(err.details.current).toMatchObject({ origin: "mixed" });
  });

  it("refuses to make an AI-generated claim personal on every path", async () => {
    const { db, repo } = await setup();
    const generated = await repo.createPatchProposal({
      operations: [{ opId: "gen", kind: "add_node", node: { id: "ai-node", type: "hypothesis", title: "AI invented idea", generationType: "ai_generated", claimAttribution: { origin: "ai" }, claimBasis: "generated" } }],
    });
    await repo.decideOperations(generated.proposal.id, { accept: "all", idempotencyKey: "gen-1" });
    const aiNode = (await repo.getNode("ai-node"))!;
    expect(aiNode.claimAttribution).toMatchObject({ origin: "ai", basis: "generated" });
    const head = (await repo.getHead()).seq;

    // Direct correction: 422 and nothing changes.
    const direct = await repo.updateNode("ai-node", { claimAttribution: { origin: "personal" } }).catch((e) => e);
    expect(direct).toBeInstanceOf(UnprocessableError);
    expect(direct.code).toBe("ATTRIBUTION_NOT_ALLOWED");
    expect((await repo.getNode("ai-node"))!.claimAttribution).toEqual(aiNode.claimAttribution);
    expect((await repo.getHead()).seq).toBe(head);
    // An AI-extracted node is a source-text fix and may be corrected to any origin.
    const extracted = await repo.createPatchProposal({
      operations: [{ kind: "add_node", node: { id: "ai-extracted", type: "evidence", title: "Extracted by a model", generationType: "ai_extracted", claimAttribution: { origin: "external" } } }],
    });
    await repo.decideOperations(extracted.proposal.id, { accept: "all", idempotencyKey: "ext-1" });
    expect((await repo.updateNode("ai-extracted", { claimAttribution: { origin: "personal" } })).claimAttribution.origin).toBe("personal");

    // Review: an update_node op and an add_node snapshot are rejected when they are created.
    const updateOp = await repo
      .createPatchProposal({ operations: [{ kind: "update_node", nodeId: "ai-node", set: { claimAttribution: { origin: "personal", speaker: null, evidence: null } } }] })
      .catch((e) => e);
    expect(updateOp).toBeInstanceOf(UnprocessableError);
    expect(JSON.stringify(updateOp.details)).toContain("ATTRIBUTION_NOT_ALLOWED");
    const addOp = await repo
      .createPatchProposal({ operations: [{ kind: "add_node", node: { type: "hypothesis", title: "Sneaky", generationType: "ai_generated", claimAttribution: { origin: "personal" } } }] })
      .catch((e) => e);
    expect(addOp).toBeInstanceOf(UnprocessableError);
    expect(addOp.code).toBe("ATTRIBUTION_NOT_ALLOWED");
    const attachOp = await repo
      .createPatchProposal({ operations: [{ kind: "attach_source", nodeId: "ai-node", sourceId: (await repo.listSources())[0]!.id, anchor: null, claimAttribution: { origin: "personal" } }] })
      .catch((e) => e);
    expect(attachOp).toBeInstanceOf(UnprocessableError);

    // An op edited during review to that value is rejected on edit.
    const draft = await repo.createPatchProposal({
      operations: [{ opId: "d1", kind: "add_node", node: { id: "ai-draft", type: "hypothesis", title: "Draft idea", generationType: "ai_generated", claimAttribution: { origin: "ai" } } }],
    });
    const edit = await repo.editOperation(draft.proposal.id, "d1", { node: { claimAttribution: { origin: "personal", speaker: null, evidence: null } } }).catch((e) => e);
    expect(edit).toBeInstanceOf(UnprocessableError);
    expect(edit.code).toBe("ATTRIBUTION_NOT_ALLOWED");

    // A seeded invalid draft is refused at commit, and the preview reports it.
    await db.batch([{ sql: `UPDATE nodes SET claim_origin = 'personal' WHERE id = 'ai-draft'`, params: [] }]);
    const refused = await repo.decideOperations(draft.proposal.id, { accept: "all", idempotencyKey: "seeded" }).catch((e) => e);
    expect(refused).toBeInstanceOf(UnprocessableError);
    expect(JSON.stringify(refused.details)).toContain("ATTRIBUTION_NOT_ALLOWED");
    expect((await repo.getGraph()).nodes.some((n) => n.id === "ai-draft")).toBe(false);
    expect(attributionViolation("ai_generated", { origin: "personal" })).not.toBeNull();
    expect(attributionViolation("ai_extracted", { origin: "personal" })).toBeNull();
  });

  it("does not let a reviewed patch pose as a human correction", async () => {
    const { repo, byLine } = await setup();
    const l3 = byLine(3);
    const patch = await repo.createPatchProposal({
      operations: [{ kind: "update_node", nodeId: l3.id, set: { claimAttribution: { origin: "personal", speaker: null, evidence: "patched", basis: "human" } } }],
    });
    await repo.decideOperations(patch.proposal.id, { accept: "all", idempotencyKey: "patch-1" });
    const after = (await repo.getNode(l3.id))!.claimAttribution;
    expect(after.origin).toBe("personal");
    expect(after.basis).toBeUndefined();
  });
});

describe("C5 over HTTP", () => {
  it("maps the correction errors to 400, 409 and 422", async () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { now: NOW });
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`http://localhost/api${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, env);
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const { byLine } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const l3 = byLine(3);
    expect((await req("PATCH", `/nodes/${l3.id}`, { claimAttribution: { origin: "bogus" } })).status).toBe(400);
    expect((await req("PATCH", `/nodes/${l3.id}`, { claimAttribution: { origin: "personal" }, attributionReason: "r".repeat(281) })).status).toBe(400);
    const ok = await req("PATCH", `/nodes/${l3.id}`, { claimAttribution: { origin: "personal" }, attributionReason: "mine", expectedAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" } });
    expect(ok.status).toBe(200);
    expect(ok.body.claimAttribution).toMatchObject({ origin: "personal", basis: "human", evidence: "Corrected by you: mine" });
    const stale = await req("PATCH", `/nodes/${l3.id}`, { claimAttribution: { origin: "external" }, expectedAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" } });
    expect(stale).toMatchObject({ status: 409, body: { code: "STALE_ATTRIBUTION" } });

    const generated = await repo.createPatchProposal({ operations: [{ kind: "add_node", node: { id: "ai-node", type: "hypothesis", title: "AI invented", generationType: "ai_generated", claimAttribution: { origin: "ai" } } }] });
    await repo.decideOperations(generated.proposal.id, { accept: "all", idempotencyKey: "g" });
    const refused = await req("PATCH", "/nodes/ai-node", { claimAttribution: { origin: "personal" } });
    expect(refused).toMatchObject({ status: 422, body: { code: "ATTRIBUTION_NOT_ALLOWED" } });

    const viaPatches = await req("POST", "/patches", {
      idempotencyKey: "http-update",
      operations: [{ kind: "update_node", nodeId: "ai-node", set: { claimAttribution: { origin: "personal" } } }],
    });
    expect(viaPatches.status).toBe(422);
  });
});

describe.each(DRIVERS)("[%s] C6a boundaries", (_name, make) => {
  it("stamps head_at_write with the head the write landed on, so a fixed snapshot never shows a later correction", async () => {
    let race: (() => Promise<unknown>) | null = null;
    const { db } = make();
    const repo = new SqlGraphRepository(db, {
      now: NOW,
      beforeSourceCommit: async () => {
        const run = race;
        race = null;
        await run?.();
      },
    });
    const { sourceId } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const r = (await repo.getHead()).seq;
    // r + 1 commits after the request read the head but before its batch.
    race = () => repo.createNode({ type: "question", title: "Lands first" });
    await repo.updateSource(sourceId, { author: "Late author" });
    expect((await repo.getHead()).seq).toBe(r + 1);
    const [row] = await repo.listSourceHistory(sourceId);
    expect(row).toMatchObject({ graphRevisionSeq: null, headAtWrite: r + 1 });
    const authorAt = async (revision: number) => ((await repo.getSourceMetadataAt({ revision })).sources.find((s) => s.id === sourceId) as { author: string | null }).author;
    expect(await authorAt(r + 1)).toBeNull();
    expect(await authorAt(r)).toBeNull();
    await repo.createNode({ type: "question", title: "Moves head again" });
    expect(await authorAt(r + 2)).toBe("Late author");
  });

  it("rejects a cutoff whose correction was committed with a later revision", async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const { sourceId } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const r = (await repo.getHead()).seq;
    // The reapply commits r + 1 together with the correction, so its head_at_write is r.
    await repo.updateSource(sourceId, { origin: "personal", reapplyToNodes: true });
    const [row] = await repo.listSourceHistory(sourceId);
    expect(row).toMatchObject({ headAtWrite: r, graphRevisionSeq: r + 1 });
    await expect(repo.getSourceMetadataAt({ revision: r, sourceMetadataCutoff: { [sourceId]: 1 } })).rejects.toBeInstanceOf(ValidationError);
    const ok = await repo.getSourceMetadataAt({ revision: r + 1, sourceMetadataCutoff: { [sourceId]: 1 } });
    expect(ok.sources.find((s) => s.id === sourceId)!.origin).toBe("personal");
    expect((await repo.getSourceMetadataAt({ revision: r })).sources.find((s) => s.id === sourceId)!.origin).toBe("mixed");
  });
});

describe.each(DRIVERS)("[%s] C5: merging never makes an AI-generated survivor personal", (_name, make) => {
  const seedLegacySurvivor = async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const created = await repo.createPatchProposal({
      operations: [{ kind: "add_node", node: { id: "ai-survivor", type: "hypothesis", title: "AI invented idea", generationType: "ai_generated", claimAttribution: { origin: "ai" } } }],
    });
    await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: "seed" });
    // A pre-0003 style row: origin unknown, no source and no anchor.
    await db.batch([{ sql: `UPDATE nodes SET claim_origin = 'unknown', source_refs = '[]', provenance = '{"generationType":"ai_generated"}' WHERE id = 'ai-survivor'`, params: [] }]);
    const mine = (await repo.createNode({ type: "hypothesis", title: "My own view" })).node;
    return { repo, mine, head: (await repo.getHead()).seq };
  };

  it("refuses the manual merge and writes nothing", async () => {
    const { repo, mine, head } = await seedLegacySurvivor();
    const err = await repo.mergeNodes(mine.id, "ai-survivor").catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableError);
    expect(err.code).toBe("ATTRIBUTION_NOT_ALLOWED");
    expect((await repo.getHead()).seq).toBe(head);
    expect((await repo.getNode("ai-survivor"))!.claimAttribution.origin).toBe("unknown");
    expect(await repo.getNode(mine.id)).not.toBeNull();
  });

  it("judges a merge on the state earlier ops of the same patch leave, in preview and at commit", async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const seeded = await repo.createPatchProposal({
      operations: [{ kind: "add_node", node: { id: "ai-survivor", type: "hypothesis", title: "AI invented idea", generationType: "ai_generated", claimAttribution: { origin: "ai" } } }],
    });
    await repo.decideOperations(seeded.proposal.id, { accept: "all", idempotencyKey: "seed" });
    const other = (await repo.createNode({ type: "hypothesis", title: "A broker view", claimAttribution: { origin: "external", speaker: "Broker" } })).node;
    // Valid when created: the survivor is AI, so personal + AI merges to mixed.
    const patch = await repo.createPatchProposal({
      operations: [
        { opId: "correct", kind: "update_node", nodeId: other.id, set: { claimAttribution: { origin: "personal", speaker: null, evidence: null } } },
        { opId: "merge", kind: "merge_nodes", fromId: other.id, intoId: "ai-survivor", dependsOn: ["correct"] },
      ],
    });
    // The survivor is later found to be an old row with no source, which makes the merged origin follow the other node.
    await db.batch([{ sql: `UPDATE nodes SET claim_origin = 'unknown', source_refs = '[]', provenance = '{"generationType":"ai_generated"}' WHERE id = 'ai-survivor'`, params: [] }]);
    const head = (await repo.getHead()).seq;

    const preview = await repo.getProposalDiff(patch.proposal.id);
    expect(preview.available && preview.pending?.blocked?.map((b) => b.opId)).toEqual(["merge"]);
    const refused = await repo.decideOperations(patch.proposal.id, { accept: "all", idempotencyKey: "seq-merge" }).catch((e) => e);
    expect(refused).toBeInstanceOf(UnprocessableError);
    expect(refused.code).toBe("ATTRIBUTION_NOT_ALLOWED");
    expect((await repo.getHead()).seq).toBe(head);
    expect((await repo.getNode("ai-survivor"))!.claimAttribution.origin).toBe("unknown");
    expect((await repo.getNode(other.id))!.claimAttribution.origin).toBe("external");
  });

  it("accepts a batch that first corrects a personal node to external and then merges it into an AI survivor", async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const seeded = await repo.createPatchProposal({
      operations: [{ kind: "add_node", node: { id: "ai-survivor", type: "hypothesis", title: "AI invented idea", generationType: "ai_generated", claimAttribution: { origin: "ai" } } }],
    });
    await repo.decideOperations(seeded.proposal.id, { accept: "all", idempotencyKey: "seed" });
    const mine = (await repo.createNode({ type: "hypothesis", title: "Mislabelled personal", claimAttribution: { origin: "personal" } })).node;
    // Judged on the initial state this merge would be personal into AI; after the correction it is not.
    const patch = await repo.createPatchProposal({
      operations: [
        { opId: "correct", kind: "update_node", nodeId: mine.id, set: { claimAttribution: { origin: "external", speaker: "Broker", evidence: null } } },
        { opId: "merge", kind: "merge_nodes", fromId: mine.id, intoId: "ai-survivor", dependsOn: ["correct"] },
      ],
    });
    expect(patch.proposal.status).toBe("open");
    await decideConfirmed(repo, patch.proposal.id, { accept: "all", idempotencyKey: "reverse-legal" });
    const survivor = (await repo.getNode("ai-survivor"))!;
    expect(survivor.claimAttribution.origin).not.toBe("personal");
    expect(await repo.getNode(mine.id)).toBeNull();
  });

  it("refuses a merge_nodes op when it is created, so preview and commit agree", async () => {
    const { repo, mine, head } = await seedLegacySurvivor();
    const err = await repo.createPatchProposal({ operations: [{ kind: "merge_nodes", fromId: mine.id, intoId: "ai-survivor" }] }).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableError);
    expect(JSON.stringify(err.details)).toContain("ATTRIBUTION_NOT_ALLOWED");
    expect((await repo.getHead()).seq).toBe(head);
  });
});

describe.each(DRIVERS)("[%s] C6a: source details at a revision", (_name, make) => {
  it("keeps fixed revisions stable, includes live corrections, and replays a live export from its cutoff", async () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const { sourceId } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const r = (await repo.getHead()).seq;
    const originAt = async (input: Parameters<GraphRepository["getSourceMetadataAt"]>[0]) =>
      (await repo.getSourceMetadataAt(input)).sources.find((s) => s.id === sourceId)!.origin;

    expect(await originAt({ revision: r })).toBe("mixed");
    await repo.updateSource(sourceId, { origin: "personal" });
    expect(await originAt({ revision: r })).toBe("mixed");
    const live1 = await repo.getSourceMetadataAt();
    expect(live1).toMatchObject({ mode: "live", revision: r, sourceMetadataCutoff: { [sourceId]: 1 } });
    expect(live1.sources.find((s) => s.id === sourceId)!.origin).toBe("personal");

    await repo.updateSource(sourceId, { origin: "external" });
    expect(await originAt({ revision: r })).toBe("mixed");
    expect(await repo.createNode({ type: "question", title: "Moves the head" })).toBeTruthy();
    expect((await repo.getHead()).seq).toBe(r + 1);
    expect(await originAt({ revision: r })).toBe("mixed");
    expect(await originAt({ revision: r + 1 })).toBe("external");
    expect((await repo.getSourceMetadataAt({ revision: r + 1 })).mode).toBe("fixed");

    // Replaying the first live export after the second correction returns it byte for byte.
    const replay = await repo.getSourceMetadataAt({ revision: live1.revision, sourceMetadataCutoff: live1.sourceMetadataCutoff });
    expect(JSON.stringify(replay)).toBe(JSON.stringify(live1));

    await expect(repo.getSourceMetadataAt({ revision: r, sourceMetadataCutoff: { [sourceId]: 9 } })).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.getSourceMetadataAt({ revision: r, sourceMetadataCutoff: { nope: 1 } })).rejects.toBeInstanceOf(ValidationError);
    // The second correction was written after revision r + 1 moved head, so r cannot include it.
    await repo.updateSource(sourceId, { origin: "unknown" });
    await expect(repo.getSourceMetadataAt({ revision: r, sourceMetadataCutoff: { [sourceId]: 3 } })).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.getSourceMetadataAt({ revision: 99 })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("originallyExtractedAs", () => {
  it("reads the value before the first human correction, and nothing for an uncorrected node", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: NOW });
    const { byLine } = await importAccepted(repo, "hbm-mixed.md", "mixed", MIXED);
    const l3 = byLine(3);
    expect(originallyExtractedAs(await repo.listEvents({ entityId: l3.id }))).toBeNull();
    await repo.updateNode(l3.id, { claimAttribution: { origin: "personal" } });
    await repo.updateNode(l3.id, { claimAttribution: { origin: "mixed" } });
    expect(originallyExtractedAs(await repo.listEvents({ entityId: l3.id }))).toMatchObject({ origin: "external", speaker: "Analyst (SemiAnalysis)" });
  });
});
