import type { ExplorationEdge, ExplorationNode, Graph } from "../domain/types";
import { COLLISION_PADDING, resolveBounds } from "./bounds";
import { layoutCandidateA } from "./candidateA";
import { layoutCandidateB } from "./candidateB";
import {
  breakCyclesDeterministically,
  countEdgeCrossings,
  countPairwiseOverlaps,
  findCollisionFreeGroupOffset,
  findCollisionFreeSlot,
  overlapsAny,
} from "./collision";
import {
  normalizeDomain,
  snap4,
  stableEdgeCompare,
  stableNodeCompare,
  type EdgeRoutingResult,
  type HandleSide,
  type LayoutInput,
  type LayoutMetrics,
  type LayoutResult,
  type NodeBounds,
  type Point,
  type Rect,
} from "./types";

/**
 * Pure, deterministic Hybrid Layout Engine.
 *
 * Invariants:
 * - I1: In `incremental` mode, every node with finite persisted `(x, y)` keeps its EXACT `(x, y)`.
 * - I2: Every node with `pinned === true` is an immovable hard constraint in ALL modes.
 * - I3: Newly placed and tidied nodes never overlap any existing/pinned or sibling measured AABB.
 * - I4: No random number generation, zero continuous animation, bit-identical output for identical input.
 */
