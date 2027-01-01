import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { describeMergedAnchor, formatClaimAttribution, SOURCE_ORIGIN_LABEL } from "../src/domain/attribution";
import { ValidationError } from "../src/domain/repository";
import { AgentaabGraphExtractor } from "../src/import/agentaabExtractor";
import { ExtractionInputSchema } from "../src/import/extractionContract";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import type { SqlDatabase, SqlStatement, SqlValue } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { parseImport } from "../worker/validation";
import { NodeSqliteDatabase } from "./nodeSqlite";
import { mergeConfirmed } from "./fixtures/confirmMerge";

const CANONICAL_MIXED_SAMPLE = [
  "# HBM Supply Research",
  "Me: Q: Will HBM supply remain constrained through 2027?",
  "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
  "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
  "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
  "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
  "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
].join("\n");

const AGENTAAB_CONFIG = {
  apiUrl: "https://api.agentaab.com/api",
  businessSlug: "exploration-graph",
  runtimeToken: "eu_rt_test_token",
};

const LEGACY_INPUT_KEYS = ["document", "domain_hint", "existing_graph", "source_kind", "source_name"];

let repo: SqlGraphRepository;
beforeEach(() => {
  repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-06T10:00:00.000Z") });
});

describe("A1: canonical mixed sample — structural import, selective/full accept, and Inspector", () => {
  it("distinguishes personal, external, quoted AI, unattributed blockquote, and unattributed lines with exact anchors", async () => {
    const proposal = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "mixed",
      name: "hbm-mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
      domain: "Semiconductors",
    });
    expect(proposal.sourceOrigin).toBe("mixed");

    const view = await repo.getProposal(proposal.id);
    const byLine = new Map(view.graph.nodes.map((n) => [n.provenance.anchor?.lineStart, n]));
    expect(view.graph.nodes).toHaveLength(6);

    // Pre-accept authorship, generationType, and approval invariants
    for (const n of view.graph.nodes) {
      expect(n.authorship).toBe("human");
      expect(n.provenance.generationType).toBe("import");
      expect(n.approvedByHuman).toBe(false);
      expect(n.approvedAt).toBeNull();
    }

    expect(byLine.get(2)).toMatchObject({
      type: "question",
      title: "Will HBM supply remain constrained through 2027?",
      claimAttribution: { origin: "personal", speaker: null },
      provenance: { anchor: { lineStart: 2, lineEnd: 2, quote: "Me: Q: Will HBM supply remain constrained through 2027?" } },
    });
    expect(byLine.get(3)).toMatchObject({
      type: "evidence",
      title: "CoWoS and HBM wafer starts are sold out through Q4 2027",
      claimAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" },
      provenance: {
        anchor: {
          lineStart: 3,
          lineEnd: 3,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
        },
      },
    });
    expect(byLine.get(4)).toMatchObject({
      type: "hypothesis",
      title: "Hyperscaler capex digestion could cause demand to be overestimated",
      claimAttribution: { origin: "personal", speaker: null },
      provenance: {
        anchor: {
          lineStart: 4,
          lineEnd: 4,
          quote: "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
        },
      },
    });
    expect(byLine.get(5)).toMatchObject({
      type: "opportunity",
      title: "Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
      claimAttribution: { origin: "ai", speaker: "Assistant" },
      provenance: {
        anchor: {
          lineStart: 5,
          lineEnd: 5,
          quote: "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
        },
      },
    });
    expect(byLine.get(6)).toMatchObject({
      type: "evidence",
      title: "Spot DRAM pricing reportedly softened in early channel checks",
      claimAttribution: { origin: "unknown", speaker: null },
      provenance: {
        anchor: {
          lineStart: 6,
          lineEnd: 6,
          quote: "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
        },
      },
    });
    expect(byLine.get(7)).toMatchObject({
      type: "question",
      title: "Compare HBM3e yield ramp across SK Hynix and Micron",
      claimAttribution: { origin: "unknown", speaker: null },
      provenance: {
        anchor: {
          lineStart: 7,
          lineEnd: 7,
          quote: "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
        },
      },
    });
    expect(byLine.get(7)?.frontier).not.toBeNull();

    // Selective accept: L2, L3, L5 first; L4, L6, L7 must remain draft
    const subset = [byLine.get(2)!.id, byLine.get(3)!.id, byLine.get(5)!.id];
    const partial = await repo.acceptProposal(proposal.id, subset);
    expect(partial.status).toBe("open");
    expect((await repo.getGraph()).nodes).toHaveLength(3);
    const remainingDrafts = (await repo.getProposal(proposal.id)).graph.nodes.filter((n) => n.proposalId === proposal.id);
    expect(remainingDrafts.map((n) => n.provenance.anchor?.lineStart).sort()).toEqual([4, 6, 7]);

    // Accept remaining nodes and reload from storage
    const finished = await repo.acceptProposal(proposal.id, remainingDrafts.map((n) => n.id));
    expect(finished.status).toBe("accepted");

    const acceptedGraph = await repo.getGraph();
    expect(acceptedGraph.nodes).toHaveLength(6);
    const acceptedByLine = new Map(acceptedGraph.nodes.map((n) => [n.provenance.anchor?.lineStart, n]));
    for (const line of [2, 3, 4, 5, 6, 7]) {
      const n = acceptedByLine.get(line)!;
      expect(n.authorship).toBe("human");
      expect(n.provenance.generationType).toBe("import");
      expect(n.approvedByHuman).toBe(true);
      expect(n.approvedAt).toBe("2026-12-06T10:00:00.000Z");
    }
    expect(acceptedByLine.get(3)?.claimAttribution).toMatchObject({ origin: "external", speaker: "Analyst (SemiAnalysis)" });
    expect(acceptedByLine.get(5)?.claimAttribution).toMatchObject({ origin: "ai", speaker: "Assistant" });
    expect(acceptedByLine.get(6)?.claimAttribution).toMatchObject({ origin: "unknown", speaker: null });

    // Inspector provenance presentation separates Perspective & Source origin from authorship/approval
    expect(formatClaimAttribution(acceptedByLine.get(3)!.claimAttribution)).toBe("External · Analyst (SemiAnalysis)");
    expect(formatClaimAttribution(acceptedByLine.get(4)!.claimAttribution)).toBe("My thinking");
    expect(formatClaimAttribution(acceptedByLine.get(5)!.claimAttribution)).toBe("AI suggestion · Assistant");
    expect(formatClaimAttribution(acceptedByLine.get(6)!.claimAttribution)).toBe("Unknown");
    expect(SOURCE_ORIGIN_LABEL.mixed).toBe("Mixed");
    expect(describeMergedAnchor(acceptedByLine.get(3)!)).toBeNull();
  });

  it("handles conflicting blockquote + personal prefix as unknown and respects whole-source inheritance conservatively", async () => {
    const conflictDoc = [
      "> Me: Hypothesis: Conflicting self-quote cue",
      "> Evidence: Bare quote inside personal note",
      "Hypothesis: Plain personal hypothesis",
    ].join("\n");
    const proposal = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "personal",
      name: "personal-note.md",
      content: conflictDoc,
    });
    const { graph } = await repo.getProposal(proposal.id);
    const byLine = new Map(graph.nodes.map((n) => [n.provenance.anchor?.lineStart, n]));
    expect(byLine.get(1)?.claimAttribution.origin).toBe("unknown");
    expect(byLine.get(2)?.claimAttribution.origin).toBe("unknown");
    expect(byLine.get(3)?.claimAttribution.origin).toBe("personal");
  });
});

