import { describe, expect, it } from "vitest";
import { computeGraphDiff, nodeKnowledgeEqual, reconstructGraphFromChanges } from "../src/domain/diff";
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
    expect(diff.summary).toEqual({
      nodesAdded: 0,
      nodesChanged: 0,
      nodesRemoved: 0,
      nodesMerged: 0,
      edgesAdded: 0,
      linksBetweenExisting: 0,
      edgesChanged: 0,
      edgesRemoved: 0,
      frontierOpened: 0,
      frontierReopened: 0,
      frontierResolved: 0,
      frontierChanged: 0,
      sourcesAttached: 0,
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

    const movedEntry = diff.entries.find((e) => e.kind === "node_changed" && e.entityId === "a");
    expect(movedEntry).toMatchObject({ id: "node_changed:a", domainBefore: "Macro", domainAfter: "Energy" });

    const addedEdge = diff.entries.find((e) => e.kind === "edge_added" && e.entityId === "e-bc");
    expect(addedEdge).toMatchObject({ id: "edge_added:e-bc", betweenExisting: true, sourceDomain: "Semis", targetDomain: "Semis" });

    const removedEdge = diff.entries.find((e) => e.kind === "edge_removed" && e.entityId === "e-ab");
    expect(removedEdge).toMatchObject({ id: "edge_removed:e-ab", sourceId: "a", targetId: "b", sourceDomain: "Macro", targetDomain: "Semis" });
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
