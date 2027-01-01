import { beforeEach, describe, expect, it } from "vitest";
import type { Extraction } from "../src/domain/types";
import type { GraphExtractor } from "../src/import/extraction";
import { sanitizeExtraction } from "../src/import/extraction";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { exploreNextLayer } from "../src/import/exploreNext";
import { importSource } from "../src/import/importSource";
import { similarity } from "../src/import/similarity";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { NodeSqliteDatabase } from "./nodeSqlite";

let repo: SqlGraphRepository;
beforeEach(() => {
  repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-10-30T10:00:00.000Z") });
});

const NOTES = `# Arbitrage
Q: Is the spread a real opportunity?
- Hypothesis: thin liquidity
  - Evidence: historical spread data widens at night
- Hypothesis: withdrawal latency
Conclusion: spread correlates with withdrawal suspension
Next: check three other exchanges
Some plain prose that should be ignored.`;

/** Stands in for an AI extractor: one extracted finding, one AI-generated frontier. */
class FakeAiExtractor implements GraphExtractor {
  readonly info = { capabilityId: "extract-exploration-graph", capabilityVersion: "1", model: "claude-test" };
  constructor(private readonly extra: Partial<Extraction> = {}) {}
  async extract(): Promise<Extraction> {
    return {
      domain: "Arbitrage",
      nodes: [
        {
          key: "f1",
          type: "finding",
          title: "Spread expands during withdrawal suspension",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.9,
          anchor: { lineStart: 6, lineEnd: 6, quote: "made up quote" },
          frontier: null,
        },
        {
          key: "h1",
          type: "hypothesis",
          title: "Inventory imbalance",
          body: "",
          generationType: "ai_generated",
          confidence: 0.5,
          anchor: null,
          frontier: { nextAction: "Compare across exchanges", potential: "high", uncertainty: "high" },
        },
      ],
      edges: [
        { sourceKey: "f1", targetKey: "h1", type: "led_to", generationType: "ai_generated" },
        { sourceKey: "f1", targetKey: "ghost", type: "led_to", generationType: "ai_generated" },
      ],
      mergeCandidates: [],
      extractor: { ...this.info, traceId: "msg_1" },
      ...this.extra,
    };
  }
}

describe("structural import (no AI)", () => {
  it("builds a nested reasoning map from labelled lines and keeps it human-authored", async () => {
    const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", name: "notes.md", content: NOTES });
    const { graph } = await repo.getProposal(proposal.id);
    const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title;

    expect(graph.nodes.map((n) => [n.type, n.title])).toEqual([
      ["question", "Is the spread a real opportunity?"],
      ["hypothesis", "thin liquidity"],
      ["evidence", "historical spread data widens at night"],
      ["hypothesis", "withdrawal latency"],
      ["finding", "spread correlates with withdrawal suspension"],
      ["question", "check three other exchanges"],
    ]);
    expect(graph.edges.map((e) => `${title(e.sourceId)} -${e.type}-> ${title(e.targetId)}`)).toContain(
      "thin liquidity -supports-> historical spread data widens at night",
    );
    expect(graph.nodes.every((n) => n.authorship === "human" && n.provenance.generationType === "import")).toBe(true);
    expect(graph.nodes[0]?.provenance.anchor).toEqual({ lineStart: 2, lineEnd: 2, quote: "Q: Is the spread a real opportunity?" });
    expect(graph.nodes.at(-1)?.frontier).toMatchObject({ nextAction: null, authorship: "human", generationType: "import" });
  });
});