describe("A2: canonical mixed sample — Agentaab updated & strict legacy contract fixtures", () => {
  it("runs updated-contract fixture sending source_origin, maps L2–L7 + ai_generated guard, and preserves distinction after accept", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const updatedResponse = {
      domain: "Semiconductors",
      nodes: [
        {
          key: "q1",
          type: "question",
          title: "Will HBM supply remain constrained through 2027?",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.95,
          lineStart: 2,
          lineEnd: 2,
          claimOrigin: "personal",
          claimSpeaker: null,
          claimEvidence: "Marked Me:",
          frontier: null,
        },
        {
          key: "e1",
          type: "evidence",
          title: "CoWoS and HBM wafer starts are sold out through Q4 2027",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.92,
          lineStart: 3,
          lineEnd: 3,
          claimOrigin: "external",
          claimSpeaker: "Analyst (SemiAnalysis)",
          claimEvidence: "Attributed analyst quote",
          frontier: null,
        },
        {
          key: "h1",
          type: "hypothesis",
          title: "Hyperscaler capex digestion could cause demand to be overestimated",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.9,
          lineStart: 4,
          lineEnd: 4,
          claimOrigin: "personal",
          claimSpeaker: null,
          claimEvidence: "Marked Me:",
          frontier: null,
        },
        {
          key: "o1",
          type: "opportunity",
          title: "Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.88,
          lineStart: 5,
          lineEnd: 5,
          claimOrigin: "ai",
          claimSpeaker: "Assistant",
          claimEvidence: "Quoted Assistant suggestion",
          frontier: null,
        },
        {
          key: "e2",
          type: "evidence",
          title: "Spot DRAM pricing reportedly softened in early channel checks",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.85,
          lineStart: 6,
          lineEnd: 6,
          claimOrigin: "unknown",
          claimSpeaker: null,
          claimEvidence: "Unattributed blockquote",
          frontier: null,
        },
        {
          key: "f1",
          type: "question",
          title: "Compare HBM3e yield ramp across SK Hynix and Micron",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.85,
          lineStart: 7,
          lineEnd: 7,
          claimOrigin: "unknown",
          claimSpeaker: null,
          claimEvidence: "Unattributed next step",
          frontier: { nextAction: "Pull quarterly yield disclosures", potential: "high", uncertainty: "medium" },
        },
        {
          key: "g1",
          type: "hypothesis",
          title: "Custom ASIC packaging could compete for CoWoS allocation",
          body: "",
          generationType: "ai_generated",
          confidence: 0.55,
          lineStart: null,
          lineEnd: null,
          // Deliberately try "personal" to verify sanitizeExtraction blocks mislabeling ai_generated as personal
          claimOrigin: "personal",
          claimSpeaker: null,
          claimEvidence: "Follow-up idea",
          frontier: null,
        },
      ],
      edges: [
        { source: "q1", target: "h1", type: "led_to", generationType: "ai_extracted" },
        { source: "h1", target: "e1", type: "contradicts", generationType: "ai_extracted" },
      ],
      mergeCandidates: [],
    };

    const fetchImpl = (async (url: URL, init?: RequestInit) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body: parsedBody });
      if (String(url).endsWith("/runtime-config")) {
        return Response.json({
          type: "prompt",
          interaction_mode: "completion",
          parameters: { input_schema: z.toJSONSchema(ExtractionInputSchema) },
          runtime: { completion_endpoint: "/api/app/exploration-graph/completion-messages" },
        });
      }
      const validated = ExtractionInputSchema.safeParse((parsedBody as { inputs?: unknown })?.inputs);
      if (!validated.success) return Response.json({ code: "invalid_input" }, { status: 400 });
      return Response.json({ id: "inv_mixed_v2", metadata: { model: "fixture-v2" }, data: { outputs: updatedResponse } });
    }) as typeof fetch;

    const proposal = await importSource(repo, new AgentaabGraphExtractor(AGENTAAB_CONFIG, fetchImpl), {
      kind: "markdown",
      origin: "mixed",
      name: "hbm-mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
      domain: "Semiconductors",
    });

    expect(calls).toHaveLength(2);
    expect((calls[1]!.body as { inputs: { source_origin: string } }).inputs.source_origin).toBe("mixed");

    const draftView = await repo.getProposal(proposal.id);
    expect(draftView.graph.nodes).toHaveLength(7);
    for (const n of draftView.graph.nodes) {
      expect(n.authorship).toBe("ai");
      expect(n.approvedByHuman).toBe(false);
    }

    await repo.acceptProposal(proposal.id);
    const accepted = await repo.getGraph();
    const byLine = new Map(accepted.nodes.map((n) => [n.provenance.anchor?.lineStart ?? 0, n]));

    // Every line L2–L7 matches expected attribution and exact rebuilt raw quote
    expect(byLine.get(2)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "personal", speaker: null },
      provenance: {
        generationType: "ai_extracted",
        anchor: { lineStart: 2, lineEnd: 2, quote: "Me: Q: Will HBM supply remain constrained through 2027?" },
      },
    });
    expect(byLine.get(3)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 3,
          lineEnd: 3,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
        },
      },
    });
    expect(byLine.get(4)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "personal", speaker: null },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 4,
          lineEnd: 4,
          quote: "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
        },
      },
    });
    expect(byLine.get(5)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "ai", speaker: "Assistant" },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 5,
          lineEnd: 5,
          quote: "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
        },
      },
    });
    expect(byLine.get(6)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "unknown", speaker: null },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 6,
          lineEnd: 6,
          quote: "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
        },
      },
    });
    expect(byLine.get(7)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "unknown", speaker: null },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 7,
          lineEnd: 7,
          quote: "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
        },
      },
    });
    // ai_generated node cannot be mislabeled as personal
    expect(byLine.get(0)).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "ai", speaker: null },
      provenance: { generationType: "ai_generated" },
    });
  });

  it("stays wire-compatible with a strict 5-key legacy capability (no extra keys, no retries, safe unknown/ai fallback)", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const legacyResponse = {
      domain: "Semiconductors",
      nodes: [
        { key: "e1", type: "evidence", title: "CoWoS sold out through Q4 2027", body: "", generationType: "ai_extracted", confidence: 0.9, lineStart: 3, lineEnd: 3, frontier: null },
        { key: "g1", type: "hypothesis", title: "Follow-up packaging check", body: "", generationType: "ai_generated", confidence: 0.5, lineStart: null, lineEnd: null, frontier: null },
      ],
      edges: [],
      mergeCandidates: [],
    };

    const fetchImpl = (async (url: URL, init?: RequestInit) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body: parsedBody });
      if (String(url).endsWith("/runtime-config")) {
        // Legacy published runtime-config omits input_schema / source_origin
        return Response.json({
          type: "prompt",
          interaction_mode: "completion",
          runtime: { completion_endpoint: "/api/app/exploration-graph/completion-messages" },
        });
      }
      // Strictly reject any unknown key outside the 5 legacy input keys
      const inputs = (parsedBody as { inputs?: Record<string, unknown> })?.inputs ?? {};
      const keys = Object.keys(inputs).sort();
      if (JSON.stringify(keys) !== JSON.stringify(LEGACY_INPUT_KEYS)) {
        return Response.json({ code: "additional_properties_not_allowed", keys }, { status: 422 });
      }
      return Response.json({ id: "inv_legacy", metadata: { model: "fixture-legacy" }, data: { outputs: legacyResponse } });
    }) as typeof fetch;

    const proposal = await importSource(repo, new AgentaabGraphExtractor(AGENTAAB_CONFIG, fetchImpl), {
      kind: "markdown",
      origin: "mixed",
      name: "hbm-mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
      domain: "Semiconductors",
    });

    // Exactly 1 runtime-config + 1 completion call (zero retries)
    expect(calls).toHaveLength(2);
    expect(Object.keys((calls[1]!.body as { inputs: Record<string, unknown> }).inputs).sort()).toEqual(LEGACY_INPUT_KEYS);

    await repo.acceptProposal(proposal.id);
    const accepted = await repo.getGraph();
    const extracted = accepted.nodes.find((n) => n.provenance.generationType === "ai_extracted")!;
    const generated = accepted.nodes.find((n) => n.provenance.generationType === "ai_generated")!;
    expect(extracted).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "unknown", speaker: null, evidence: null },
      provenance: {
        anchor: {
          lineStart: 3,
          lineEnd: 3,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
        },
      },
    });
    expect(generated).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "ai", speaker: null, evidence: null },
    });
  });

  it("preserves node and rebuilt anchor while degrading unrecognized claimOrigin (e.g. third_party) to unknown end-to-end", async () => {
    const unrecognizedResponse = {
      domain: "Semiconductors",
      nodes: [
        {
          key: "e1",
          type: "evidence",
          title: "CoWoS and HBM wafer starts are sold out through Q4 2027",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.92,
          lineStart: 3,
          lineEnd: 3,
          claimOrigin: "third_party",
          claimSpeaker: "Analyst (SemiAnalysis)",
          claimEvidence: "Model returned non-enum origin",
          frontier: null,
        },
      ],
      edges: [],
      mergeCandidates: [],
    };

    const fetchImpl = (async (url: URL) => {
      if (String(url).endsWith("/runtime-config")) {
        return Response.json({
          type: "prompt",
          interaction_mode: "completion",
          parameters: { input_schema: z.toJSONSchema(ExtractionInputSchema) },
          runtime: { completion_endpoint: "/api/app/exploration-graph/completion-messages" },
        });
      }
      return Response.json({ id: "inv_unrecognized", metadata: { model: "fixture-v2" }, data: { outputs: unrecognizedResponse } });
    }) as typeof fetch;

    const proposal = await importSource(repo, new AgentaabGraphExtractor(AGENTAAB_CONFIG, fetchImpl), {
      kind: "markdown",
      origin: "mixed",
      name: "hbm-mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
      domain: "Semiconductors",
    });

    await repo.acceptProposal(proposal.id);
    const accepted = await repo.getGraph();
    expect(accepted.nodes).toHaveLength(1);
    expect(accepted.nodes[0]).toMatchObject({
      authorship: "ai",
      approvedByHuman: true,
      claimAttribution: { origin: "unknown", speaker: "Analyst (SemiAnalysis)", evidence: "Model returned non-enum origin" },
      provenance: {
        generationType: "ai_extracted",
        anchor: {
          lineStart: 3,
          lineEnd: 3,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
        },
      },
    });
  });
});

