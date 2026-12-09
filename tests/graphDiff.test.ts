import { describe, expect, it } from "vitest";
import {
  computeGraphDiff,
  nodeKnowledgeEqual,
  reconstructGraphFromChanges,
  resolveRevisionAt,
  resolveTimeRange,
} from "../src/domain/diff";
import type { ExplorationEdge, ExplorationNode, Graph, GraphRevisionChange, RevisionRef } from "../src/domain/types";

function revRef(seq: number, historyComplete = true): RevisionRef {
  return {
    kind: "revision",
    seq,
    revisionId: `rev-${seq}`,
    createdAt: `2026-12-08T10:0${seq}:00.000Z`,
    historyComplete,
  };
}

function makeNode(overrides: Partial<ExplorationNode> & { id: string; title: string }): ExplorationNode {
  return {
    proposalId: null,
    type: "hypothesis",
    body: "",
    status: "open",
    stopNote: null,
    confidence: 0.5,
    domain: "DomainA",
    sourceRefs: [],
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 10,
    y: 20,
    pinned: false,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    frontier: null,
    authorship: "human",
    provenance: { generationType: "human" },
    approvedByHuman: true,
    approvedAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  };
}

function makeEdge(overrides: Partial<ExplorationEdge> & { id: string; sourceId: string; targetId: string }): ExplorationEdge {
  return {
    proposalId: null,
    type: "led_to",
    createdAt: "2026-12-08T10:00:00.000Z",
    authorship: "human",
    provenance: { generationType: "human" },
    approvedByHuman: true,
    approvedAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  };
}

