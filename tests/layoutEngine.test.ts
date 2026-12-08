import { describe, expect, test } from "vitest";
import type { ExplorationEdge, ExplorationNode, Graph } from "../src/domain/types";
import {
  computeLayout,
  computeLayoutMetrics,
  countPairwiseOverlaps,
  estimateNodeBounds,
  routeEdgeHandles,
  verifyMeasuredBounds,
  type NodeBounds,
  type Rect,
} from "../src/layout";
import { buildBilingual120Fixture, buildBilingual42Fixture } from "./fixtures/bilingualExplorationFixtures";
import { buildScale1000DiffFixture } from "./fixtures/scale1000DiffFixture";

function rectsFor(graph: Graph, positions: ReadonlyMap<string, { x: number; y: number }>, measured?: ReadonlyMap<string, NodeBounds>): Rect[] {
  return graph.nodes.map((n) => {
    const p = positions.get(n.id)!;
    const b = measured?.get(n.id) ?? estimateNodeBounds(n, "L3_branch");
    return { x: p.x, y: p.y, width: b.width, height: b.height };
  });
}

describe("AC1: Bilingual 42-node and 120-node fixtures — zero overlap, monotonic 9-level spine, variable bounds", () => {
  test("42-node bilingual fixture lays out with 0 AABB overlaps, finite coordinates, and monotonic 9-level causal spine", () => {
    const graph = buildBilingual42Fixture();
    expect(graph.nodes).toHaveLength(42);

    const res = computeLayout({ graph, mode: "incremental" });
    expect(res.positions.size).toBe(42);

    for (const [id, p] of res.positions) {
      expect(Number.isFinite(p.x), `${id}.x finite`).toBe(true);
      expect(Number.isFinite(p.y), `${id}.y finite`).toBe(true);
    }

    // 0 overlaps on estimated CJK/English variable bounds
    const overlaps = countPairwiseOverlaps(rectsFor(graph, res.positions), 0);
    expect(overlaps).toBe(0);

    // 9-level causal spine (ai-1 -> ai-9) traces strictly forward along X
    const spineIds = ["ai-1", "ai-2", "ai-3", "ai-4", "ai-5", "ai-6", "ai-7", "ai-8", "ai-9"];
    for (let i = 1; i < spineIds.length; i++) {
      const prev = res.positions.get(spineIds[i - 1]!)!;
      const curr = res.positions.get(spineIds[i]!)!;
      expect(curr.x, `${spineIds[i]} should be forward of ${spineIds[i - 1]}`).toBeGreaterThan(prev.x);
    }

    // Variable widths: short 4-char CJK ("算力瓶颈") is noticeably narrower than 110-char mixed title ("ai-9")
    const shortB = estimateNodeBounds(graph.nodes.find((n) => n.id === "ai-1")!, "L3_branch");
    const longB = estimateNodeBounds(graph.nodes.find((n) => n.id === "ai-9")!, "L3_branch");
    expect(shortB.width).toBeLessThan(longB.width);
    expect(longB.height).toBeGreaterThan(shortB.height);
  });

  test("120-node extended bilingual fixture lays out with 0 AABB overlaps and perimeter edge routing", () => {
    const graph = buildBilingual120Fixture();
    expect(graph.nodes).toHaveLength(120);

    const res = computeLayout({ graph, mode: "incremental" });
    expect(countPairwiseOverlaps(rectsFor(graph, res.positions), 0)).toBe(0);

    // Verify perimeter routing distinguishes primary spine vs cross-domain edges
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const crossEdge = graph.edges.find((e) => e.sourceId === "ec-5" && e.targetId === "ai-9")!;
    const route = routeEdgeHandles(
      crossEdge,
      byId.get(crossEdge.sourceId),
      byId.get(crossEdge.targetId),
      res.positions.get(crossEdge.sourceId)!,
      res.positions.get(crossEdge.targetId)!,
      estimateNodeBounds(byId.get(crossEdge.sourceId)!),
      estimateNodeBounds(byId.get(crossEdge.targetId)!),
      res.spineEdgeIds,
      new Set(),
      1,
    );
    expect(route.isCrossDomain).toBe(true);
    expect(route.isPrimarySpine).toBe(false);
  });
});

