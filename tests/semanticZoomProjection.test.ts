import { describe, expect, test } from "vitest";
import {
  aggregateDiffForMap,
  buildSemanticProjection,
  computeOffscreenChanges,
  popNavigationContext,
  pushNavigationContext,
  resolveSemanticZoomLevel,
  ZOOM_THRESHOLDS,
  type NavigationContextSnapshot,
  type SemanticZoomLevel,
} from "../src/layout";
import { buildScale1000DiffFixture } from "./fixtures/scale1000DiffFixture";

describe("AC7: 1,056-node scale fixture — bounded overview DOM, lossless diff totals across L1-L4", () => {
  test("L1 Global Overview mounts <= 50 cluster super-nodes and 0 detailed cards while preserving 100% unique diff totals", () => {
    const { graph, diff } = buildScale1000DiffFixture();
    expect(graph.nodes.length).toBeGreaterThanOrEqual(1050);

    const posMap = new Map(graph.nodes.map((n) => [n.id, { x: n.x ?? 0, y: n.y ?? 0 }]));
    const l1 = buildSemanticProjection({
      graph,
      positions: posMap,
      level: "L1_global",
      viewMode: "diff",
      activeDomain: null,
      focusId: null,
      depth: 2,
      expanded: new Set(),
      collapsed: new Set(),
      diff,
    });

    // Bounded DOM at overview scale: 7 domain super-nodes (6 named + Unassigned), 0 detailed cards
    expect(l1.clusters.length).toBe(7);
    expect(l1.clusters.length).toBeLessThanOrEqual(50);
    expect(l1.mountedNodes.length).toBe(0);

    // Authoritative lossless unique diff totals
    const expectedUnique = new Set(diff.entries.map((e) => e.id)).size;
    expect(l1.diffRollup.totalUnique).toBe(expectedUnique);
    expect(l1.diffRollup.visibleUnique + l1.diffRollup.hiddenUnique).toBe(expectedUnique);

    // Sum of primary changeIds across all L1 clusters equals totalUnique (0 double-counting!)
    let sumClusterPrimary = 0;
    for (const c of l1.clusters) {
      sumClusterPrimary += c.diffBadge?.changeIds.size ?? 0;
    }
    expect(sumClusterPrimary).toBe(expectedUnique);

    // Both distant deep branches (Semiconductors & Robotics Control) + Unassigned show non-zero diff badges at L1
    const semi = l1.clusters.find((c) => c.domain === "Semiconductors")!;
    const robo = l1.clusters.find((c) => c.domain === "Robotics Control")!;
    const unassigned = l1.clusters.find((c) => c.domain === "Unassigned")!;
    expect(semi.diffBadge!.changeIds.size).toBe(4); // add, upd, rem node, rem edge
    expect(robo.diffBadge!.changeIds.size).toBe(3); // add, shared mp upd, frontier reopen
    expect(unassigned.diffBadge!.changeIds.size).toBe(1);

    // Cross-domain edge between Climate & Grid -> Market Economics is counted once in Climate & Grid and cross-referenced in Market Economics
    const climate = l1.clusters.find((c) => c.domain === "Climate & Grid")!;
    const market = l1.clusters.find((c) => c.domain === "Market Economics")!;
    expect(climate.diffBadge!.changeIds.size).toBe(1);
    expect(market.diffBadge!.crossClusterChangeIds.size).toBe(1);
  });

  test("L2 clusters and L3/L4 focused neighborhoods stay bounded and drill down to both distant deep branches + removed ghost", () => {
    const { graph, diff, targets } = buildScale1000DiffFixture();
    const posMap = new Map(graph.nodes.map((n) => [n.id, { x: n.x ?? 0, y: n.y ?? 0 }]));

    const l2 = buildSemanticProjection({
      graph,
      positions: posMap,
      level: "L2_cluster",
      viewMode: "diff",
      activeDomain: null,
      focusId: null,
      depth: 2,
      expanded: new Set(),
      collapsed: new Set(),
      diff,
    });
    expect(l2.mountedNodes.length).toBeLessThan(80);
    expect(l2.summaryCapsules.length).toBeGreaterThan(0);
    expect(l2.diffRollup.totalUnique).toBe(diff.entries.length);

    // Drill down to Region 1 (Semiconductors deep branch + historical removed ghost)
    const l3Region1 = buildSemanticProjection({
      graph,
      positions: posMap,
      level: "L3_branch",
      viewMode: "diff",
      activeDomain: "Semiconductors",
      focusId: targets.region1UpdatedId,
      depth: 2,
      expanded: new Set(),
      collapsed: new Set(),
      diff,
      comparisonMode: "diff",
    });
    expect(l3Region1.mountedNodes.length).toBeLessThan(80);
    expect(l3Region1.mountedNodes.some((n) => n.id === targets.region1DeepAddedId)).toBe(true);
    expect(l3Region1.ghosts.some((g) => g.id === targets.region1RemovedGhostId)).toBe(true);

    // Drill down to Region 2 (Robotics Control deep branch + shared multi-parent node + reopened frontier)
    const l3Region2 = buildSemanticProjection({
      graph,
      positions: posMap,
      level: "L3_branch",
      viewMode: "diff",
      activeDomain: "Robotics Control",
      focusId: targets.region2ParentBId,
      depth: 2,
      expanded: new Set(),
      collapsed: new Set(),
      diff,
      comparisonMode: "diff",
    });
    expect(l3Region2.mountedNodes.some((n) => n.id === targets.region2SharedMultiParentId)).toBe(true);
    expect(l3Region2.mountedNodes.some((n) => n.id === targets.region2DeepAddedId)).toBe(true);
    expect(l3Region2.mountedNodes.some((n) => n.id === targets.region2ReopenedFrontierId)).toBe(true);
  });
});

