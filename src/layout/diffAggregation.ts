import type { DiffEntry, ExplorationEdge, ExplorationNode, Graph, GraphDiff } from "../domain/types";
import { normalizeDomain, type Point } from "./types";

export interface ClusterDiffBadge {
  domain: string;
  /** Unique change IDs whose primary ownership is in this domain cluster. */
  changeIds: Set<string>;
  /** Cross-domain edge change IDs referencing this domain as target (not double-counted globally). */
  crossClusterChangeIds: Set<string>;
  added: number;
  changed: number;
  removed: number;
  edges: number;
  frontiers: number;
  /** Representative target node ID to drill down to when clicking this badge. */
  firstTargetNodeId: string | null;
}

export interface AnchorDiffBadge {
  anchorId: string;
  hiddenChangeIds: Set<string>;
  /** True when at least one hidden change is reachable from another collapsed parent as well (multi-parent DAG). */
  hasSharedBranch: boolean;
  added: number;
  changed: number;
  removed: number;
  edges: number;
  frontiers: number;
}

export interface DiffNavigationRegion {
  id: string;
  domain: string;
  label: string;
  primaryNodeId: string;
  nodeIds: string[];
  ghostIds: string[];
  changeIds: string[];
  center: Point | null;
}

export interface RemovedGhostNode {
  id: string;
  before: ExplorationNode;
  domain: string;
  position: Point;
  anchorNeighborId: string | null;
}

export interface DiffRollupSummary {
  totalUnique: number;
  visibleUnique: number;
  hiddenUnique: number;
  visibleChangeIds: Set<string>;
  hiddenChangeIds: Set<string>;
  byCluster: Map<string, ClusterDiffBadge>;
  byCollapsedAnchor: Map<string, AnchorDiffBadge>;
  byNodeId: Map<string, DiffEntry[]>;
  byEdgeId: Map<string, DiffEntry[]>;
  removedGhosts: RemovedGhostNode[];
  removedEdges: ExplorationEdge[];
  regions: DiffNavigationRegion[];
}

export function emptyDiffRollup(): DiffRollupSummary {
  return {
    totalUnique: 0,
    visibleUnique: 0,
    hiddenUnique: 0,
    visibleChangeIds: new Set(),
    hiddenChangeIds: new Set(),
    byCluster: new Map(),
    byCollapsedAnchor: new Map(),
    byNodeId: new Map(),
    byEdgeId: new Map(),
    removedGhosts: [],
    removedEdges: [],
    regions: [],
  };
}

/**
 * Deterministic upward diff aggregation across arbitrary non-tree topologies
 * (multi-parent DAGs, cycles, cross-domain edges, historical removals, disconnected nodes,
 * and empty/"Unassigned" domains).
 *
 * Guarantees:
 * - `visibleUnique + hiddenUnique === totalUnique === new Set(diff.entries.map(e => e.id)).size`
 * - Zero double-counting across clusters or global totals.
 * - Multi-parent hidden changes surface on every collapsed parent anchor with `hasSharedBranch: true`.
 */
