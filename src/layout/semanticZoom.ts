import { focusView, indexGraph } from "../domain/graph";
import type { ExplorationEdge, ExplorationNode, Graph, GraphDiff } from "../domain/types";
import { aggregateDiffForMap, type ClusterDiffBadge, type DiffRollupSummary, type RemovedGhostNode } from "./diffAggregation";
import {
  normalizeDomain,
  snap4,
  stableNodeCompare,
  type ComparisonMode,
  type GraphLens,
  type MapViewMode,
  type Point,
  type SemanticZoomLevel,
} from "./types";

export const ZOOM_THRESHOLDS = {
  T12: 0.34,
  T23: 0.60,
  T34: 1.15,
  HYSTERESIS: 0.04,
} as const;

export const LARGE_GRAPH_THRESHOLD = 160;
export const MAX_L2_ANCHORS_PER_DOMAIN = 6;

/**
 * Hysteresis state machine mapping continuous camera zoom `z` to one of the four
 * conceptual semantic zoom levels without boundary flicker.
 */
export function resolveSemanticZoomLevel(zoom: number, current: SemanticZoomLevel): SemanticZoomLevel {
  const { T12, T23, T34, HYSTERESIS: d } = ZOOM_THRESHOLDS;
  const z = Number.isFinite(zoom) ? zoom : 1;

  // Handle multi-level jumps cleanly while applying hysteresis around adjacent boundaries.
  if (current === "L1_global") {
    if (z >= T34 + d) return "L4_detail";
    if (z >= T23 + d) return "L3_branch";
    if (z >= T12 + d) return "L2_cluster";
    return "L1_global";
  }
  if (current === "L2_cluster") {
    if (z <= T12 - d) return "L1_global";
    if (z >= T34 + d) return "L4_detail";
    if (z >= T23 + d) return "L3_branch";
    return "L2_cluster";
  }
  if (current === "L3_branch") {
    if (z <= T12 - d) return "L1_global";
    if (z <= T23 - d) return "L2_cluster";
    if (z >= T34 + d) return "L4_detail";
    return "L3_branch";
  }
  // L4_detail
  if (z <= T12 - d) return "L1_global";
  if (z <= T23 - d) return "L2_cluster";
  if (z <= T34 - d) return "L3_branch";
  return "L4_detail";
}

export interface ClusterSuperNode {
  id: string;
  domain: string;
  nodeCount: number;
  frontierCount: number;
  topPreviewTitle: string;
  representativeNodeId: string;
  position: Point;
  diffBadge: ClusterDiffBadge | null;
}

export interface ClusterLinkEdge {
  id: string;
  sourceClusterId: string;
  targetClusterId: string;
  edgeCount: number;
  hasDiffChange: boolean;
}

export interface BranchSummaryCapsule {
  id: string;
  anchorNodeId: string;
  domain: string;
  hiddenNodeCount: number;
  hiddenFrontierCount: number;
  position: Point;
  diffCount: number;
  hasSharedBranch: boolean;
}

export interface CrossLinkPortal {
  id: string;
  targetNodeId: string;
  targetTitle: string;
  targetDomain: string;
  direction: "incoming" | "outgoing";
  edgeType: ExplorationEdge["type"];
  connectedVisibleId: string;
  position: Point;
}

export interface SemanticProjectionInput {
  graph: Graph;
  positions: ReadonlyMap<string, Point>;
  level: SemanticZoomLevel;
  viewMode: MapViewMode;
  activeDomain: string | null;
  focusId: string | null;
  depth: number;
  expanded: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  onlyFrontiers?: boolean;
  diff?: GraphDiff | null;
  comparisonMode?: ComparisonMode;
  lens?: GraphLens;
}

export interface SemanticProjectionResult {
  level: SemanticZoomLevel;
  /** L1 domain super-nodes (empty at L2/L3/L4) */
  clusters: ClusterSuperNode[];
  /** L1 inter-cluster edges */
  clusterEdges: ClusterLinkEdge[];
  /** L2/L3/L4 individual nodes to mount */
  mountedNodes: ExplorationNode[];
  /** L2/L3/L4 individual edges to mount */
  mountedEdges: ExplorationEdge[];
  /** L2 collapsed branch summary capsules */
  summaryCapsules: BranchSummaryCapsule[];
  /** L3/L4 cross-link context portals for edges pointing outside the visible neighborhood */
  portals: CrossLinkPortal[];
  /** Historical removed ghost nodes (only in diff / before comparison modes at L3/L4) */
  ghosts: RemovedGhostNode[];
  /** Hidden descendants count below each mounted node */
  hiddenBelow: Map<string, number>;
  /** Full lossless diff rollup reconciled against the canonical graph */
  diffRollup: DiffRollupSummary;
  /** Set of mounted node IDs that should be visually dimmed (e.g. unchanged context in Diff/Frontier view) */
  dimmedNodeIds: Set<string>;
}

