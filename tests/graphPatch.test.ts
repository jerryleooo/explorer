import { describe, expect, it } from "vitest";
import {
  applyPatch,
  checkSelectionDependencies,
  findDependentOps,
  validatePatch,
} from "../src/domain/patch";
import type { ExplorationEdge, ExplorationNode, Extraction, Graph, PatchOperation } from "../src/domain/types";
import { extractionToPatch } from "../src/import/extractionToPatch";

function makeNode(overrides: Partial<ExplorationNode> & { id: string; title: string }): ExplorationNode {
  return {
    proposalId: null,
    type: "hypothesis",
    body: "",
    status: "open",
    stopNote: null,
    confidence: 0.5,
    domain: "Tech",
    sourceRefs: [],
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 100,
    y: 200,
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

function makeOp(overrides: Partial<PatchOperation> & { id: string; op: PatchOperation["op"] }): PatchOperation {
  return {
    proposalId: "p1",
    ord: 0,
    dependsOn: [],
    status: "pending",
    decision: null,
    committedRevisionId: null,
    committedRevisionSeq: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  };
}

describe("validatePatch", () => {
  it("collects all errors without throwing on the first problem (dangling refs, missing deps, orphan edges, invalid fields)", () => {
    const n1 = makeNode({ id: "n1", title: "Root" });
    const n2 = makeNode({ id: "n2", title: "Child" });
    const e1 = makeEdge({ id: "e1", sourceId: "n1", targetId: "n2" });
    const graph: Graph = { nodes: [n1, n2], edges: [e1] };

    const draftNode = makeNode({ id: "d1", proposalId: "p1", title: "Draft", approvedByHuman: false, approvedAt: null });
    const draftEdgeMissingDep = makeEdge({ id: "de1", proposalId: "p1", sourceId: "d1", targetId: "n1", approvedByHuman: false, approvedAt: null });

    const ops: PatchOperation[] = [
      makeOp({ id: "op-add-d1", ord: 0, op: { kind: "add_node", nodeId: "d1" } }),
      makeOp({ id: "op-edge-no-dep", ord: 1, op: { kind: "add_edge", edgeId: "de1" }, dependsOn: [] }),
      makeOp({ id: "op-dangling", ord: 2, op: { kind: "update_node", nodeId: "missing", set: { title: "X" }, expect: {} } }),
      makeOp({ id: "op-orphan", ord: 3, op: { kind: "remove_node", nodeId: "n2", expect: { title: "Child" } } }),
      makeOp({ id: "op-bad-conf", ord: 4, op: { kind: "update_node", nodeId: "n1", set: { confidence: 2.5 }, expect: { confidence: 0.5 } } }),
    ];

    const res = validatePatch(ops, graph, new Map([["d1", draftNode]]), new Map([["de1", draftEdgeMissingDep]]));
    expect(res.valid).toBe(false);
    expect(res.errors.map((e) => [e.opId, e.code])).toEqual([
      ["op-edge-no-dep", "MISSING_DEPENDENCY"],
      ["op-dangling", "DANGLING_REFERENCE"],
      ["op-orphan", "ORPHAN_EDGE"],
      ["op-bad-conf", "INVALID_FIELD"],
    ]);
  });

  it("blocks external/AI update_node and set_status on personal nodes (§4.3) unless human-edited", () => {
    const personal = makeNode({ id: "h1", title: "My belief", claimAttribution: { origin: "personal", speaker: null, evidence: null } });
    const graph: Graph = { nodes: [personal], edges: [] };
    const ops: PatchOperation[] = [
      makeOp({ id: "op-upd", op: { kind: "update_node", nodeId: "h1", set: { body: "Overwritten" }, expect: { body: "" } } }),
      makeOp({ id: "op-st", op: { kind: "set_status", nodeId: "h1", status: "rejected", stopNote: "AI says no", expect: { status: "open" } } }),
    ];

    const blocked = validatePatch(ops, graph, new Map(), new Map(), { producingClaimOrigin: "external" });
    expect(blocked.valid).toBe(false);
    expect(blocked.errors.every((e) => e.code === "CONFLICTING_CLAIM_ORIGIN")).toBe(true);
    expect(blocked.errors).toHaveLength(2);

    const allowedForHuman = validatePatch(ops, graph, new Map(), new Map(), { producingClaimOrigin: "external", isHumanEdit: true });
    expect(allowedForHuman.valid).toBe(true);
  });
});

describe("dependency resolution", () => {
  it("detects missing dependencies, expands closure when includeDependencies is true, and reports dependents on reject", () => {
    const ops: PatchOperation[] = [
      makeOp({ id: "op-n", ord: 0, op: { kind: "add_node", nodeId: "d1" } }),
      makeOp({ id: "op-e", ord: 1, op: { kind: "add_edge", edgeId: "de1" }, dependsOn: ["op-n"] }),
      makeOp({ id: "op-e2", ord: 2, op: { kind: "add_edge", edgeId: "de2" }, dependsOn: ["op-e"] }),
    ];

    const strict = checkSelectionDependencies(ops, ["op-e"], false);
    expect(strict.ok).toBe(false);
    expect(strict.missing).toEqual([{ opId: "op-n", requiredBy: "op-e" }]);

    const expanded = checkSelectionDependencies(ops, ["op-e2"], true);
    expect(expanded.ok).toBe(true);
    expect(expanded.resolvedIds.sort()).toEqual(["op-e", "op-e2", "op-n"]);
    expect(expanded.includedDependencies.sort()).toEqual(["op-e", "op-n"]);

    const dependents = findDependentOps(ops, new Set(["op-n"]));
    expect(dependents.sort()).toEqual(["op-e", "op-e2"]);
  });
});

describe("applyPatch", () => {
  it("preserves authorship, generationType, claimAttribution and anchor while setting approvedByHuman = true (I1)", () => {
    const n1 = makeNode({ id: "n1", title: "Existing" });
    const draft = makeNode({
      id: "d1",
      proposalId: "p1",
      title: "AI extracted evidence",
      authorship: "ai",
      provenance: {
        generationType: "ai_extracted",
        sourceId: "s1",
        anchor: { lineStart: 3, lineEnd: 3, quote: "quoted line" },
      },
      claimAttribution: { origin: "external", speaker: "Analyst", evidence: "Quote" },
      approvedByHuman: false,
      approvedAt: null,
    });
    const ops: PatchOperation[] = [makeOp({ id: "op-1", op: { kind: "add_node", nodeId: "d1" } })];

    let seq = 0;
    const res = applyPatch({ nodes: [n1], edges: [] }, ops, new Map([["d1", draft]]), new Map(), {
      ts: "2026-12-08T12:00:00.000Z",
      revisionId: "rev-1",
      revisionSeq: 1,
      newId: () => `id-${++seq}`,
    });

    const promoted = res.nextGraph.nodes.find((n) => n.id === "d1")!;
    expect(promoted.id).toBe("d1");
    expect(promoted.proposalId).toBeNull();
    expect(promoted.approvedByHuman).toBe(true);
    expect(promoted.approvedAt).toBe("2026-12-08T12:00:00.000Z");
    expect(promoted.authorship).toBe("ai");
    expect(promoted.provenance.generationType).toBe("ai_extracted");
    expect(promoted.provenance.anchor).toEqual({ lineStart: 3, lineEnd: 3, quote: "quoted line" });
    expect(promoted.claimAttribution).toEqual({ origin: "external", speaker: "Analyst", evidence: "Quote" });
  });
});

describe("dedupe adapter: only the same proposition becomes evidence (AC3)", () => {
  const claim = { origin: "external" as const, speaker: "Ada", evidence: null };
  const existing = makeNode({ id: "x", title: "C++ builds are slow.", body: "measured", confidence: 0.5, claimAttribution: claim });
  const incoming = { key: "k", type: "hypothesis" as const, title: "c++ builds are slow", body: "measured", confidence: 0.5, claimAttribution: claim };

  function adapt(nodes: ExplorationNode[], change: Record<string, unknown>) {
    const extraction = {
      domain: "Tech",
      nodes: [{ ...incoming, generationType: "ai_extracted", anchor: null, frontier: null, ...change }],
      edges: [],
      mergeCandidates: [],
      extractor: { capabilityId: "t", capabilityVersion: "1" },
    } as Extraction;
    let n = 0;
    return extractionToPatch(extraction, { nodes, edges: [] }, {
      sourceId: "s",
      sourceContentHash: "h",
      domain: "Tech",
      sourceHashesById: new Map(),
      existingAnchorsByNodeId: new Map(),
      mergeCandidates: [],
      newId: () => `id-${n++}`,
    }).operations;
  }

  it("dedupe: case and trailing sentence punctuation still match", () => {
    expect(adapt([existing], {})).toMatchObject([{ kind: "attach_source", nodeId: "x" }]);
  });

  it.each([
    ["a different body", {}, { body: "guessed" }],
    ["a different speaker", {}, { claimAttribution: { ...claim, speaker: "Bo" } }],
    ["a different origin", {}, { claimAttribution: { ...claim, origin: "personal" as const } }],
    ["a different confidence", {}, { confidence: 0.9 }],
    ["no confidence against a number", {}, { confidence: null }],
    ["a different status", { status: "blocked" as const }, {}],
    ["a different language name", {}, { title: "C builds are slow" }],
  ])("dedupe: %s stays its own claim and leaves the accepted one alone", (_label, accepted, change) => {
    const node = { ...existing, ...accepted };
    const frozen = structuredClone(node);
    const ops = adapt([node], change);
    expect(ops).toMatchObject([{ kind: "add_node" }]);
    expect(node).toEqual(frozen);
  });

  it("dedupe: every same-title claim is considered, not only the first", () => {
    const other = { ...existing, id: "other", body: "guessed" };
    expect(adapt([other, existing], {})).toMatchObject([{ kind: "attach_source", nodeId: "x" }]);
  });
});