export function aggregateDiffForMap(
  graph: Graph,
  diff: GraphDiff | null | undefined,
  renderedNodeIds: ReadonlySet<string>,
  renderedEdgeIds: ReadonlySet<string>,
  renderedGhostIds: ReadonlySet<string> = new Set(),
  positions?: ReadonlyMap<string, Point>,
): DiffRollupSummary {
  if (!diff || diff.entries.length === 0) return emptyDiffRollup();

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const removedNodeById = new Map<string, ExplorationNode>();
  const removedEdges: ExplorationEdge[] = [];

  // First pass: index removed nodes & edges from #6 `entry.before` snapshots
  for (const entry of diff.entries) {
    if (entry.kind === "node_removed") {
      removedNodeById.set(entry.entityId, entry.before);
    } else if (entry.kind === "node_merged") {
      removedNodeById.set(entry.entityId, entry.before);
      for (const dropped of entry.droppedEdges) removedEdges.push(dropped);
    } else if (entry.kind === "edge_removed") {
      removedEdges.push(entry.before);
    }
  }

  // Build combined directed + undirected adjacency (live + historical removed edges)
  const combinedOut = new Map<string, string[]>();
  const combinedUndirected = new Map<string, Set<string>>();
  const addAdj = (u: string, v: string) => {
    const out = combinedOut.get(u);
    if (out) {
      if (!out.includes(v)) out.push(v);
    } else {
      combinedOut.set(u, [v]);
    }
    let su = combinedUndirected.get(u);
    if (!su) {
      su = new Set();
      combinedUndirected.set(u, su);
    }
    su.add(v);
    let sv = combinedUndirected.get(v);
    if (!sv) {
      sv = new Set();
      combinedUndirected.set(v, sv);
    }
    sv.add(u);
  };

  for (const e of graph.edges) addAdj(e.sourceId, e.targetId);
  for (const e of removedEdges) addAdj(e.sourceId, e.targetId);

  const resolveDomainOfNodeId = (id: string, fallback?: string | null): string => {
    const live = nodeById.get(id);
    if (live) return normalizeDomain(live.domain);
    const removed = removedNodeById.get(id);
    if (removed) return normalizeDomain(removed.domain);
    return normalizeDomain(fallback);
  };

  const byNodeId = new Map<string, DiffEntry[]>();
  const byEdgeId = new Map<string, DiffEntry[]>();
  const pushNodeEntry = (nodeId: string, entry: DiffEntry) => {
    const list = byNodeId.get(nodeId);
    if (list) list.push(entry);
    else byNodeId.set(nodeId, [entry]);
  };
  const pushEdgeEntry = (edgeId: string, entry: DiffEntry) => {
    const list = byEdgeId.get(edgeId);
    if (list) list.push(entry);
    else byEdgeId.set(edgeId, [entry]);
  };

  const allUniqueIds = new Set<string>();
  const visibleChangeIds = new Set<string>();
  const hiddenChangeIds = new Set<string>();
  const byCluster = new Map<string, ClusterDiffBadge>();

  const ensureCluster = (domain: string): ClusterDiffBadge => {
    let badge = byCluster.get(domain);
    if (!badge) {
      badge = {
        domain,
        changeIds: new Set(),
        crossClusterChangeIds: new Set(),
        added: 0,
        changed: 0,
        removed: 0,
        edges: 0,
        frontiers: 0,
        firstTargetNodeId: null,
      };
      byCluster.set(domain, badge);
    }
    return badge;
  };

  // Map each changeId -> associated node IDs (for branch rollup & region grouping)
  const changeNodes = new Map<string, string[]>();
  const entryById = new Map<string, DiffEntry>();

  for (const entry of diff.entries) {
    if (allUniqueIds.has(entry.id)) continue;
    allUniqueIds.add(entry.id);
    entryById.set(entry.id, entry);

    let primaryDomain = "Unassigned";
    let secondaryDomain: string | null = null;
    let isVisible = false;
    let associatedNodes: string[] = [];
    let targetNodeId: string | null = null;

    switch (entry.kind) {
      case "node_added":
        primaryDomain = normalizeDomain(entry.domain || entry.after.domain);
        isVisible = renderedNodeIds.has(entry.entityId);
        associatedNodes = [entry.entityId];
        targetNodeId = entry.entityId;
        pushNodeEntry(entry.entityId, entry);
        break;
      case "node_changed":
        primaryDomain = normalizeDomain(entry.domainAfter || entry.after.domain);
        isVisible = renderedNodeIds.has(entry.entityId);
        associatedNodes = [entry.entityId];
        targetNodeId = entry.entityId;
        pushNodeEntry(entry.entityId, entry);
        break;
      case "node_removed":
        primaryDomain = normalizeDomain(entry.domain || entry.before.domain);
        isVisible = renderedGhostIds.has(entry.entityId);
        associatedNodes = [entry.entityId];
        targetNodeId = entry.entityId;
        pushNodeEntry(entry.entityId, entry);
        break;
      case "node_merged":
        primaryDomain = normalizeDomain(entry.intoAfter?.domain || entry.domain || entry.before.domain);
        isVisible = renderedNodeIds.has(entry.mergedIntoId) || renderedGhostIds.has(entry.entityId);
        associatedNodes = [entry.mergedIntoId, entry.entityId];
        targetNodeId = entry.mergedIntoId;
        pushNodeEntry(entry.mergedIntoId, entry);
        pushNodeEntry(entry.entityId, entry);
        break;
      case "edge_added": {
        const sDom = resolveDomainOfNodeId(entry.sourceId, entry.sourceDomain);
        const tDom = resolveDomainOfNodeId(entry.targetId, entry.targetDomain);
        primaryDomain = sDom;
        if (tDom !== sDom) secondaryDomain = tDom;
        isVisible = renderedEdgeIds.has(entry.entityId);
        associatedNodes = [entry.sourceId, entry.targetId];
        targetNodeId = nodeById.has(entry.sourceId) ? entry.sourceId : entry.targetId;
        pushEdgeEntry(entry.entityId, entry);
        break;
      }
      case "edge_changed": {
        const sDom = resolveDomainOfNodeId(entry.sourceId);
        const tDom = resolveDomainOfNodeId(entry.targetId);
        primaryDomain = sDom;
        if (tDom !== sDom) secondaryDomain = tDom;
        isVisible = renderedEdgeIds.has(entry.entityId);
        associatedNodes = [entry.sourceId, entry.targetId];
        targetNodeId = nodeById.has(entry.sourceId) ? entry.sourceId : entry.targetId;
        pushEdgeEntry(entry.entityId, entry);
        break;
      }
      case "edge_removed": {
        const sDom = resolveDomainOfNodeId(entry.sourceId, entry.sourceDomain);
        const tDom = resolveDomainOfNodeId(entry.targetId, entry.targetDomain);
        primaryDomain = sDom;
        if (tDom !== sDom) secondaryDomain = tDom;
        isVisible = renderedEdgeIds.has(entry.entityId);
        associatedNodes = [entry.sourceId, entry.targetId];
        targetNodeId = nodeById.has(entry.sourceId) ? entry.sourceId : entry.targetId;
        pushEdgeEntry(entry.entityId, entry);
        break;
      }
      case "frontier_transition":
        primaryDomain = resolveDomainOfNodeId(entry.nodeId, entry.domain);
        isVisible = renderedNodeIds.has(entry.nodeId);
        associatedNodes = [entry.nodeId];
        targetNodeId = entry.nodeId;
        pushNodeEntry(entry.nodeId, entry);
        break;
      case "source_attached":
        primaryDomain = resolveDomainOfNodeId(entry.nodeId, entry.domain);
        isVisible = renderedNodeIds.has(entry.nodeId);
        associatedNodes = [entry.nodeId];
        targetNodeId = entry.nodeId;
        pushNodeEntry(entry.nodeId, entry);
        break;
    }

    changeNodes.set(entry.id, associatedNodes);
    if (isVisible) visibleChangeIds.add(entry.id);
    else hiddenChangeIds.add(entry.id);

    const cluster = ensureCluster(primaryDomain);
    if (!cluster.changeIds.has(entry.id)) {
      cluster.changeIds.add(entry.id);
      if (!cluster.firstTargetNodeId && targetNodeId) cluster.firstTargetNodeId = targetNodeId;
      bumpCategoryCount(cluster, entry.kind);
    }

    if (secondaryDomain && secondaryDomain !== primaryDomain) {
      const sec = ensureCluster(secondaryDomain);
      sec.crossClusterChangeIds.add(entry.id);
      if (!sec.firstTargetNodeId && associatedNodes[1]) sec.firstTargetNodeId = associatedNodes[1]!;
    }
  }

  // Build reverse index: nodeId -> hidden changeIds touching this node
  const hiddenChangesByNode = new Map<string, Set<string>>();
  for (const cid of hiddenChangeIds) {
    for (const nid of changeNodes.get(cid) ?? []) {
      let s = hiddenChangesByNode.get(nid);
      if (!s) {
        s = new Set();
        hiddenChangesByNode.set(nid, s);
      }
      s.add(cid);
    }
  }

  // Cycle-safe upward rollup for each rendered node that has hidden outgoing descendants
  const anchorReachable = new Map<string, Set<string>>();
  const changeAnchorCount = new Map<string, number>();

  for (const anchorId of renderedNodeIds) {
    const startChildren = (combinedOut.get(anchorId) ?? []).filter(
      (t) => !renderedNodeIds.has(t) && !renderedGhostIds.has(t),
    );
    if (startChildren.length === 0) continue;

    const visited = new Set<string>();
    const stack = [...startChildren];
    const foundChanges = new Set<string>();

    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur) || renderedNodeIds.has(cur) || renderedGhostIds.has(cur)) continue;
      visited.add(cur);

      const cids = hiddenChangesByNode.get(cur);
      if (cids) {
        for (const cid of cids) foundChanges.add(cid);
      }
      for (const nxt of combinedOut.get(cur) ?? []) {
        if (!visited.has(nxt) && !renderedNodeIds.has(nxt)) {
          stack.push(nxt);
        }
      }
    }

    if (foundChanges.size > 0) {
      anchorReachable.set(anchorId, foundChanges);
      for (const cid of foundChanges) {
        changeAnchorCount.set(cid, (changeAnchorCount.get(cid) ?? 0) + 1);
      }
    }
  }

  const byCollapsedAnchor = new Map<string, AnchorDiffBadge>();
  for (const [anchorId, cids] of anchorReachable) {
    const badge: AnchorDiffBadge = {
      anchorId,
      hiddenChangeIds: cids,
      hasSharedBranch: false,
      added: 0,
      changed: 0,
      removed: 0,
      edges: 0,
      frontiers: 0,
    };
    for (const cid of cids) {
      if ((changeAnchorCount.get(cid) ?? 0) > 1) badge.hasSharedBranch = true;
      const entry = entryById.get(cid);
      if (entry) bumpCategoryCount(badge, entry.kind);
    }
    byCollapsedAnchor.set(anchorId, badge);
  }

  // Resolve removed ghost positions from #6 `entry.before.{x, y}` or surviving historical neighbor
  const removedGhosts: RemovedGhostNode[] = [];
  for (const [gid, beforeNode] of removedNodeById) {
    const neighbors = [...(combinedUndirected.get(gid) ?? [])];
    const survivingNeighbor = neighbors.find((nid) => nodeById.has(nid)) ?? null;
    let pos: Point;
    if (beforeNode.x != null && beforeNode.y != null && Number.isFinite(beforeNode.x) && Number.isFinite(beforeNode.y)) {
      pos = { x: beforeNode.x, y: beforeNode.y };
    } else if (survivingNeighbor) {
      const nbPos = positions?.get(survivingNeighbor) ??
        (nodeById.get(survivingNeighbor)?.x != null && nodeById.get(survivingNeighbor)?.y != null
          ? { x: nodeById.get(survivingNeighbor)!.x!, y: nodeById.get(survivingNeighbor)!.y! }
          : { x: 0, y: 0 });
      pos = { x: nbPos.x + 260, y: nbPos.y + 44 };
    } else {
      pos = { x: 80, y: 80 };
    }
    removedGhosts.push({
      id: gid,
      before: beforeNode,
      domain: normalizeDomain(beforeNode.domain),
      position: pos,
      anchorNeighborId: survivingNeighbor,
    });
  }

  // Partition changed entities into coherent navigable regions for Focus on Changes / Next Region
  const regions = computeDiffRegions(
    diff.entries,
    nodeById,
    removedNodeById,
    combinedUndirected,
    positions,
  );

  return {
    totalUnique: allUniqueIds.size,
    visibleUnique: visibleChangeIds.size,
    hiddenUnique: hiddenChangeIds.size,
    visibleChangeIds,
    hiddenChangeIds,
    byCluster,
    byCollapsedAnchor,
    byNodeId,
    byEdgeId,
    removedGhosts,
    removedEdges,
    regions,
  };
}