describe("AI proposals", () => {
  it("keeps drafts out of the long-term graph until accepted, and acceptance never changes authorship", async () => {
    const proposal = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "chat.txt", content: NOTES });
    expect((await repo.getGraph()).nodes).toHaveLength(0);

    const { graph } = await repo.getProposal(proposal.id);
    expect(graph.edges).toHaveLength(1); // dangling edge dropped
    const finding = graph.nodes.find((n) => n.type === "finding")!;
    expect(finding.provenance.anchor?.quote).toBe("Conclusion: spread correlates with withdrawal suspension"); // rebuilt from source
    expect(finding.provenance).toMatchObject({ capabilityId: "extract-exploration-graph", model: "claude-test", traceId: "msg_1" });
    expect(finding.approvedByHuman).toBe(false);

    await repo.acceptProposal(proposal.id);
    const accepted = await repo.getGraph();
    expect(accepted.nodes).toHaveLength(2);
    const hypothesis = accepted.nodes.find((n) => n.type === "hypothesis")!;
    expect(hypothesis).toMatchObject({ authorship: "ai", approvedByHuman: true, approvedAt: "2026-10-30T10:00:00.000Z" });
    expect(hypothesis.frontier).toMatchObject({ authorship: "ai", generationType: "ai_generated", approvedByHuman: true });
    expect(accepted.edges[0]).toMatchObject({ authorship: "ai", approvedByHuman: true });
  });

  it("marks AI text edited by a human as mixed and keeps who changed what", async () => {
    const proposal = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "chat.txt", content: NOTES });
    const { graph } = await repo.getProposal(proposal.id);
    const hypothesis = graph.nodes.find((n) => n.type === "hypothesis")!;

    expect((await repo.updateNode(hypothesis.id, { type: "finding" })).authorship).toBe("ai");
    expect((await repo.updateNode(hypothesis.id, { title: "Inventory imbalance across venues" })).authorship).toBe("mixed");
    const revisions = await repo.listRevisions(hypothesis.id);
    expect(revisions.map((r) => [r.actorType, r.generationType])).toEqual([
      ["ai", "ai_generated"],
      ["human", "human"],
      ["human", "human"],
    ]);
    expect(revisions[2]?.previousRevisionId).toBe(revisions[1]?.id);
  });

  it("discarding removes the draft but keeps the source", async () => {
    const proposal = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "chat.txt", content: NOTES });
    await repo.discardProposal(proposal.id);
    expect((await repo.getProposal(proposal.id)).graph.nodes).toHaveLength(0);
    expect((await repo.getSource(proposal.sourceId)).name).toBe("chat.txt");
    await expect(repo.acceptProposal(proposal.id)).rejects.toThrow(/already discarded/);
  });

  it("supports selectively accepting a subset of draft nodes and keeps remaining drafts open", async () => {
    const proposal = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "chat.txt", content: NOTES });
    const { graph } = await repo.getProposal(proposal.id);
    const finding = graph.nodes.find((n) => n.type === "finding")!;
    const hypothesis = graph.nodes.find((n) => n.type === "hypothesis")!;

    const partial = await repo.acceptProposal(proposal.id, [finding.id]);
    expect(partial.status).toBe("open");
    expect((await repo.getGraph()).nodes.map((n) => n.id)).toEqual([finding.id]);
    expect((await repo.getGraph()).edges).toHaveLength(0); // hypothesis still draft

    const final = await repo.acceptProposal(proposal.id, [hypothesis.id]);
    expect(final.status).toBe("accepted");
    expect((await repo.getGraph()).nodes).toHaveLength(2);
    expect((await repo.getGraph()).edges).toHaveLength(1);
    expect((await repo.listSources()).map((s) => s.name)).toEqual(["chat.txt"]);
  });
});