describe("AC2: Incremental stability, pinned & manually moved nodes, zero overlap with measured bounds", () => {
  test("appending a 5-node branch + cross-link keeps all existing nodes at exact Δx=0, Δy=0 with 0 overlaps", () => {
    const base = buildBilingual42Fixture();
    const initial = computeLayout({ graph: base, mode: "incremental" });

    // Persist initial coordinates, then manually move node M (ai-5) and pin node P (ai-6)
    const positionedNodes: ExplorationNode[] = base.nodes.map((n) => {
      const p = initial.positions.get(n.id)!;
      if (n.id === "ai-5") return { ...n, x: p.x + 80, y: p.y + 120 }; // manually moved M
      if (n.id === "ai-6") return { ...n, x: p.x, y: p.y, pinned: true }; // pinned P
      return { ...n, x: p.x, y: p.y };
    });

    // Append a 5-node unpositioned branch attached to ai-5 + cross-link to ps-2
    const ts = "2026-12-08T10:00:00.000Z";
    const newNodes: ExplorationNode[] = [1, 2, 3, 4, 5].map((k) => ({
      ...positionedNodes[0]!,
      id: `appended-${k}`,
      title: `新增增量节点 #${k} (Incremental branch node with varied length)`,
      domain: "AI Infrastructure",
      x: null,
      y: null,
      pinned: false,
      createdAt: ts,
      updatedAt: ts,
    }));
    const newEdges: ExplorationEdge[] = [
      { ...base.edges[0]!, id: "app-e1", sourceId: "ai-5", targetId: "appended-1", type: "led_to" },
      { ...base.edges[0]!, id: "app-e2", sourceId: "appended-1", targetId: "appended-2", type: "supports" },
      { ...base.edges[0]!, id: "app-e3", sourceId: "appended-1", targetId: "appended-3", type: "led_to" },
      { ...base.edges[0]!, id: "app-e4", sourceId: "appended-2", targetId: "appended-4", type: "derived_from" },
      { ...base.edges[0]!, id: "app-e5", sourceId: "appended-3", targetId: "appended-5", type: "led_to" },
      { ...base.edges[0]!, id: "app-x1", sourceId: "appended-5", targetId: "ps-2", type: "similar_to" },
    ];

    const updatedGraph: Graph = {
      nodes: [...positionedNodes, ...newNodes],
      edges: [...base.edges, ...newEdges],
    };

    const measured = new Map<string, NodeBounds>();
    for (const n of updatedGraph.nodes) {
      const est = estimateNodeBounds(n, "L3_branch");
      measured.set(n.id, { width: est.width + 12, height: est.height + 8 });
    }

    const res = computeLayout({ graph: updatedGraph, measuredBounds: measured, mode: "incremental" });

    // Every pre-existing positioned node has Δx === 0, Δy === 0
    for (const old of positionedNodes) {
      const after = res.positions.get(old.id)!;
      expect(after.x).toBe(old.x);
      expect(after.y).toBe(old.y);
    }

    // Only the 5 newly appended nodes are in changedIds
    expect(res.changedIds.sort()).toEqual(["appended-1", "appended-2", "appended-3", "appended-4", "appended-5"]);

    // Verify 0 overlaps between newly placed nodes and any existing/pinned measured bounds
    const newRects = newNodes.map((n) => {
      const p = res.positions.get(n.id)!;
      const b = measured.get(n.id)!;
      return { x: p.x, y: p.y, width: b.width, height: b.height };
    });
    const oldRects = positionedNodes.map((n) => {
      const p = res.positions.get(n.id)!;
      const b = measured.get(n.id)!;
      return { x: p.x, y: p.y, width: b.width, height: b.height };
    });

    // Pairwise among new nodes
    expect(countPairwiseOverlaps(newRects, 0)).toBe(0);
    // Between any new node and any old node
    for (const nr of newRects) {
      for (const or of oldRects) {
        const overlaps = nr.x < or.x + or.width && nr.x + nr.width > or.x && nr.y < or.y + or.height && nr.y + nr.height > or.y;
        expect(overlaps).toBe(false);
      }
    }

    // Single-shot post-measure verification nudges ONLY newly placed nodes if their measured height grew
    const enlargedMeasured = new Map(measured);
    enlargedMeasured.set("appended-1", { width: 272, height: 180 });
    const post = verifyMeasuredBounds(updatedGraph, res.positions, enlargedMeasured, new Set(res.changedIds));
    for (const old of positionedNodes) {
      expect(post.positions.get(old.id)).toEqual({ x: old.x, y: old.y });
    }
  });
});