describe("AC8: Multi-parent/cycle rollup uniqueness, hysteresis, offscreen indicators, Back to Context & recovery", () => {
  test("shared multi-parent hidden change surfaces on BOTH collapsed parents with hasSharedBranch=true without inflating total", () => {
    const { graph, diff, targets } = buildScale1000DiffFixture();
    // Mount both parentA and parentB of the shared multi-parent node, but hide the shared node itself
    const renderedNodes = new Set([targets.region2ParentAId, targets.region2ParentBId]);
    const rollup = aggregateDiffForMap(graph, diff, renderedNodes, new Set(), new Set());

    const badgeA = rollup.byCollapsedAnchor.get(targets.region2ParentAId);
    const badgeB = rollup.byCollapsedAnchor.get(targets.region2ParentBId);
    expect(badgeA).toBeDefined();
    expect(badgeB).toBeDefined();
    expect(badgeA!.hiddenChangeIds.has("chg-r2-mp")).toBe(true);
    expect(badgeB!.hiddenChangeIds.has("chg-r2-mp")).toBe(true);
    expect(badgeA!.hasSharedBranch).toBe(true);
    expect(badgeB!.hasSharedBranch).toBe(true);

    // Global totals remain exact with zero double-counting
    expect(rollup.visibleUnique + rollup.hiddenUnique).toBe(rollup.totalUnique);
    expect(rollup.totalUnique).toBe(diff.entries.length);
  });

  test("edge-only and removal-only diffs reconcile uniquely with visible + hidden === totalUnique", () => {
    const { graph, diff } = buildScale1000DiffFixture();
    const edgeOnlyDiff = {
      ...diff,
      entries: diff.entries.filter((e) => e.kind === "edge_added"),
    };
    const rEdge = aggregateDiffForMap(graph, edgeOnlyDiff, new Set(["d1-s6", "d1-s9"]), new Set(), new Set());
    expect(rEdge.totalUnique).toBe(2);
    expect(rEdge.visibleUnique).toBe(0);
    expect(rEdge.hiddenUnique).toBe(2);

    const removalOnlyDiff = {
      ...diff,
      entries: diff.entries.filter((e) => e.kind === "node_removed" || e.kind === "edge_removed"),
    };
    const rRem = aggregateDiffForMap(graph, removalOnlyDiff, new Set(["d0-s11"]), new Set(), new Set());
    expect(rRem.totalUnique).toBe(2);
    expect(rRem.byCollapsedAnchor.get("d0-s11")?.removed).toBe(1);
    expect(rRem.visibleUnique + rRem.hiddenUnique).toBe(2);
  });

  test("incremental zoom sweep across T12, T23, T34 transitions monotonically with hysteresis (0 flicker)", () => {
    const order: Record<SemanticZoomLevel, number> = {
      L1_global: 1,
      L2_cluster: 2,
      L3_branch: 3,
      L4_detail: 4,
    };

    // Sweep upward from 0.20 to 1.40 in 0.02 steps: level must be non-decreasing
    let cur: SemanticZoomLevel = "L1_global";
    for (let z = 0.20; z <= 1.40; z += 0.02) {
      const next = resolveSemanticZoomLevel(z, cur);
      expect(order[next]).toBeGreaterThanOrEqual(order[cur]);
      cur = next;
    }
    expect(cur).toBe("L4_detail");

    // Sweep downward from 1.40 to 0.20 in 0.02 steps: level must be non-increasing
    for (let z = 1.40; z >= 0.20; z -= 0.02) {
      const next = resolveSemanticZoomLevel(z, cur);
      expect(order[next]).toBeLessThanOrEqual(order[cur]);
      cur = next;
    }
    expect(cur).toBe("L1_global");

    // Oscillating ±0.02 around T23 does NOT flicker
    let stay: SemanticZoomLevel = "L3_branch";
    for (let i = 0; i < 10; i++) {
      stay = resolveSemanticZoomLevel(ZOOM_THRESHOLDS.T23 + (i % 2 === 0 ? 0.02 : -0.02), stay);
      expect(stay).toBe("L3_branch");
    }
  });

  test("offscreen indicators detect out-of-viewport changes and Back to Context recovers disappeared/merged targets", () => {
    const { graph, diff } = buildScale1000DiffFixture();
    const posMap = new Map([
      ["n-left", { x: -800, y: 200 }],
      ["n-right", { x: 2400, y: 200 }],
      ["n-inside", { x: 300, y: 200 }],
    ]);
    const titles = new Map([
      ["n-left", "Left change"],
      ["n-right", "Right change"],
      ["n-inside", "Inside change"],
    ]);
    const indicators = computeOffscreenChanges(
      new Set(["n-left", "n-right", "n-inside"]),
      posMap,
      titles,
      { x: 0, y: 0, zoom: 1 },
      { width: 1000, height: 600 },
    );
    expect(indicators.map((i) => i.edge).sort()).toEqual(["left", "right"]);

    // Context stack push/pop + disappeared entity recovery via breadcrumb ancestor
    const snap: NavigationContextSnapshot = {
      camera: { x: -120, y: -80, zoom: 0.92 },
      semanticLevel: "L3_branch",
      viewMode: "diff",
      activeDomain: "Semiconductors",
      focusId: "deleted-node-xyz",
      depth: 2,
      expanded: ["d0-s1"],
      collapsed: ["d0-s4"],
      selectedNodeId: "deleted-node-xyz",
      breadcrumbPath: ["d0-s0", "d0-s1", "deleted-node-xyz"],
      lens: "changes_context",
      comparisonMode: "diff",
      label: "Before jump",
    };
    const stack = pushNavigationContext([], snap);
    const { nextStack, recovery } = popNavigationContext(stack, graph, diff);
    expect(nextStack).toHaveLength(0);
    expect(recovery).not.toBeNull();
    expect(recovery!.recoveredFocusId).toBe("d0-s1");
    expect(recovery!.snapshot.camera).toEqual({ x: -120, y: -80, zoom: 0.92 });
    expect(recovery!.snapshot.collapsed).toEqual(["d0-s4"]);
    expect(recovery!.notice).toContain("nearest surviving ancestor");
  });
});