/**
 * Bounded Map-Scale Semantic Projection.
 *
 * - L1_global: mounts ONLY domain super-nodes (0 detailed `.card` nodes) + bundled inter-cluster links.
 * - L2_cluster: mounts major topic anchors + collapsed branch summary capsules (deep leaves unmounted).
 * - L3_branch / L4_detail: mounts focused neighborhood (bounded on large graphs) + cross-link portals + ghosts.
 * - Always reconciles lossless `#6` diff counts against the full canonical graph.
 */
export function buildSemanticProjection(input: SemanticProjectionInput): SemanticProjectionResult {
  const {
    graph,
    positions,
    level,
    viewMode,
    activeDomain,
    focusId,
    depth,
    expanded,
    collapsed,
    onlyFrontiers = false,
    diff = null,
    comparisonMode = "diff",
    lens = "full",
  } = input;

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const index = indexGraph(graph);

  // ── L1: Global Domain / Cluster Overview (0 detailed cards mounted) ──────────
  if (level === "L1_global") {
    const emptyRendered = new Set<string>();
    const diffRollup = aggregateDiffForMap(graph, diff, emptyRendered, emptyRendered, emptyRendered, positions);

    const byDomain = new Map<string, ExplorationNode[]>();
    for (const n of graph.nodes) {
      const d = normalizeDomain(n.domain);
      const list = byDomain.get(d);
      if (list) list.push(n);
      else byDomain.set(d, [n]);
    }
    // Include domains that only have historical removed nodes in the active diff!
    for (const [d] of diffRollup.byCluster) {
      if (!byDomain.has(d)) byDomain.set(d, []);
    }

    const domainList = [...byDomain.entries()].sort((a, b) => {
      if (a[0] === "Unassigned" && b[0] !== "Unassigned") return 1;
      if (b[0] === "Unassigned" && a[0] !== "Unassigned") return -1;
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    });

    const clusters: ClusterSuperNode[] = [];
    const cols = Math.max(2, Math.ceil(Math.sqrt(domainList.length)));

    domainList.forEach(([domain, dNodes], idx) => {
      const sorted = [...dNodes].sort(stableNodeCompare);
      const frontiers = sorted.filter((n) => n.frontier !== null);
      const roots = sorted.filter((n) => (index.incoming.get(n.id) ?? []).length === 0);
      const rep = frontiers[0] ?? roots[0] ?? sorted[0];
      const badge = diffRollup.byCluster.get(domain) ?? null;

      // Arrange L1 clusters in a clean non-overlapping overview grid
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const pos = {
        x: snap4(col * 336 + (row % 2 === 1 ? 44 : 0)),
        y: snap4(row * 196),
      };

      clusters.push({
        id: `cluster:${domain}`,
        domain,
        nodeCount: dNodes.length,
        frontierCount: frontiers.length,
        topPreviewTitle: rep?.title ?? (badge?.removed ? `${badge.removed} removed` : "Empty domain"),
        representativeNodeId: rep?.id ?? badge?.firstTargetNodeId ?? "",
        position: pos,
        diffBadge: badge,
      });
    });

    // Bundle inter-domain cross-links
    const pairCounts = new Map<string, { src: string; tgt: string; count: number; hasDiff: boolean }>();
    const changedEdgeIds = new Set(diffRollup.byEdgeId.keys());
    for (const e of graph.edges) {
      const s = nodeById.get(e.sourceId);
      const t = nodeById.get(e.targetId);
      if (!s || !t) continue;
      const sd = normalizeDomain(s.domain);
      const td = normalizeDomain(t.domain);
      if (sd === td) continue;
      const key = `${sd}=>${td}`;
      const existing = pairCounts.get(key);
      if (existing) {
        existing.count++;
        if (changedEdgeIds.has(e.id)) existing.hasDiff = true;
      } else {
        pairCounts.set(key, { src: sd, tgt: td, count: 1, hasDiff: changedEdgeIds.has(e.id) });
      }
    }

    const clusterEdges: ClusterLinkEdge[] = [...pairCounts.entries()].map(([key, info]) => ({
      id: `clink:${key}`,
      sourceClusterId: `cluster:${info.src}`,
      targetClusterId: `cluster:${info.tgt}`,
      edgeCount: info.count,
      hasDiffChange: info.hasDiff,
    }));

    return {
      level,
      clusters,
      clusterEdges,
      mountedNodes: [],
      mountedEdges: [],
      summaryCapsules: [],
      portals: [],
      ghosts: [],
      hiddenBelow: new Map(),
      diffRollup,
      dimmedNodeIds: new Set(),
    };
  }

  // ── L2: Domain / Topic Clusters (major hubs + collapsed branch capsules) ───
  if (level === "L2_cluster") {
    const scopedNodes = activeDomain
      ? graph.nodes.filter((n) => normalizeDomain(n.domain) === normalizeDomain(activeDomain))
      : graph.nodes;

    const byDomain = new Map<string, ExplorationNode[]>();
    for (const n of scopedNodes) {
      const d = normalizeDomain(n.domain);
      const list = byDomain.get(d);
      if (list) list.push(n);
      else byDomain.set(d, [n]);
    }

    const anchorIds = new Set<string>();
    if (focusId && nodeById.has(focusId)) anchorIds.add(focusId);

    for (const [, dNodes] of byDomain) {
      // Score nodes: roots (inDeg=0), high-degree hubs, active frontiers, and nodes touched by diff
      const scored = dNodes
        .map((n) => {
          const inD = (index.incoming.get(n.id) ?? []).length;
          const outD = (index.outgoing.get(n.id) ?? []).length;
          let score = outD * 2 + (inD === 0 ? 10 : 0) + (n.frontier ? 6 : 0) + (n.type === "question" ? 4 : 0);
          if (n.id === focusId) score += 50;
          return { n, score };
        })
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : stableNodeCompare(a.n, b.n)));

      const cap = activeDomain ? Math.min(24, dNodes.length) : Math.min(MAX_L2_ANCHORS_PER_DOMAIN, dNodes.length);
      for (let i = 0; i < cap; i++) {
        anchorIds.add(scored[i]!.n.id);
      }
    }

    const mountedNodes = graph.nodes.filter((n) => anchorIds.has(n.id));
    const mountedEdges = graph.edges.filter((e) => anchorIds.has(e.sourceId) && anchorIds.has(e.targetId));
    const mountedEdgeIds = new Set(mountedEdges.map((e) => e.id));
    const diffRollup = aggregateDiffForMap(graph, diff, anchorIds, mountedEdgeIds, new Set(), positions);

    // Compute hidden descendant summary capsules beneath each L2 anchor
    const hiddenBelow = new Map<string, number>();
    const summaryCapsules: BranchSummaryCapsule[] = [];

    for (const anchor of mountedNodes) {
      const hidden = new Set<string>();
      const stack = (index.outgoing.get(anchor.id) ?? []).map((e) => e.targetId).filter((t) => !anchorIds.has(t));
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (hidden.has(cur) || anchorIds.has(cur)) continue;
        hidden.add(cur);
        for (const e of index.outgoing.get(cur) ?? []) stack.push(e.targetId);
      }
      if (hidden.size > 0) {
        hiddenBelow.set(anchor.id, hidden.size);
        let frontierCnt = 0;
        for (const hid of hidden) {
          if (nodeById.get(hid)?.frontier) frontierCnt++;
        }
        const aPos = positions.get(anchor.id) ?? { x: anchor.x ?? 0, y: anchor.y ?? 0 };
        const diffBadge = diffRollup.byCollapsedAnchor.get(anchor.id);
        summaryCapsules.push({
          id: `capsule:${anchor.id}`,
          anchorNodeId: anchor.id,
          domain: normalizeDomain(anchor.domain),
          hiddenNodeCount: hidden.size,
          hiddenFrontierCount: frontierCnt,
          position: { x: snap4(aPos.x + 250), y: snap4(aPos.y + 8) },
          diffCount: diffBadge?.hiddenChangeIds.size ?? 0,
          hasSharedBranch: diffBadge?.hasSharedBranch ?? false,
        });
      }
    }

    return {
      level,
      clusters: [],
      clusterEdges: [],
      mountedNodes,
      mountedEdges,
      summaryCapsules,
      portals: [],
      ghosts: [],
      hiddenBelow,
      diffRollup,
      dimmedNodeIds: new Set(),
    };
  }

  // ── L3 / L4: Focused Exploration Branch & Detail ───────────────────────────
  let effectiveFocusId = focusId && nodeById.has(focusId) ? focusId : null;
  let visible = new Set<string>();
  let hiddenBelow = new Map<string, number>();

  // On large graphs (>= LARGE_GRAPH_THRESHOLD), always bound L3/L4 to a focused neighborhood
  // rather than mounting 1,000+ DOM cards at once.
  const isLargeGraph = graph.nodes.length >= LARGE_GRAPH_THRESHOLD;

  if (effectiveFocusId) {
    const fv = focusView(graph, effectiveFocusId, { depth, expanded, collapsed });
    visible = fv.visible;
    hiddenBelow = fv.hiddenBelow;
  } else if (activeDomain) {
    const domNodes = graph.nodes.filter((n) => normalizeDomain(n.domain) === normalizeDomain(activeDomain));
    if (domNodes.length >= LARGE_GRAPH_THRESHOLD) {
      const seed = domNodes.find((n) => n.frontier) ?? domNodes[0];
      if (seed) {
        effectiveFocusId = seed.id;
        const fv = focusView(graph, seed.id, { depth, expanded, collapsed });
        visible = fv.visible;
        hiddenBelow = fv.hiddenBelow;
      }
    } else {
      visible = applyCollapsesToSet(graph, new Set(domNodes.map((n) => n.id)), collapsed);
      hiddenBelow = computeHiddenBelowForSet(graph, visible);
    }
  } else if (isLargeGraph) {
    const seed = graph.nodes.find((n) => n.frontier) ?? graph.nodes[0];
    if (seed) {
      effectiveFocusId = seed.id;
      const fv = focusView(graph, seed.id, { depth, expanded, collapsed });
      visible = fv.visible;
      hiddenBelow = fv.hiddenBelow;
    }
  } else {
    visible = applyCollapsesToSet(graph, new Set(graph.nodes.map((n) => n.id)), collapsed);
    hiddenBelow = computeHiddenBelowForSet(graph, visible);
  }

  // Frontier-only filter or Frontier view mode emphasis
  const dimmedNodeIds = new Set<string>();
  if (onlyFrontiers) {
    for (const id of [...visible]) {
      const n = nodeById.get(id);
      if (n && !n.frontier && id !== effectiveFocusId) visible.delete(id);
    }
  } else if (viewMode === "frontier") {
    for (const id of visible) {
      const n = nodeById.get(id);
      if (n && !n.frontier && n.status !== "blocked") dimmedNodeIds.add(id);
    }
  }

  // Compute initial diff rollup to support Diff Lens filtering & ghost placement
  const preliminaryEdgeIds = new Set(
    graph.edges.filter((e) => visible.has(e.sourceId) && visible.has(e.targetId)).map((e) => e.id),
  );
  const preRollup = aggregateDiffForMap(graph, diff, visible, preliminaryEdgeIds, new Set(), positions);

  // Apply Graph Lens when in Diff view or lens !== "full"
  if (diff && lens !== "full") {
    const changedNodeIds = new Set<string>(preRollup.byNodeId.keys());
    for (const entry of diff.entries) {
      if (entry.kind === "edge_added" || entry.kind === "edge_changed" || entry.kind === "edge_removed") {
        changedNodeIds.add(entry.sourceId);
        changedNodeIds.add(entry.targetId);
      }
    }

    if (lens === "changes_only") {
      for (const id of [...visible]) {
        if (!changedNodeIds.has(id)) visible.delete(id);
      }
    } else if (lens === "changes_context") {
      const contextSet = new Set<string>(changedNodeIds);
      for (const cid of changedNodeIds) {
        for (const e of index.incoming.get(cid) ?? []) contextSet.add(e.sourceId);
        for (const e of index.outgoing.get(cid) ?? []) contextSet.add(e.targetId);
      }
      for (const id of [...visible]) {
        if (!contextSet.has(id)) visible.delete(id);
      }
    }
  }

  // In Diff view, dim unchanged context nodes softly so changes stand out
  if (viewMode === "diff" && diff) {
    const changedNodeIds = new Set<string>(preRollup.byNodeId.keys());
    for (const entry of diff.entries) {
      if (entry.kind === "edge_added" || entry.kind === "edge_changed" || entry.kind === "edge_removed") {
        changedNodeIds.add(entry.sourceId);
        changedNodeIds.add(entry.targetId);
      }
    }
    for (const id of visible) {
      if (!changedNodeIds.has(id)) dimmedNodeIds.add(id);
    }
  }

  // In "before" comparison mode, hide nodes that were newly added in this diff
  if (viewMode === "diff" && diff && comparisonMode === "before") {
    for (const entry of diff.entries) {
      if (entry.kind === "node_added") visible.delete(entry.entityId);
    }
  }

  // Removed ghosts appear strictly in Diff / Before comparison modes when their neighbor or domain is in view
  const ghosts: RemovedGhostNode[] = [];
  const renderedGhostIds = new Set<string>();
  if (viewMode === "diff" && diff && (comparisonMode === "diff" || comparisonMode === "before")) {
    for (const g of preRollup.removedGhosts) {
      const neighborVisible = g.anchorNeighborId !== null && visible.has(g.anchorNeighborId);
      const domainMatch = !effectiveFocusId && (!activeDomain || normalizeDomain(activeDomain) === g.domain);
      if (neighborVisible || domainMatch) {
        ghosts.push(g);
        renderedGhostIds.add(g.id);
      }
    }
  }

  const mountedNodes = graph.nodes.filter((n) => visible.has(n.id));
  const mountedEdges = graph.edges.filter((e) => visible.has(e.sourceId) && visible.has(e.targetId));
  const mountedEdgeIds = new Set(mountedEdges.map((e) => e.id));

  // Cross-link context portals: edges connecting a visible node to a non-visible cross-domain or distant node
  const portals: CrossLinkPortal[] = [];
  const seenPortalTargets = new Set<string>();
  for (const e of graph.edges) {
    const sVis = visible.has(e.sourceId);
    const tVis = visible.has(e.targetId);
    if (sVis === tVis) continue;
    const visId = sVis ? e.sourceId : e.targetId;
    const extId = sVis ? e.targetId : e.sourceId;
    if (seenPortalTargets.has(extId)) continue;
    const extNode = nodeById.get(extId);
    const visNode = nodeById.get(visId);
    if (!extNode || !visNode) continue;
    // Show portals for cross-domain links or multi-parent incoming links
    const isCrossDomain = normalizeDomain(extNode.domain) !== normalizeDomain(visNode.domain);
    const isIncomingExternal = !sVis && tVis;
    if (!isCrossDomain && !isIncomingExternal) continue;
    seenPortalTargets.add(extId);
    if (portals.length >= 12) break;

    const vPos = positions.get(visId) ?? { x: visNode.x ?? 0, y: visNode.y ?? 0 };
    portals.push({
      id: `portal:${extId}`,
      targetNodeId: extId,
      targetTitle: extNode.title,
      targetDomain: normalizeDomain(extNode.domain),
      direction: sVis ? "outgoing" : "incoming",
      edgeType: e.type,
      connectedVisibleId: visId,
      position: {
        x: snap4(sVis ? vPos.x + 296 : vPos.x - 236),
        y: snap4(vPos.y + ((portals.length % 3) - 1) * 56),
      },
    });
  }

  const diffRollup = aggregateDiffForMap(graph, diff, visible, mountedEdgeIds, renderedGhostIds, positions);

  return {
    level,
    clusters: [],
    clusterEdges: [],
    mountedNodes,
    mountedEdges,
    summaryCapsules: [],
    portals,
    ghosts,
    hiddenBelow,
    diffRollup,
    dimmedNodeIds,
  };
}