describe("AC3: Explicit Tidy respects pins; pure cycles and disconnected islands never crash or produce NaN", () => {
  test("Tidy Local Branch and Tidy Full Map hold pinned nodes at exact (x, y)", () => {
    const base = buildBilingual42Fixture();
    const init = computeLayout({ graph: base, mode: "incremental" });
    const nodes: ExplorationNode[] = base.nodes.map((n) => {
      const p = init.positions.get(n.id)!;
      if (n.id === "ai-3" || n.id === "ps-2") {
        return { ...n, x: 1236, y: 844, pinned: true };
      }
      return { ...n, x: p.x + 20, y: p.y - 16 };
    });
    const graph: Graph = { nodes, edges: base.edges };

    const tidyBranch = computeLayout({ graph, mode: "tidy_branch", branchRootId: "ai-1" });
    expect(tidyBranch.positions.get("ai-3")).toEqual({ x: 1236, y: 844 });
    expect(tidyBranch.positions.get("ps-2")).toEqual({ x: 1236, y: 844 });

    const tidyFull = computeLayout({ graph, mode: "tidy_full" });
    expect(tidyFull.positions.get("ai-3")).toEqual({ x: 1236, y: 844 });
    expect(tidyFull.positions.get("ps-2")).toEqual({ x: 1236, y: 844 });
  });

  test("pure 2-node cycle, 5-node cycle, self-loop, and disconnected islands produce finite non-overlapping coords", () => {
    const template = buildBilingual42Fixture().nodes[0]!;
    const eTemplate = buildBilingual42Fixture().edges[0]!;
    const mk = (id: string, domain: string): ExplorationNode => ({
      ...template,
      id,
      title: `Node ${id}`,
      domain,
      x: null,
      y: null,
      pinned: false,
    });
    const edge = (id: string, s: string, t: string): ExplorationEdge => ({
      ...eTemplate,
      id,
      sourceId: s,
      targetId: t,
      type: "led_to",
    });

    const graph: Graph = {
      nodes: [
        mk("c2-a", "Cycles"),
        mk("c2-b", "Cycles"),
        mk("c5-1", "Cycles"),
        mk("c5-2", "Cycles"),
        mk("c5-3", "Cycles"),
        mk("c5-4", "Cycles"),
        mk("c5-5", "Cycles"),
        mk("self-1", "Cycles"),
        mk("iso-1", ""),
        mk("iso-2", ""),
      ],
      edges: [
        edge("e1", "c2-a", "c2-b"),
        edge("e2", "c2-b", "c2-a"),
        edge("e3", "c5-1", "c5-2"),
        edge("e4", "c5-2", "c5-3"),
        edge("e5", "c5-3", "c5-4"),
        edge("e6", "c5-4", "c5-5"),
        edge("e7", "c5-5", "c5-1"),
        edge("e8", "self-1", "self-1"),
      ],
    };

    const res = computeLayout({ graph, mode: "incremental" });
    expect(res.positions.size).toBe(graph.nodes.length);
    for (const [id, p] of res.positions) {
      expect(Number.isFinite(p.x), `${id}.x`).toBe(true);
      expect(Number.isFinite(p.y), `${id}.y`).toBe(true);
    }
    expect(countPairwiseOverlaps(rectsFor(graph, res.positions), 0)).toBe(0);
  });
});

describe("AC4: Determinism and Candidate A vs Candidate B benchmark", () => {
  test("repeated runs of LayoutEngine yield bit-identical coordinates", () => {
    const graph = buildBilingual42Fixture();
    const run1 = computeLayout({ graph, mode: "incremental", candidate: "hybrid_spine" });
    const run2 = computeLayout({ graph, mode: "incremental", candidate: "hybrid_spine" });
    expect([...run1.positions.entries()]).toEqual([...run2.positions.entries()]);

    const rad1 = computeLayout({ graph, mode: "incremental", candidate: "radial_sector" });
    const rad2 = computeLayout({ graph, mode: "incremental", candidate: "radial_sector" });
    expect([...rad1.positions.entries()]).toEqual([...rad2.positions.entries()]);
  });

  test("scores Candidate A (Hybrid Spine) vs Candidate B (Radial Sector) on 42-node bilingual and 1,056-node fixtures", () => {
    const g42 = buildBilingual42Fixture();

    const tA0 = performance.now();
    const resA = computeLayout({ graph: g42, mode: "incremental", candidate: "hybrid_spine" });
    const mA = computeLayoutMetrics("Candidate A (Hybrid Spine)", g42, resA.positions, undefined, performance.now() - tA0);

    const tB0 = performance.now();
    const resB = computeLayout({ graph: g42, mode: "incremental", candidate: "radial_sector" });
    const mB = computeLayoutMetrics("Candidate B (Radial Sector)", g42, resB.positions, undefined, performance.now() - tB0);

    expect(mA.overlapCount).toBe(0);
    expect(mB.overlapCount).toBe(0);
    expect(mA.maxDisplacementExisting).toBe(0);
    expect(mB.maxDisplacementExisting).toBe(0);
    // Candidate A keeps lower or competitive edge crossings and fast deterministic compute
    expect(mA.edgeCrossingCount).toBeLessThanOrEqual(mB.edgeCrossingCount + 10);

    // Also benchmark 1,056-node scale fixture
    const scale = buildScale1000DiffFixture();
    const unposScale: Graph = {
      nodes: scale.graph.nodes.map((n) => ({ ...n, x: null, y: null })),
      edges: scale.graph.edges,
    };
    const tScale0 = performance.now();
    const resScale = computeLayout({ graph: unposScale, mode: "incremental", candidate: "hybrid_spine" });
    const scaleMs = performance.now() - tScale0;
    expect(resScale.positions.size).toBe(unposScale.nodes.length);
    expect(scaleMs).toBeLessThan(2000);
  });
});