export function computeLayout(input: LayoutInput): LayoutResult {
  const { graph, measuredBounds, mode, branchRootId, candidate = "hybrid_spine" } = input;
  const sortedNodes = [...graph.nodes].sort(stableNodeCompare);
  const sortedEdges = [...graph.edges].sort(stableEdgeCompare);
  const byId = new Map(sortedNodes.map((n) => [n.id, n]));

  const boundsMap = new Map<string, NodeBounds>();
  for (const n of sortedNodes) {
    boundsMap.set(n.id, resolveBounds(n, measuredBounds, "L3_branch"));
  }

  const runCandidate = (subNodes: ExplorationNode[], subEdges: ExplorationEdge[]) =>
    candidate === "radial_sector"
      ? layoutCandidateB(subNodes, subEdges, boundsMap)
      : layoutCandidateA(subNodes, subEdges, boundsMap);

  const spineEdgeIds = computeSpineEdges(sortedNodes, sortedEdges);

  // Determine which nodes are fixed vs movable for this mode
  const fixedIds = new Set<string>();
  const movableIds = new Set<string>();

  if (mode === "incremental") {
    for (const n of sortedNodes) {
      if (hasValidCoords(n)) fixedIds.add(n.id);
      else movableIds.add(n.id);
    }
  } else if (mode === "tidy_full") {
    for (const n of sortedNodes) {
      if (n.pinned && hasValidCoords(n)) fixedIds.add(n.id);
      else movableIds.add(n.id);
    }
  } else if (mode === "tidy_branch") {
    const targetBranch = collectBranchNodes(sortedNodes, sortedEdges, branchRootId);
    for (const n of sortedNodes) {
      if (targetBranch.has(n.id) && !n.pinned) movableIds.add(n.id);
      else if (hasValidCoords(n)) fixedIds.add(n.id);
      else movableIds.add(n.id);
    }
  }

  const positions = new Map<string, Point>();
  const obstacles: Rect[] = [];

  for (const id of fixedIds) {
    const n = byId.get(id)!;
    const pos = { x: n.x!, y: n.y! };
    positions.set(id, pos);
    const b = boundsMap.get(id)!;
    obstacles.push({ x: pos.x, y: pos.y, width: b.width, height: b.height });
  }

  // Fast path: nothing to move
  if (movableIds.size === 0) {
    return { positions, changedIds: [], spineEdgeIds };
  }

  // Fast path: no fixed anchors exist at all (fresh/unpositioned workspace or tidy_full with 0 pins)
  if (fixedIds.size === 0) {
    const full = runCandidate(sortedNodes, sortedEdges);
    const changedIds: string[] = [];
    for (const n of sortedNodes) {
      const p = full.positions.get(n.id) ?? { x: 0, y: 0 };
      positions.set(n.id, p);
      if (n.x !== p.x || n.y !== p.y) changedIds.push(n.id);
    }
    return { positions, changedIds, spineEdgeIds: full.spineEdgeIds.size > 0 ? full.spineEdgeIds : spineEdgeIds };
  }

  // Group movable nodes into connected components among themselves so cohesive branches stay structured.
  const movableNodes = sortedNodes.filter((n) => movableIds.has(n.id));
  const movableAdj = new Map<string, string[]>();
  for (const n of movableNodes) movableAdj.set(n.id, []);
  for (const e of sortedEdges) {
    if (movableIds.has(e.sourceId) && movableIds.has(e.targetId) && e.sourceId !== e.targetId) {
      movableAdj.get(e.sourceId)!.push(e.targetId);
      movableAdj.get(e.targetId)!.push(e.sourceId);
    }
  }

  const seenMovable = new Set<string>();
  const movableComponents: ExplorationNode[][] = [];
  for (const n of movableNodes) {
    if (seenMovable.has(n.id)) continue;
    const comp: ExplorationNode[] = [];
    const q = [n.id];
    seenMovable.add(n.id);
    while (q.length > 0) {
      const cur = q.shift()!;
      const nodeObj = byId.get(cur);
      if (nodeObj) comp.push(nodeObj);
      for (const nb of movableAdj.get(cur) ?? []) {
        if (!seenMovable.has(nb)) {
          seenMovable.add(nb);
          q.push(nb);
        }
      }
    }
    comp.sort(stableNodeCompare);
    movableComponents.push(comp);
  }

  // Pre-compute domain bounding boxes of already-fixed nodes for domain-aware disconnected placement
  const domainAnchorBounds = (domain: string): { minX: number; maxX: number; minY: number; maxY: number } | null => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let found = false;
    for (const [id, p] of positions) {
      const n = byId.get(id);
      if (!n || normalizeDomain(n.domain) !== domain) continue;
      const b = boundsMap.get(id)!;
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x + b.width);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y + b.height);
      found = true;
    }
    return found ? { minX, maxX, minY, maxY } : null;
  };

  for (const comp of movableComponents) {
    const compIdSet = new Set(comp.map((n) => n.id));
    // Find connected already-positioned parents and children
    const attachedParents: ExplorationNode[] = [];
    const attachedChildren: ExplorationNode[] = [];
    for (const e of sortedEdges) {
      if (positions.has(e.sourceId) && compIdSet.has(e.targetId)) {
        const p = byId.get(e.sourceId);
        if (p) attachedParents.push(p);
      } else if (compIdSet.has(e.sourceId) && positions.has(e.targetId)) {
        const c = byId.get(e.targetId);
        if (c) attachedChildren.push(c);
      }
    }

    if (comp.length === 1) {
      // Single unpositioned node: place near parent(s) / children / domain lane
      const node = comp[0]!;
      const b = boundsMap.get(node.id)!;
      let target: Point;
      let dir: Point = { x: 1, y: 0 };

      if (attachedParents.length > 0) {
        const avgX = attachedParents.reduce((s, p) => s + positions.get(p.id)!.x + boundsMap.get(p.id)!.width, 0) / attachedParents.length;
        const avgY = attachedParents.reduce((s, p) => s + positions.get(p.id)!.y, 0) / attachedParents.length;
        target = { x: avgX + 76, y: avgY };
        dir = { x: 1, y: 0 };
      } else if (attachedChildren.length > 0) {
        const avgX = attachedChildren.reduce((s, c) => s + positions.get(c.id)!.x, 0) / attachedChildren.length;
        const avgY = attachedChildren.reduce((s, c) => s + positions.get(c.id)!.y, 0) / attachedChildren.length;
        target = { x: avgX - b.width - 76, y: avgY };
        dir = { x: -1, y: 0 };
      } else {
        const domBounds = domainAnchorBounds(normalizeDomain(node.domain));
        if (domBounds) {
          target = { x: domBounds.minX, y: domBounds.maxY + 72 };
          dir = { x: 1, y: 0.4 };
        } else {
          let globalMaxY = 0;
          let globalMinX = 0;
          for (const o of obstacles) {
            if (o.y + o.height > globalMaxY) globalMaxY = o.y + o.height;
            if (o.x < globalMinX) globalMinX = o.x;
          }
          target = { x: globalMinX, y: globalMaxY + 96 };
          dir = { x: 1, y: 0.3 };
        }
      }

      const slot = findCollisionFreeSlot(target, b, obstacles, dir, COLLISION_PADDING);
      positions.set(node.id, slot);
      obstacles.push({ x: slot.x, y: slot.y, width: b.width, height: b.height });
    } else {
      // Cohesive multi-node unpositioned subgraph: lay out internally first, then anchor as a unit.
      const compEdges = sortedEdges.filter((e) => compIdSet.has(e.sourceId) && compIdSet.has(e.targetId));
      const mini = runCandidate(comp, compEdges);
      const localRects: Rect[] = comp.map((n) => {
        const p = mini.positions.get(n.id) ?? { x: 0, y: 0 };
        const b = boundsMap.get(n.id)!;
        return { x: p.x, y: p.y, width: b.width, height: b.height };
      });

      let targetOffset: Point;
      let dir: Point = { x: 1, y: 0 };
      if (attachedParents.length > 0) {
        const maxRight = Math.max(...attachedParents.map((p) => positions.get(p.id)!.x + boundsMap.get(p.id)!.width));
        const avgY = attachedParents.reduce((s, p) => s + positions.get(p.id)!.y, 0) / attachedParents.length;
        targetOffset = { x: maxRight + 80, y: avgY };
        dir = { x: 1, y: 0.2 };
      } else if (attachedChildren.length > 0) {
        const minLeft = Math.min(...attachedChildren.map((c) => positions.get(c.id)!.x));
        const avgY = attachedChildren.reduce((s, c) => s + positions.get(c.id)!.y, 0) / attachedChildren.length;
        const miniW = Math.max(...localRects.map((r) => r.x + r.width), 200);
        targetOffset = { x: minLeft - miniW - 80, y: avgY };
        dir = { x: -1, y: 0.2 };
      } else {
        const domBounds = domainAnchorBounds(normalizeDomain(comp[0]!.domain));
        if (domBounds) {
          targetOffset = { x: domBounds.minX, y: domBounds.maxY + 84 };
          dir = { x: 0.3, y: 1 };
        } else {
          let globalMaxY = 0;
          for (const o of obstacles) {
            if (o.y + o.height > globalMaxY) globalMaxY = o.y + o.height;
          }
          targetOffset = { x: 0, y: globalMaxY + 112 };
          dir = { x: 0.2, y: 1 };
        }
      }

      const offset = findCollisionFreeGroupOffset(localRects, targetOffset, obstacles, dir, COLLISION_PADDING);
      for (const n of comp) {
        const lp = mini.positions.get(n.id) ?? { x: 0, y: 0 };
        const b = boundsMap.get(n.id)!;
        const placed = { x: snap4(lp.x + offset.x), y: snap4(lp.y + offset.y) };
        positions.set(n.id, placed);
        obstacles.push({ x: placed.x, y: placed.y, width: b.width, height: b.height });
      }
    }
  }

  const changedIds: string[] = [];
  for (const n of sortedNodes) {
    const p = positions.get(n.id);
    if (!p) continue;
    if (n.x !== p.x || n.y !== p.y) changedIds.push(n.id);
  }

  return { positions, changedIds, spineEdgeIds };
}