function applyCollapsesToSet(graph: Graph, base: Set<string>, collapsed: ReadonlySet<string>): Set<string> {
  if (collapsed.size === 0) return base;
  const index = indexGraph(graph);
  const hidden = new Set<string>();

  for (const cid of collapsed) {
    if (!base.has(cid)) continue;
    const stack = (index.outgoing.get(cid) ?? []).map((e) => e.targetId);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (hidden.has(cur) || cur === cid) continue;
      hidden.add(cur);
      for (const e of index.outgoing.get(cur) ?? []) stack.push(e.targetId);
    }
  }

  const result = new Set<string>();
  for (const id of base) {
    if (!hidden.has(id)) result.add(id);
  }
  return result;
}

function computeHiddenBelowForSet(graph: Graph, visible: ReadonlySet<string>): Map<string, number> {
  const index = indexGraph(graph);
  const hiddenBelow = new Map<string, number>();
  for (const id of visible) {
    const hidden = new Set<string>();
    const stack = (index.outgoing.get(id) ?? []).map((e) => e.targetId).filter((t) => !visible.has(t));
    while (stack.length > 0) {
      const t = stack.pop()!;
      if (hidden.has(t) || visible.has(t)) continue;
      hidden.add(t);
      for (const e of index.outgoing.get(t) ?? []) stack.push(e.targetId);
    }
    if (hidden.size > 0) hiddenBelow.set(id, hidden.size);
  }
  return hiddenBelow;
}
