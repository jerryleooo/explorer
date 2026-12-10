import { beforeAll, describe, expect, it } from "vitest";
import type { Extraction } from "../src/domain/types";
import type { ExtractionInput, GraphExtractor } from "../src/import/extraction";
import { exploreNextLayer } from "../src/import/exploreNext";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { openFixtureCopy } from "./fixtures/retrievalDb";
import type { RetrievalFixture } from "./fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "./nodeSqlite";

let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let repo: SqlGraphRepository;

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  repo = new SqlGraphRepository(db, { workspaceId: "default" });
}, 120_000);

class SpyExtractor implements GraphExtractor {
  readonly info = { capabilityId: "spy", capabilityVersion: "1" };
  seen: ExtractionInput | null = null;
  constructor(private readonly tweak?: (e: Extraction) => Extraction) {}
  async extract(input: ExtractionInput): Promise<Extraction> {
    this.seen = input;
    const e = await new HeuristicExtractor().extract(input);
    return this.tweak ? this.tweak(e) : e;
  }
}

describe("AC3 import integration (§10.3)", () => {
  it("shows the model a bounded selection that includes the distant node, not the first 400", async () => {
    const spy = new SpyExtractor();
    await importSource(repo, spy, { kind: "markdown", origin: "personal", name: "meeting.md", content: "Q: Why does the withdrawal delay arbitrage spread persist?\nQ: 提现延迟导致的跨所价差是怎么回事？" });
    const ids = spy.seen!.existing.map((n) => n.id);
    expect(ids).toContain(fx.ids["en-distant-target"]);
    expect(ids).toContain(fx.ids["zh-distant-target"]);
    expect(ids.length).toBeLessThanOrEqual(120);
    expect(ids.length).toBeLessThan(400);
  });

  it("proposes merge candidates only among searched nodes, deterministically, and the model's IDs only from the selection", async () => {
    const spy = new SpyExtractor((e) => ({
      ...e,
      mergeCandidates: [...e.mergeCandidates, ...(e.nodes[0] ? [{ key: e.nodes[0].key, existingNodeId: "never-sent-to-the-model", likelihood: 0.99, reason: "hallucinated" }] : [])],
    }));
    const title = (await repo.getNode(fx.ids["en-distant-target"]!))!.title;
    const proposal = await importSource(repo, spy, { kind: "markdown", origin: "personal", name: "dup.md", content: `Q: ${title}` });
    const targets = proposal.mergeCandidates.map((m) => m.existingNodeId);
    expect(targets).toContain(fx.ids["en-distant-target"]);
    expect(targets).not.toContain("never-sent-to-the-model");
    expect(proposal.extractor.mergeCandidates).toBeUndefined();
    const again = await importSource(repo, new SpyExtractor(), { kind: "markdown", origin: "personal", name: "dup2.md", content: `Q: ${title}` });
    expect(again.mergeCandidates.map((m) => m.existingNodeId)).toEqual(proposal.mergeCandidates.filter((m) => m.existingNodeId !== "never-sent-to-the-model").map((m) => m.existingNodeId));
  });

  it("AI-off structural import succeeds without an index and records mergeCandidates: 'unavailable'", async () => {
    await db.batch([{ sql: `UPDATE graph_search_index_state SET status = 'building', lease_owner = 'someone', lease_expires_at = '2999-01-01T00:00:00.000Z' WHERE workspace_id = ?`, params: ["default"] }]);
    try {
      const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin: "personal", name: "plain.md", content: "Q: A question about something new", extractorChoice: "structural" });
      expect(proposal.extractor.mergeCandidates).toBe("unavailable");
      expect(proposal.id).toBeTruthy();
      // An AI import is refused with a retryable error instead of running on a partial index.
      await expect(importSource(repo, new SpyExtractor(), { kind: "markdown", origin: "personal", name: "ai.md", content: "Q: Another question", extractorChoice: "ai" })).rejects.toMatchObject({ code: "SEARCH_INDEX_UNAVAILABLE" });
    } finally {
      await db.batch([{ sql: `UPDATE graph_search_index_state SET status = 'ready', lease_owner = NULL, lease_expires_at = NULL WHERE workspace_id = ?`, params: ["default"] }]);
    }
  });

  it("explore-next reads the neighbourhood, not the whole graph", async () => {
    const spy = new SpyExtractor((e) => ({
      ...e,
      nodes: [{ key: "n1", type: "hypothesis", title: "A follow-up idea", body: "", generationType: "ai_generated", confidence: 0.5, anchor: null, claimAttribution: null, frontier: null }],
    }) as never);
    const proposal = await exploreNextLayer(repo, "t00-c05", spy, { useAi: true });
    expect(proposal.id).toBeTruthy();
    const ids = spy.seen!.existing.map((n) => n.id);
    expect(ids).toContain("t00-c05");
    expect(ids.length).toBeLessThanOrEqual(60);
  });
});
