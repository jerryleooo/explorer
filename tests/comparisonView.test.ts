import { describe, expect, it } from "vitest";
import { emptyDiffSummary } from "../src/domain/diff";
import { assembleInputComparison } from "../src/domain/comparisonView";
import { buildDiffView } from "../src/domain/diffView";
import { groupChanges, visibilityPartition } from "../src/domain/diffRegions";
import { historyMode, parseViewState, serializeViewState } from "../src/domain/viewState";
import type { Graph, ProposalDiff } from "../src/domain/types";

const empty = emptyDiffSummary();
const graph = (ids: string[]): Graph => ({
  nodes: ids.map((id) => ({
    id,
    proposalId: null,
    type: "question",
    title: id,
    body: "",
    status: "open",
    stopNote: null,
    confidence: null,
    domain: "General",
    sourceRefs: [],
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 0,
    y: 0,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    frontier: null,
    authorship: "human",
    provenance: { generationType: "human" },
    approvedByHuman: true,
    approvedAt: null,
  })),
  edges: [],
});

describe("AC1: comparison assembler", () => {
  it("uses the recorded input base as Before and does not invent entries", () => {
    const before = graph(["q"]);
    const after = graph(["q", "e"]);
    const diff = {
      available: true as const,
      proposalId: "p1",
      status: "open" as const,
      inputBaseSeq: 2,
      inputBaseKind: "recorded" as const,
      reviewBaseSeq: 2,
      headSeq: 2,
      resultRevisionSeqs: [],
      inputPatchHash: null,
      historyComplete: true,
      base: { kind: "revision" as const, seq: 2, revisionId: "r2", createdAt: "t", historyComplete: true },
      head: { kind: "revision" as const, seq: 2, revisionId: "r2", createdAt: "t", historyComplete: true },
      preview: { from: { kind: "revision" as const, seq: 2, revisionId: "r2", createdAt: "t", historyComplete: true }, to: { kind: "revision" as const, seq: 2, revisionId: "r2", createdAt: "t", historyComplete: true }, historyComplete: true, label: "", summary: empty, totalSummary: empty, entries: [], page: { limit: 0, nextCursor: null, total: 0 } },
      pending: { from: { kind: "revision" as const, seq: 2, revisionId: "r2", createdAt: "t", historyComplete: true }, to: { kind: "draft" as const, proposalId: "p1", baseSeq: 2, headSeq: 2 }, historyComplete: true, label: "", summary: { ...empty, nodesAdded: 1 }, totalSummary: { ...empty, nodesAdded: 1 }, entries: [{ changeId: "node:e@r2..d.p1.0", entityKey: "node:e", entityType: "node" as const, entityId: "e", kind: "added" as const, facets: {}, fields: [], before: null, after: null, revisionChangeIds: [], transitions: [], opIds: [], attribution: null }], page: { limit: 1, nextCursor: null, total: 1 } },
      committed: null,
      proposed: undefined,
    } satisfies Extract<ProposalDiff, { available: true }>;
    const view = assembleInputComparison({ diff, graphs: new Map([[2, before]]), pendingAfter: after, emptySummary: empty });
    expect(view.before).toBe(before);
    expect(view.after).toBe(after);
    expect(view.layers.pending?.entries).toEqual(diff.pending?.entries);
    expect(view.comparison.recordedBaseSeq).toBe(2);
  });
});

describe("AC7: view state round trip", () => {
  it("keeps compare and selection when switching exploration and diff", () => {
    const state = parseViewState("?view=diff&compare=input:p1&layer=pending&sel=node:h&mode=diff&lens=context");
    expect(serializeViewState({ ...state, view: "map" })).toContain("compare=input%3Ap1");
    expect(serializeViewState({ ...state, view: "map" })).toContain("sel=node%3Ah");
    expect(historyMode("view")).toBe("push");
    expect(historyMode("layer")).toBe("replace");
  });
});

describe("AC9: regions count a cross-domain change once", () => {
  it("puts the primary change in one region and a cross-reference in the other", () => {
    const base = graph(["a", "b"]);
    base.nodes[1]!.domain = "AI";
    base.edges = [{
      id: "e",
      proposalId: null,
      sourceId: "a",
      targetId: "b",
      type: "led_to",
      createdAt: "t",
      authorship: "human",
      provenance: { generationType: "human" },
      approvedByHuman: true,
      approvedAt: null,
    }];
    const entry = {
      changeId: "edge:e@r1..r2",
      entityKey: "edge:e",
      entityType: "edge" as const,
      entityId: "e",
      kind: "added" as const,
      facets: { betweenExisting: true },
      fields: [],
      before: null,
      after: null,
      revisionChangeIds: [],
      transitions: [],
      opIds: [],
      attribution: null,
    };
    const regions = groupChanges(base, [entry]);
    const counted = regions.reduce((sum, region) => sum + region.changeIds.length, 0);
    expect(counted).toBe(1);
    expect(regions.some((region) => region.crossReferenceIds.includes(entry.changeId))).toBe(true);
    expect(visibilityPartition(3, 1, 1, 1, 0)).toBe(true);
    const built = buildDiffView({
      comparison: { kind: "revisions", label: "", beforeSeq: 1, contextSeq: 2, afterKind: "accepted", historyComplete: true },
      before: graph(["a"]),
      after: graph(["a", "b"]),
      layers: { accepted: { entries: [], totalSummary: empty } },
      blockedReviewOps: [],
      coordinateTime: "live",
    }, []);
    expect(built.entities.find((entity) => entity.id === "b")?.status).toBe("added");
  });
});