/**
 * Single-shot post-measure verification pass (Spec §4.2):
 * Only checks `newlyPlacedIds` against measured DOM AABBs; already-persisted nodes never move.
 */
export function verifyMeasuredBounds(
  graph: Graph,
  positions: ReadonlyMap<string, Point>,
  measuredBounds: ReadonlyMap<string, NodeBounds>,
  newlyPlacedIds: ReadonlySet<string>,
): { positions: Map<string, Point>; nudgedIds: string[] } {
  const result = new Map(positions);
  const nudgedIds: string[] = [];
  if (newlyPlacedIds.size === 0) return { positions: result, nudgedIds };

  const fixedObstacles: Rect[] = [];
  for (const n of graph.nodes) {
    if (newlyPlacedIds.has(n.id)) continue;
    const p = result.get(n.id);
    if (!p) continue;
    const b = resolveBounds(n, measuredBounds, "L3_branch");
    fixedObstacles.push({ x: p.x, y: p.y, width: b.width, height: b.height });
  }

  const sortedNew = graph.nodes.filter((n) => newlyPlacedIds.has(n.id)).sort(stableNodeCompare);
  for (const n of sortedNew) {
    const p = result.get(n.id);
    if (!p) continue;
    const b = resolveBounds(n, measuredBounds, "L3_branch");
    const rect: Rect = { x: p.x, y: p.y, width: b.width, height: b.height };
    if (overlapsAny(rect, fixedObstacles, COLLISION_PADDING)) {
      const nudged = findCollisionFreeSlot(p, b, fixedObstacles, { x: 1, y: 0.35 }, COLLISION_PADDING);
      result.set(n.id, nudged);
      nudgedIds.push(n.id);
      fixedObstacles.push({ x: nudged.x, y: nudged.y, width: b.width, height: b.height });
    } else {
      fixedObstacles.push(rect);
    }
  }

  return { positions: result, nudgedIds };
}

/**
 * Deterministic perimeter/multi-side edge routing based on relative node centers.
 * Eliminates rigid left-in / right-out spaghetti while keeping causal direction clear.
 */