describe("a document added to a node", () => {
  const source = { kind: "markdown" as const, name: "notes.md", content: NOTES };

  it("expands under the node, in its domain, as a draft until accepted", async () => {
    const { node: root } = await repo.createNode({ type: "question", title: "Where does the spread come from?", domain: "Trading" });
    const proposal = await importSource(repo, new HeuristicExtractor(), { ...source, attachToNodeId: root.id });
    expect(proposal).toMatchObject({ inputKind: "import", domain: "Trading" });
    expect((await repo.getGraph()).nodes).toHaveLength(1);

    await repo.acceptProposal(proposal.id);
    const graph = await repo.getGraph();
    const reached = new Set([root.id]);
    for (const id of reached) for (const e of graph.edges) if (e.sourceId === id) reached.add(e.targetId);
    expect(reached.size).toBe(7);
    // Nested items hang under their own parent, not directly under the node.
    const children = graph.edges.filter((e) => e.sourceId === root.id).map((e) => graph.nodes.find((n) => n.id === e.targetId)!.title);
    expect(children).toContain("Is the spread a real opportunity?");
    expect(children).not.toContain("thin liquidity");
  });

  it("attaches a group whose links form a cycle", async () => {
    const { node: root } = await repo.createNode({ type: "question", title: "Root" });
    const edges = [["f1", "h1"], ["h1", "f1"]].map(([sourceKey, targetKey]) => ({ sourceKey: sourceKey!, targetKey: targetKey!, type: "led_to" as const, generationType: "ai_generated" as const }));
    const proposal = await importSource(repo, new FakeAiExtractor({ edges }), { ...source, attachToNodeId: root.id });
    await repo.acceptProposal(proposal.id);
    expect((await repo.getGraph()).edges.filter((e) => e.sourceId === root.id)).toHaveLength(1);
  });

  it("refuses an unknown node and a pending suggestion", async () => {
    await expect(importSource(repo, new HeuristicExtractor(), { ...source, attachToNodeId: "nope" })).rejects.toThrow(/not found/);
    const pending = await importSource(repo, new HeuristicExtractor(), source);
    const draft = (await repo.getProposal(pending.id)).graph.nodes[0]!;
    await expect(importSource(repo, new HeuristicExtractor(), { ...source, attachToNodeId: draft.id })).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("exploreNextLayer", () => {
  it("creates an open draft proposal attached to an existing node without moving it", async () => {
    const { node: root } = await repo.createNode({
      type: "question",
      title: "AI 增长的真正瓶颈在哪里？",
      domain: "AI 产业",
      x: 200,
      y: 120,
    });
    const proposal = await exploreNextLayer(repo, root.id);
    const view = await repo.getProposal(proposal.id);

    const draftNodes = view.graph.nodes.filter((n) => n.proposalId === proposal.id);
    expect(draftNodes).toHaveLength(3);
    expect(draftNodes.every((n) => n.authorship === "ai" && !n.approvedByHuman)).toBe(true);
    // The map settles drafts through measured placement (#8); the server no longer guesses a spot.
    expect(draftNodes.every((n) => n.x === null && n.y === null)).toBe(true);
    expect(view.graph.edges.every((e) => e.sourceId === root.id)).toBe(true);
    expect(await repo.getNode(root.id)).toMatchObject({ x: 200, y: 120 });
  });
});

describe("multi-document merge", () => {
  it("proposes merging a new node into a similar existing one and re-points its edges", async () => {
    const { node: existing } = await repo.createNode({ type: "hypothesis", title: "USDC redemption latency", domain: "Arbitrage" });
    const doc = "Hypothesis: redemption latency of USDC\n  - Evidence: withdrawals paused for 3 hours";
    const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "text", name: "doc-b.md", content: doc });

    expect(proposal.mergeCandidates).toHaveLength(1);
    const candidate = proposal.mergeCandidates[0]!;
    expect(candidate.existingNodeId).toBe(existing.id);

    const view = await repo.resolveMergeCandidate(proposal.id, candidate.proposedNodeId, existing.id, "merge");
    expect(view.proposal.mergeCandidates).toEqual([]);
    expect(view.graph.edges[0]?.sourceId).toBe(existing.id);
    expect(view.graph.nodes.map((n) => n.title)).toContain("USDC redemption latency");

    await repo.acceptProposal(proposal.id);
    const graph = await repo.getGraph();
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes.find((n) => n.id === existing.id)?.sourceRefs).toEqual([proposal.sourceId]);
  });

  it("keep-separate dismisses only that candidate", async () => {
    const { node: existing } = await repo.createNode({ type: "hypothesis", title: "USDC redemption latency" });
    const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "text", name: "b", content: "Hypothesis: USDC redemption latency" });
    const c = proposal.mergeCandidates[0]!;
    const view = await repo.resolveMergeCandidate(proposal.id, c.proposedNodeId, existing.id, "keep");
    expect(view.proposal.mergeCandidates).toEqual([]);
    expect(view.graph.nodes).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("scores similar English and Chinese titles", () => {
    expect(similarity("Redemption delay of USDC", "USDC redemption delay")).toBeGreaterThan(0.8);
    expect(similarity("提现延迟导致价差", "提现延迟")).toBeGreaterThan(0.6);
    expect(similarity("Solver latency", "Agent memory")).toBe(0);
  });

  it("drops anchors that point outside the document", () => {
    const clean = sanitizeExtraction(
      {
        domain: "",
        nodes: [{ key: "a", type: "finding", title: "x", body: "", generationType: "ai_extracted", confidence: 3, anchor: { lineStart: 99, lineEnd: 99, quote: "" }, frontier: null }],
        edges: [],
        mergeCandidates: [{ key: "a", existingNodeId: "not-real", likelihood: 1, reason: "" }],
        extractor: { capabilityId: "x", capabilityVersion: "1" },
      },
      "one line",
      new Set(),
    );
    expect(clean.nodes[0]).toMatchObject({ anchor: null, confidence: 1 });
    expect(clean.mergeCandidates).toEqual([]);
  });
});

describe("no-op reimport", () => {
  it("produces status no_change with zero ops, zero new revisions, and reuses existing source content_hash", async () => {
    const p1 = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin: "personal", name: "notes.md", content: NOTES });
    expect(p1.status).toBe("open");
    await repo.acceptProposal(p1.id);

    const headBefore = await repo.getHead();
    const sourcesBefore = await repo.listSources();

    const p2 = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin: "personal", name: "notes-reimport.md", content: NOTES });
    expect(p2.status).toBe("no_change");
    expect(p2.sourceId).toBe(p1.sourceId);
    expect((await repo.getHead()).seq).toBe(headBefore.seq);
    expect((await repo.listSources()).length).toBe(sourcesBefore.length);

    // Also test with FakeAiExtractor (agentaab-style fixture)
    const ai1 = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "ai.txt", content: NOTES });
    await repo.acceptProposal(ai1.id);
    const headAfterAi = await repo.getHead();
    const ai2 = await importSource(repo, new FakeAiExtractor(), { kind: "text", name: "ai-repeat.txt", content: NOTES });
    expect(ai2.status).toBe("no_change");
    expect((await repo.getHead()).seq).toBe(headAfterAi.seq);
  });
});

describe("no-op reimport", () => {
  it.each([
    ["structural", () => new HeuristicExtractor()],
    ["AI fixture", () => new FakeAiExtractor()],
  ])("no-op reimport with the %s extractor adds no operations, revision or source", async (_label, extractor) => {
    const request = { kind: "markdown" as const, name: "notes.md", content: NOTES };
    const first = await importSource(repo, extractor(), request);
    await repo.acceptProposal(first.id);
    const head = (await repo.getHead()).seq;
    const sources = (await repo.listSources()).length;

    const again = await importSource(repo, extractor(), request);
    expect(again).toMatchObject({ status: "no_change", operationCount: 0 });
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.listSources()).toHaveLength(sources);
  });
});