function bumpCategoryCount(
  target: { added: number; changed: number; removed: number; edges: number; frontiers: number },
  kind: DiffEntry["kind"],
) {
  switch (kind) {
    case "node_added":
      target.added++;
      break;
    case "node_changed":
    case "source_attached":
      target.changed++;
      break;
    case "node_removed":
    case "node_merged":
      target.removed++;
      break;
    case "edge_added":
    case "edge_changed":
    case "edge_removed":
      target.edges++;
      break;
    case "frontier_transition":
      target.frontiers++;
      break;
  }
}

function computeDiffRegions(
  entries: ReadonlyArray<DiffEntry>,
  nodeById: ReadonlyMap<string, ExplorationNode>,
  removedNodeById: ReadonlyMap<string, ExplorationNode>,
  undirected: ReadonlyMap<string, Set<string>>,
  positions?: ReadonlyMap<string, Point>,
): DiffNavigationRegion[] {
  // Collect all changed entity node IDs and map each node -> change IDs
  const nodeChangeIds = new Map<string, Set<string>>();
  const addNodeChange = (nid: string, cid: string) => {
    let s = nodeChangeIds.get(nid);
    if (!s) {
      s = new Set();
      nodeChangeIds.set(nid, s);
    }
    s.add(cid);
  };

  for (const e of entries) {
    switch (e.kind) {
      case "node_added":
      case "node_changed":
      case "node_removed":
        addNodeChange(e.entityId, e.id);
        break;
      case "node_merged":
        addNodeChange(e.mergedIntoId, e.id);
        break;
      case "edge_added":
      case "edge_changed":
      case "edge_removed":
        addNodeChange(e.sourceId, e.id);
        addNodeChange(e.targetId, e.id);
        break;
      case "frontier_transition":
      case "source_attached":
        addNodeChange(e.nodeId, e.id);
        break;
    }
  }

  const changedIds = [...nodeChangeIds.keys()].sort();
  if (changedIds.length === 0) return [];
  const changedSet = new Set(changedIds);

  // Group changed nodes that are within 2 hops of each other in the SAME domain into one region.
  const domainOf = (id: string) =>
    normalizeDomain(nodeById.get(id)?.domain ?? removedNodeById.get(id)?.domain);

  const visited = new Set<string>();
  const regions: DiffNavigationRegion[] = [];

  for (const seed of changedIds) {
    if (visited.has(seed)) continue;
    const dom = domainOf(seed);
    const compNodes: string[] = [];
    const queue = [seed];
    visited.add(seed);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      compNodes.push(cur);

      // 1-hop and 2-hop search for other changed nodes in the same domain
      const hop1 = undirected.get(cur) ?? new Set<string>();
      for (const n1 of hop1) {
        if (changedSet.has(n1) && !visited.has(n1) && domainOf(n1) === dom) {
          visited.add(n1);
          queue.push(n1);
        } else if (domainOf(n1) === dom) {
          for (const n2 of undirected.get(n1) ?? new Set<string>()) {
            if (changedSet.has(n2) && !visited.has(n2) && domainOf(n2) === dom) {
              visited.add(n2);
              queue.push(n2);
            }
          }
        }
      }
    }

    compNodes.sort();
    const liveIds = compNodes.filter((id) => nodeById.has(id));
    const ghostIds = compNodes.filter((id) => !nodeById.has(id) && removedNodeById.has(id));
    const regionChanges = new Set<string>();
    for (const nid of compNodes) {
      for (const cid of nodeChangeIds.get(nid) ?? []) regionChanges.add(cid);
    }

    // Choose primary navigable node (prefer a live node, else surviving neighbor of ghost, else first id)
    let primaryNodeId = liveIds[0] ?? "";
    if (!primaryNodeId && ghostIds.length > 0) {
      const g = ghostIds[0]!;
      const survivingNb = [...(undirected.get(g) ?? [])].find((nid) => nodeById.has(nid));
      primaryNodeId = survivingNb ?? g;
    }
    if (!primaryNodeId) primaryNodeId = compNodes[0]!;

    // Compute spatial center if positions are available
    let sumX = 0;
    let sumY = 0;
    let cnt = 0;
    for (const id of liveIds) {
      const n = nodeById.get(id);
      const p = positions?.get(id) ?? (n?.x != null && n?.y != null ? { x: n.x, y: n.y } : null);
      if (p) {
        sumX += p.x;
        sumY += p.y;
        cnt++;
      }
    }
    const primaryTitle = nodeById.get(primaryNodeId)?.title ?? removedNodeById.get(primaryNodeId)?.title ?? primaryNodeId;
    regions.push({
      id: `region-${dom}-${primaryNodeId}`,
      domain: dom,
      label: `${dom}: ${primaryTitle.slice(0, 36)}`,
      primaryNodeId,
      nodeIds: liveIds,
      ghostIds,
      changeIds: [...regionChanges].sort(),
      center: cnt > 0 ? { x: Math.round(sumX / cnt), y: Math.round(sumY / cnt) } : null,
    });
  }

  regions.sort((a, b) => {
    if (a.domain !== b.domain) return a.domain.localeCompare(b.domain);
    return a.primaryNodeId.localeCompare(b.primaryNodeId);
  });

  return regions;
}