describe("A3: legacy migration 0001+0002 -> 0003, explicit/unspecified origins, and export", () => {
  it("migrates legacy rows to unknown, preserves explicit personal/external and omitted-origin defaults, and exports all", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec("PRAGMA foreign_keys = ON");
    const migrationsDir = join(import.meta.dirname, "..", "migrations");
    rawDb.exec(readFileSync(join(migrationsDir, "0001_init.sql"), "utf8"));
    rawDb.exec(readFileSync(join(migrationsDir, "0002_spatial_layout.sql"), "utf8"));

    // Seed pre-0003 legacy source and node rows
    rawDb.prepare(
      `INSERT INTO sources (id, workspace_id, kind, name, content, created_at)
       VALUES ('legacy-src', 'default', 'markdown', 'old-notes.md', 'Q: Old question?', '2026-11-01T00:00:00.000Z')`,
    ).run();
    rawDb.prepare(
      `INSERT INTO nodes (id, workspace_id, proposal_id, type, title, body, status, domain, source_refs,
         authorship, generation_type, provenance, approved_by_human, approved_at, created_at, updated_at)
       VALUES ('legacy-node', 'default', NULL, 'question', 'Old question?', '', 'open', 'Legacy', '["legacy-src"]',
         'human', 'import', '{"generationType":"import","sourceId":"legacy-src"}', 1, '2026-11-01T00:00:00.000Z',
         '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    ).run();

    // Apply 0003 migration on top of live legacy rows
    rawDb.exec(readFileSync(join(migrationsDir, "0003_source_and_claim_attribution.sql"), "utf8"));
    // The repository writes the current schema (revisions, claim basis); the legacy rows above are what this test proves.
    rawDb.exec(readFileSync(join(migrationsDir, "0004_graph_revisions.sql"), "utf8"));
    rawDb.exec(readFileSync(join(migrationsDir, "0006_attribution_corrections.sql"), "utf8"));

    const adapter: SqlDatabase = {
      async all<T>(sql: string, params: SqlValue[] = []) {
        return rawDb.prepare(sql).all(...params) as T[];
      },
      async first<T>(sql: string, params: SqlValue[] = []) {
        return (rawDb.prepare(sql).get(...params) as T | undefined) ?? null;
      },
      async readBatch(statements: SqlStatement[]) {
        return statements.map((s) => ({ rows: rawDb.prepare(s.sql).all(...(s.params ?? [])) as unknown[], rowsRead: null }));
      },
      async readSnapshot(statements: SqlStatement[]) {
        return statements.map((s) => rawDb.prepare(s.sql).all(...(s.params ?? [])) as Array<Record<string, unknown>>);
      },
      async batch(statements: SqlStatement[]) {
        rawDb.exec("BEGIN");
        try {
          for (const s of statements) rawDb.prepare(s.sql).run(...(s.params ?? []));
          rawDb.exec("COMMIT");
        } catch (err) {
          rawDb.exec("ROLLBACK");
          throw err;
        }
      },
    };
    const migratedRepo = new SqlGraphRepository(adapter, { now: () => new Date("2026-12-06T10:00:00.000Z") });

    // Legacy rows MUST read as unknown (never personal)
    expect(await migratedRepo.getSource("legacy-src")).toMatchObject({ id: "legacy-src", origin: "unknown" });
    expect(await migratedRepo.getNode("legacy-node")).toMatchObject({
      id: "legacy-node",
      claimAttribution: { origin: "unknown", speaker: null, evidence: null },
    });

    // Import explicit personal, explicit external, and omitted origin (default unknown)
    const pPersonal = await importSource(migratedRepo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "personal",
      name: "my-note.md",
      content: "Hypothesis: Demand elasticity is underestimated",
    });
    const pExternal = await importSource(migratedRepo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "broker-report.md",
      content: "Evidence: Packaging capacity expands 35% in 2027",
    });
    const pUnspecified = await importSource(migratedRepo, new HeuristicExtractor(), {
      kind: "text",
      name: "unsorted.txt",
      content: "Q: What happens to margins?",
    });

    await migratedRepo.acceptProposal(pPersonal.id);
    await migratedRepo.acceptProposal(pExternal.id);
    await migratedRepo.acceptProposal(pUnspecified.id);

    const sources = await migratedRepo.listSources();
    const originByName = new Map(sources.map((s) => [s.name, s.origin]));
    expect(originByName.get("old-notes.md")).toBe("unknown");
    expect(originByName.get("my-note.md")).toBe("personal");
    expect(originByName.get("broker-report.md")).toBe("external");
    expect(originByName.get("unsorted.txt")).toBe("unknown");

    const exported = await migratedRepo.exportAll();
    expect(exported.version).toBe(1);
    expect(exported.sources.map((s) => [s.name, s.origin])).toEqual([
      ["old-notes.md", "unknown"],
      ["my-note.md", "personal"],
      ["broker-report.md", "external"],
      ["unsorted.txt", "unknown"],
    ]);
    const nodeByTitle = new Map(exported.nodes.map((n) => [n.title, n]));
    expect(nodeByTitle.get("Old question?")?.claimAttribution.origin).toBe("unknown");
    expect(nodeByTitle.get("Demand elasticity is underestimated")?.claimAttribution.origin).toBe("personal");
    expect(nodeByTitle.get("Packaging capacity expands 35% in 2027")?.claimAttribution.origin).toBe("external");
    expect(nodeByTitle.get("What happens to margins?")?.claimAttribution.origin).toBe("unknown");
  });
});

describe("A4: validation failure path and dual-anchor merge recovery (cross-source + same-source)", () => {
  it("rejects invalid import origin with ValidationError and defaults omitted origin to unknown", () => {
    expect(parseImport({ content: "Q: Test?" }).origin).toBe("unknown");
    expect(parseImport({ content: "Q: Test?", origin: "mixed" }).origin).toBe("mixed");
    expect(() => parseImport({ content: "Q: Test?", origin: "invalid_origin" })).toThrow(ValidationError);
  });

  it("preserves dual-side snapshots and attribution on cross-source merge (external into personal)", async () => {
    const pExt = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "semianalysis.md",
      content: "> Analyst (SemiAnalysis): Evidence: CoWoS supply remains tight through 2027",
    });
    const pPer = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "personal",
      name: "my-thesis.md",
      content: "Hypothesis: Supply tightness may ease if capex slows",
    });
    await repo.acceptProposal(pExt.id);
    await repo.acceptProposal(pPer.id);

    const beforeGraph = await repo.getGraph();
    const extNode = beforeGraph.nodes.find((n) => n.provenance.sourceId === pExt.sourceId)!;
    const perNode = beforeGraph.nodes.find((n) => n.provenance.sourceId === pPer.sourceId)!;

    await mergeConfirmed(repo, extNode.id, perNode.id);

    const reloaded = (await repo.getNode(perNode.id))!;
    expect(reloaded.claimAttribution).toMatchObject({ origin: "mixed", speaker: "Analyst (SemiAnalysis)" });
    expect(reloaded.sourceRefs.sort()).toEqual([pExt.sourceId, pPer.sourceId].sort());
    expect(reloaded.provenance.mergedCount).toBe(1);

    // Recover BOTH sides' original attribution, sourceId, line numbers, and quotes from persisted events
    const exported = await repo.exportAll();
    const mergedFromEvent = exported.events.find((e) => e.eventType === "merged" && e.entityId === extNode.id);
    const updatedIntoEvent = exported.events.find((e) => e.eventType === "updated" && e.entityId === perNode.id);

    expect(mergedFromEvent?.before).toMatchObject({
      id: extNode.id,
      claimAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" },
      provenance: {
        sourceId: pExt.sourceId,
        anchor: {
          lineStart: 1,
          lineEnd: 1,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS supply remains tight through 2027",
        },
      },
    });
    expect(updatedIntoEvent?.before).toMatchObject({
      id: perNode.id,
      claimAttribution: { origin: "personal", speaker: null },
      provenance: {
        sourceId: pPer.sourceId,
        anchor: {
          lineStart: 1,
          lineEnd: 1,
          quote: "Hypothesis: Supply tightness may ease if capex slows",
        },
      },
    });

    const notice = describeMergedAnchor(reloaded);
    expect(notice).toEqual({
      heading: "Primary source anchor",
      note: "Merged from 2 sources (2 claims) · quote shows surviving anchor only; original anchors preserved in event history.",
    });
  });

  it("disambiguates same-source distinct-anchor merge (L3 external into L6 unknown) even when sourceRefs deduplicates to 1", async () => {
    const proposal = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "mixed",
      name: "hbm-mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
    });
    await repo.acceptProposal(proposal.id);

    const graph = await repo.getGraph();
    const l3 = graph.nodes.find((n) => n.provenance.anchor?.lineStart === 3)!;
    const l6 = graph.nodes.find((n) => n.provenance.anchor?.lineStart === 6)!;
    expect(l3.claimAttribution).toMatchObject({ origin: "external", speaker: "Analyst (SemiAnalysis)" });
    expect(l6.claimAttribution).toMatchObject({ origin: "unknown", speaker: null });

    await mergeConfirmed(repo, l3.id, l6.id);

    // Reload persisted state
    const reloaded = (await repo.getNode(l6.id))!;
    expect(reloaded.sourceRefs).toEqual([proposal.sourceId]); // Deduplicated to length 1!
    expect(reloaded.provenance.mergedCount).toBe(1);
    expect(reloaded.claimAttribution).toMatchObject({
      origin: "mixed",
      speaker: "Analyst (SemiAnalysis)",
    });

    // Both L3 and L6 original attributions & anchors remain recoverable from persisted session_events
    const fromEvents = await repo.listEvents({ entityId: l3.id });
    const intoEvents = await repo.listEvents({ entityId: l6.id });
    const mergedEvent = fromEvents.find((e) => e.eventType === "merged");
    const updatedEvent = intoEvents.find((e) => e.eventType === "updated");

    expect(mergedEvent?.before).toMatchObject({
      claimAttribution: { origin: "external", speaker: "Analyst (SemiAnalysis)" },
      provenance: {
        sourceId: proposal.sourceId,
        anchor: {
          lineStart: 3,
          lineEnd: 3,
          quote: "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
        },
      },
    });
    expect(updatedEvent?.before).toMatchObject({
      claimAttribution: { origin: "unknown", speaker: null },
      provenance: {
        sourceId: proposal.sourceId,
        anchor: {
          lineStart: 6,
          lineEnd: 6,
          quote: "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
        },
      },
    });

    // Inspector MUST trigger Primary source anchor disambiguation despite sourceRefs.length === 1
    expect(formatClaimAttribution(reloaded.claimAttribution)).toBe("Mixed · Analyst (SemiAnalysis)");
    expect(describeMergedAnchor(reloaded)).toEqual({
      heading: "Primary source anchor",
      note: "Merged from 2 claims in this source · quote shows surviving anchor only; original anchors preserved in event history.",
    });
  });

  it("allows an unanchored unknown node to adopt attribution cleanly and prevents personal from silently absorbing unattributed same-source claims", async () => {
    // Unanchored unknown target adopts from's attribution without quote mismatch
    const { node: unanchoredUnknown } = await repo.createNode({
      type: "evidence",
      title: "Placeholder claim",
      claimAttribution: { origin: "unknown" },
    });
    const pExt = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "report.md",
      content: "> Analyst (SemiAnalysis): Evidence: CoWoS sold out",
    });
    await repo.acceptProposal(pExt.id);
    const ext = (await repo.getGraph()).nodes.find((n) => n.provenance.sourceId === pExt.sourceId)!;

    const adopted = await mergeConfirmed(repo, ext.id, unanchoredUnknown.id);
    expect(adopted.claimAttribution).toMatchObject({ origin: "external", speaker: "Analyst (SemiAnalysis)" });
    expect(adopted.provenance.anchor).toBeUndefined();

    // Same-source personal + unattributed unknown transitions to mixed
    const pMixed = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "mixed",
      name: "mixed.md",
      content: CANONICAL_MIXED_SAMPLE,
    });
    await repo.acceptProposal(pMixed.id);
    const nodes = (await repo.getGraph()).nodes.filter((n) => n.provenance.sourceId === pMixed.sourceId);
    const l4Personal = nodes.find((n) => n.provenance.anchor?.lineStart === 4)!;
    const l6Unknown = nodes.find((n) => n.provenance.anchor?.lineStart === 6)!;

    const mixedResult = await mergeConfirmed(repo, l6Unknown.id, l4Personal.id);
    expect(mixedResult.claimAttribution.origin).toBe("mixed");
    expect(mixedResult.provenance.mergedCount).toBe(1);
  });
});