export function routeEdgeHandles(
  edge: ExplorationEdge,
  sourceNode: ExplorationNode | undefined,
  targetNode: ExplorationNode | undefined,
  sourcePos: Point,
  targetPos: Point,
  sourceBounds: NodeBounds,
  targetBounds: NodeBounds,
  spineEdgeIds: ReadonlySet<string>,
  backEdgeIds: ReadonlySet<string>,
  incomingCount: number,
): EdgeRoutingResult {
  const sx = sourcePos.x + sourceBounds.width / 2;
  const sy = sourcePos.y + sourceBounds.height / 2;
  const tx = targetPos.x + targetBounds.width / 2;
  const ty = targetPos.y + targetBounds.height / 2;
  const dx = tx - sx;
  const dy = ty - sy;

  let sourceSide: HandleSide;
  let targetSide: HandleSide;

  if (Math.abs(dx) >= Math.abs(dy) * 0.72) {
    if (dx >= 0) {
      sourceSide = "right";
      targetSide = "left";
    } else {
      sourceSide = "left";
      targetSide = "right";
    }
  } else if (dy >= 0) {
    sourceSide = "bottom";
    targetSide = "top";
  } else {
    sourceSide = "top";
    targetSide = "bottom";
  }

  const isCrossDomain =
    sourceNode !== undefined &&
    targetNode !== undefined &&
    normalizeDomain(sourceNode.domain) !== normalizeDomain(targetNode.domain);
  const isBackEdge = backEdgeIds.has(edge.id);
  const isPrimarySpine = spineEdgeIds.has(edge.id) && !isCrossDomain && !isBackEdge && edge.type !== "similar_to";
  const isSecondaryParent = !isPrimarySpine && incomingCount > 1;

  return {
    sourceSide,
    targetSide,
    isPrimarySpine,
    isCrossDomain,
    isBackEdge,
    isSecondaryParent,
  };
}

/** Computes objective benchmark metrics for Candidate A vs Candidate B comparison. */
export function computeLayoutMetrics(
  candidate: string,
  graph: Graph,
  positions: ReadonlyMap<string, Point>,
  measuredBounds?: ReadonlyMap<string, NodeBounds>,
  computeMs = 0,
): LayoutMetrics {
  const boundsMap = new Map<string, NodeBounds>();
  const rects: Rect[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxDisplacementExisting = 0;

  for (const n of graph.nodes) {
    const b = resolveBounds(n, measuredBounds, "L3_branch");
    boundsMap.set(n.id, b);
    const p = positions.get(n.id);
    if (!p) continue;
    rects.push({ x: p.x, y: p.y, width: b.width, height: b.height });
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + b.width);
    maxY = Math.max(maxY, p.y + b.height);
    if (hasValidCoords(n)) {
      const dist = Math.hypot(p.x - n.x!, p.y - n.y!);
      if (dist > maxDisplacementExisting) maxDisplacementExisting = dist;
    }
  }

  return {
    candidate,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    overlapCount: countPairwiseOverlaps(rects, 0),
    edgeCrossingCount: countEdgeCrossings(graph.edges, positions, boundsMap),
    maxDisplacementExisting,
    computeMs: Math.round(computeMs * 100) / 100,
    boundingWidth: Number.isFinite(maxX - minX) ? Math.round(maxX - minX) : 0,
    boundingHeight: Number.isFinite(maxY - minY) ? Math.round(maxY - minY) : 0,
  };
}

function hasValidCoords(n: ExplorationNode): boolean {
  return n.x != null && n.y != null && Number.isFinite(n.x) && Number.isFinite(n.y);
}

function collectBranchNodes(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
  rootId?: string,
): Set<string> {
  const result = new Set<string>();
  if (!rootId) return result;
  const nodeIds = new Set(nodes.map((n) => n.id));
  if (!nodeIds.has(rootId)) return result;

  const outgoing = new Map<string, string[]>();
  for (const e of edges) {
    const list = outgoing.get(e.sourceId);
    if (list) list.push(e.targetId);
    else outgoing.set(e.sourceId, [e.targetId]);
  }

  const stack = [rootId];
  result.add(rootId);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const next of outgoing.get(cur) ?? []) {
      if (!result.has(next)) {
        result.add(next);
        stack.push(next);
      }
    }
  }
  return result;
}

export function computeSpineEdges(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
): Set<string> {
  const { dagEdges } = breakCyclesDeterministically(nodes, edges);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, ExplorationEdge[]>();
  for (const n of nodes) incoming.set(n.id, []);
  for (const e of dagEdges) {
    const s = byId.get(e.sourceId);
    const t = byId.get(e.targetId);
    if (!s || !t) continue;
    if (normalizeDomain(s.domain) === normalizeDomain(t.domain) && e.type !== "similar_to") {
      incoming.get(e.targetId)?.push(e);
    }
  }
  const spine = new Set<string>();
  for (const [, inc] of incoming) {
    if (inc.length > 0) spine.add(inc[0]!.id);
  }
  return spine;
}