describe("AC4: pure knowledge projection, coalescing and layout exclusion", () => {
  it("excludes visual-only fields (x, y, pinned, updatedAt) from knowledge projection", () => {
    const a = makeNode({ id: "n1", title: "A", x: 10, y: 20, pinned: false });
    const b = makeNode({ id: "n1", title: "A", x: 999, y: -42, pinned: true, updatedAt: "2026-12-08T15:00:00.000Z" });
    expect(nodeKnowledgeEqual(a, b)).toBe(true);
  });

  it("coalesces add-then-remove and edit-then-revert across nonadjacent revisions into net no-ops", () => {
    const n1 = makeNode({ id: "n1", title: "Original", body: "v1", domain: "Alpha" });
    const n1Edited = makeNode({ id: "n1", title: "Edited", body: "v2", domain: "Beta" });
    const n1Reverted = makeNode({ id: "n1", title: "Original", body: "v1", domain: "Alpha" });
    const temp = makeNode({ id: "temp", title: "Transient" });
    const stateAtFrom: Graph = { nodes: [n1], edges: [] };

    const changes: GraphRevisionChange[] = [
      { id: "c1", revisionId: "r1", revisionSeq: 1, ord: 0, opId: null, entityType: "node", entityId: "n1", changeKind: "updated", before: n1, after: n1Edited },
      { id: "c2", revisionId: "r1", revisionSeq: 1, ord: 1, opId: null, entityType: "node", entityId: "temp", changeKind: "created", before: null, after: temp },
      { id: "c3", revisionId: "r2", revisionSeq: 2, ord: 0, opId: null, entityType: "node", entityId: "n1", changeKind: "updated", before: n1Edited, after: n1Reverted },
      { id: "c4", revisionId: "r2", revisionSeq: 2, ord: 1, opId: null, entityType: "node", entityId: "temp", changeKind: "deleted", before: temp, after: null },
    ];

    const diff = computeGraphDiff({ from: revRef(0), to: revRef(2), label: "Rev 0 → 2", stateAtFrom, changes });
    expect(diff.entries).toEqual([]);
    expect(diff.summary).toMatchObject({
      nodesAdded: 0,
      nodesChanged: 0,
      nodesRemoved: 0,
      nodesMerged: 0,
      edgesAdded: 0,
      edgesRemoved: 0,
      frontierOpened: 0,
      anchorsAdded: 0,
    });
  });

  it("tracks cross-domain moves, edge-only changes between existing nodes, removals and merges with stable entry IDs and historical context", () => {
    const a = makeNode({ id: "a", title: "Node A", domain: "Macro", x: 10, y: 20 });
    const b = makeNode({ id: "b", title: "Node B", domain: "Semis", x: 30, y: 40 });
    const c = makeNode({ id: "c", title: "Node C", domain: "Semis", x: 50, y: 60 });
    const eAB = makeEdge({ id: "e-ab", sourceId: "a", targetId: "b", type: "led_to" });
    const stateAtFrom: Graph = { nodes: [a, b, c], edges: [eAB] };

    const aMoved = makeNode({ id: "a", title: "Node A", domain: "Energy", x: 10, y: 20 });
    const eBC = makeEdge({ id: "e-bc", sourceId: "b", targetId: "c", type: "supports" });

    const changes: GraphRevisionChange[] = [
      { id: "ch1", revisionId: "r1", revisionSeq: 1, ord: 0, opId: null, entityType: "node", entityId: "a", changeKind: "updated", before: a, after: aMoved },
      { id: "ch2", revisionId: "r1", revisionSeq: 1, ord: 1, opId: null, entityType: "edge", entityId: "e-bc", changeKind: "created", before: null, after: eBC },
      { id: "ch3", revisionId: "r2", revisionSeq: 2, ord: 0, opId: null, entityType: "edge", entityId: "e-ab", changeKind: "deleted", before: eAB, after: null },
    ];

    const diff = computeGraphDiff({ from: revRef(0), to: revRef(2), label: "Rev 0 → 2", stateAtFrom, changes });
    expect(diff.summary).toMatchObject({
      nodesChanged: 1,
      edgesAdded: 1,
      linksBetweenExisting: 1,
      edgesRemoved: 1,
    });

    const movedEntry = diff.entries.find((e) => e.kind === "changed" && e.entityType === "node" && e.entityId === "a");
    expect(movedEntry).toMatchObject({ changeId: "node:a@r0..r2", facets: { movedDomain: { from: "Macro", to: "Energy" } } });

    const addedEdge = diff.entries.find((e) => e.kind === "added" && e.entityType === "edge" && e.entityId === "e-bc");
    expect(addedEdge).toMatchObject({ changeId: "edge:e-bc@r0..r2", facets: { betweenExisting: true } });
    expect(addedEdge?.after && "source" in addedEdge.after && addedEdge.after.source.domain).toBe("Semis");

    const removedEdge = diff.entries.find((e) => e.kind === "removed" && e.entityType === "edge" && e.entityId === "e-ab");
    expect(removedEdge).toMatchObject({ changeId: "edge:e-ab@r0..r2" });
    expect(removedEdge?.before && "source" in removedEdge.before && removedEdge.before.source.nodeId).toBe("a");
    expect(removedEdge?.before && "target" in removedEdge.before && removedEdge.before.target.nodeId).toBe("b");
  });

  it("reconstructs exact graph state at intermediate revisions from change stream", () => {
    const n1 = makeNode({ id: "n1", title: "v1" });
    const n1v2 = makeNode({ id: "n1", title: "v2" });
    const n2 = makeNode({ id: "n2", title: "Added" });
    const changes: GraphRevisionChange[] = [
      { id: "c0", revisionId: "r0", revisionSeq: 0, ord: 0, opId: null, entityType: "node", entityId: "n1", changeKind: "baseline", before: null, after: n1 },
      { id: "c1", revisionId: "r1", revisionSeq: 1, ord: 0, opId: null, entityType: "node", entityId: "n1", changeKind: "updated", before: n1, after: n1v2 },
      { id: "c2", revisionId: "r1", revisionSeq: 1, ord: 1, opId: null, entityType: "node", entityId: "n2", changeKind: "created", before: null, after: n2 },
    ];
    expect(reconstructGraphFromChanges(changes.slice(0, 1)).nodes.map((n) => n.title)).toEqual(["v1"]);
    expect(reconstructGraphFromChanges(changes).nodes.map((n) => n.title)).toEqual(["v2", "Added"]);
  });
});

describe("temporal boundary resolution (pure)", () => {
  const revisions = [
    { seq: 0, createdAt: "2026-11-01T00:00:00.000Z", historyComplete: false },
    { seq: 1, createdAt: "2026-11-08T00:00:00.000Z", historyComplete: true },
    { seq: 2, createdAt: "2026-11-08T00:00:00.000Z", historyComplete: true },
  ];

  it("temporal: takes the highest seq on a tie and treats ranges as half-open", () => {
    expect(resolveRevisionAt(revisions, "2026-11-08T00:00:00.000Z")).toMatchObject({ seq: 2 });
    expect(resolveTimeRange(revisions, "2026-11-08T00:00:00.000Z", "2026-11-09T00:00:00.000Z")).toMatchObject({ fromSeq: 0, toSeq: 2 });
    expect(resolveTimeRange(revisions, "2026-11-09T00:00:00.000Z", "2026-11-10T00:00:00.000Z")).toMatchObject({ fromSeq: 2, toSeq: 2, empty: true });
  });

  it("temporal: does not clamp times before a migrated baseline", () => {
    expect(resolveRevisionAt(revisions, "2026-10-01T00:00:00.000Z")).toMatchObject({ available: false, reason: "pre_migration_history" });
  });
});

