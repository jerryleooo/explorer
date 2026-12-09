import { describe, expect, it } from "vitest";
import { computeGraphDiff, projectDiff, resolveRevisionAt, resolveTimeRange } from "../src/domain/canonicalDiff";
import type { ExplorationNode, GraphRevisionChange } from "../src/domain/types";
import { extractionToPatch } from "../src/import/extractionToPatch";

function node(partial: Partial<ExplorationNode> & Pick<ExplorationNode, "id" | "title">): ExplorationNode {
  return {
    proposalId: null,
    type: "hypothesis",
    body: partial.body ?? "",
    status: partial.status ?? "open",
    stopNote: null,
    confidence: partial.confidence ?? null,
    domain: partial.domain ?? "Arbitrage",
    sourceRefs: [],
    claimAttribution: partial.claimAttribution ?? { origin: "personal", speaker: null, evidence: null },
    x: partial.x ?? 0,
    y: partial.y ?? 0,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    frontier: null,
    authorship: "human",
    provenance: { generationType: "human" },
    approvedByHuman: true,
    approvedAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

const from = { kind: "revision" as const, seq: 1, revisionId: "r1", createdAt: "2026-01-01T00:00:00.000Z", historyComplete: true };
const to = { kind: "revision" as const, seq: 14, revisionId: "r14", createdAt: "2026-01-14T00:00:00.000Z", historyComplete: true };

describe("AC8: canonical non-adjacent diff and temporal bounds", () => {
  it("keeps a merge chain ending in deletion and drops an add-then-remove", () => {
    const p = node({ id: "P", title: "P", domain: "Arbitrage" });
    const q = node({ id: "Q", title: "Q", domain: "Arbitrage" });
    const s = node({ id: "S", title: "S", domain: "AI" });
    const y = node({ id: "Y", title: "Y" });
    const changes: GraphRevisionChange[] = [
      { id: "c-y-add", revisionId: "r12", revisionSeq: 12, ord: 0, opId: null, entityType: "node", entityId: "Y", changeKind: "created", before: null, after: y },
      { id: "c-y-merge", revisionId: "r13", revisionSeq: 13, ord: 1, opId: null, entityType: "node", entityId: "Y", changeKind: "merged", before: y, after: { mergedInto: "S" } },
      { id: "c-p", revisionId: "r11", revisionSeq: 11, ord: 0, opId: null, entityType: "node", entityId: "P", changeKind: "merged", before: p, after: { mergedInto: "Q" } },
      { id: "c-q", revisionId: "r13", revisionSeq: 13, ord: 0, opId: null, entityType: "node", entityId: "Q", changeKind: "merged", before: q, after: { mergedInto: "S" } },
      { id: "c-s", revisionId: "r14", revisionSeq: 14, ord: 0, opId: null, entityType: "node", entityId: "S", changeKind: "deleted", before: s, after: null },
    ];
    const diff = computeGraphDiff({
      from,
      to,
      label: "r1 → r14",
      stateAtFrom: { nodes: [p, q, s], edges: [] },
      changes,
    });
    expect(diff.entries.find((e) => e.entityId === "Y")).toBeUndefined();
    const mergedP = diff.entries.find((e) => e.entityId === "P");
    expect(mergedP).toMatchObject({
      kind: "merged",
      mergedInto: "S",
      mergeChain: [
        { fromId: "P", intoId: "Q", seq: 11 },
        { fromId: "Q", intoId: "S", seq: 13 },
      ],
    });
    expect(mergedP?.mergeTerminal).toMatchObject({ presentAtTo: false, removedAtSeq: 14, entityKey: "node:S" });
    expect(diff.entries.find((e) => e.entityId === "S")?.kind).toBe("removed");
    expect(new Set(diff.entries.map((e) => e.entityKey)).size).toBe(diff.entries.length);
  });

  it("resolves half-open ranges, timestamp ties, empty intervals and pre-migration history", () => {
    const revisions = [
      { seq: 0, createdAt: "2026-01-01T00:00:00.000Z", historyComplete: false },
      { seq: 1, createdAt: "2026-01-08T00:00:00.000Z", historyComplete: false },
      { seq: 2, createdAt: "2026-01-08T00:00:00.000Z", historyComplete: false },
    ];
    expect(resolveRevisionAt(revisions, "2026-01-08T00:00:00.000Z")).toMatchObject({ available: true, seq: 2 });
    expect(resolveRevisionAt(revisions, "2020-01-01T00:00:00.000Z")).toMatchObject({ available: false, reason: "pre_migration_history" });
    expect(resolveTimeRange(revisions, "2026-01-08T00:00:00.000Z", "2026-01-08T00:00:00.000Z")).toMatchObject({
      available: true,
      fromSeq: 0,
      toSeq: 0,
      empty: true,
      rule: "half-open",
    });
    expect(resolveRevisionAt([{ seq: 0, createdAt: "2026-01-01T00:00:00.000Z", historyComplete: true }], "2020-01-01T00:00:00.000Z")).toMatchObject({
      available: true,
      seq: 0,
    });
  });
});

describe("AC9: paging and filters do not change identity", () => {
  it("concatenates pages and keeps totalSummary stable under a domain filter", () => {
    const a = node({ id: "a", title: "A", domain: "Arbitrage" });
    const b = node({ id: "b", title: "B", domain: "AI", x: 1 });
    const moved = node({ id: "a", title: "A", domain: "AI" });
    const edited = node({ id: "b", title: "B2", domain: "AI" });
    const diff = computeGraphDiff({
      from,
      to: { ...to, seq: 2 },
      label: "move",
      stateAtFrom: { nodes: [a, b], edges: [] },
      changes: [
        { id: "c1", revisionId: "r2", revisionSeq: 2, ord: 0, opId: null, entityType: "node", entityId: "a", changeKind: "updated", before: a, after: moved },
        { id: "c2", revisionId: "r2", revisionSeq: 2, ord: 1, opId: null, entityType: "node", entityId: "b", changeKind: "updated", before: b, after: edited },
      ],
    });
    const first = projectDiff(diff, { limit: 1 });
    const second = projectDiff(diff, { limit: 1, cursor: first.page.nextCursor ?? undefined });
    expect([...first.entries, ...second.entries].map((e) => e.changeId)).toEqual(diff.entries.map((e) => e.changeId));
    const filtered = projectDiff(diff, { domain: "Arbitrage" });
    expect(filtered.totalSummary).toEqual(diff.totalSummary);
    expect(filtered.entries.every((e) => e.changeId === diff.entries.find((full) => full.entityKey === e.entityKey)?.changeId)).toBe(true);
  });
});

describe("dedupe", () => {
  it("does not fold a same-title claim with a different body or confidence into attach_source", () => {
    const accepted = node({
      id: "h",
      title: "Capacity is tight.",
      body: "original",
      confidence: 0.4,
      claimAttribution: { origin: "external", speaker: "Ada", evidence: null },
    });
    const result = extractionToPatch(
      {
        domain: "Arbitrage",
        nodes: [
          {
            key: "n1",
            type: "hypothesis",
            title: "Capacity is tight",
            body: "different body",
            generationType: "ai_extracted",
            confidence: 0.4,
            anchor: null,
            claimAttribution: { origin: "external", speaker: "Ada", evidence: null },
            frontier: null,
          },
        ],
        edges: [],
        mergeCandidates: [],
        extractor: { capabilityId: "test", capabilityVersion: "1" },
      },
      { nodes: [accepted], edges: [] },
      {
        sourceId: "s2",
        sourceContentHash: "abc",
        domain: "Arbitrage",
        sourceHashesById: new Map(),
        existingAnchorsByNodeId: new Map(),
        mergeCandidates: [],
        newId: () => "new-1",
      },
    );
    expect(result.operations.map((op) => op.kind)).toEqual(["add_node"]);
    expect(result.operations[0]).toMatchObject({ possibleDuplicateOf: { nodeId: "h" } });
  });
});
