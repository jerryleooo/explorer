import type { ExplorationEdge, ExplorationNode } from "../domain/types";
import { COLLISION_PADDING } from "./bounds";
import { breakCyclesDeterministically, findCollisionFreeSlot } from "./collision";
import { normalizeDomain, snap4, stableEdgeCompare, stableNodeCompare, type NodeBounds, type Point, type Rect } from "./types";

const RANK_GAP_X = 76;
const SIBLING_GAP_Y = 26;
const COMPONENT_GAP_Y = 72;
const CLUSTER_CORRIDOR_X = 156;
const CLUSTER_CORRIDOR_Y = 112;

export interface CandidateLayoutOutput {
  positions: Map<string, Point>;
  spineEdgeIds: Set<string>;
}

/**
 * Candidate A: Anchor-Constrained Directional Spine + Organic Fan.
 *
 * - Keeps CJK and English text aligned with forward causal reading order across 8–12+ levels.
 * - Uses measured/estimated variable node bounds (never uniform 240x92).
 * - Fans child branches proportional to subtree height with organic gentle staggering.
 * - Packs domain islands with explicit routing corridors for cross-domain curves.
 */
export function layoutCandidateA(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
  boundsMap: ReadonlyMap<string, NodeBounds>,
): CandidateLayoutOutput {
  const positions = new Map<string, Point>();
  const spineEdgeIds = new Set<string>();
  if (nodes.length === 0) return { positions, spineEdgeIds };

  const sortedNodes = [...nodes].sort(stableNodeCompare);
  const byId = new Map(sortedNodes.map((n) => [n.id, n]));

  // Group nodes by normalized domain (empty -> "Unassigned")
  const domainGroups = new Map<string, ExplorationNode[]>();
  for (const n of sortedNodes) {
    const d = normalizeDomain(n.domain);
    const list = domainGroups.get(d);
    if (list) list.push(n);
    else domainGroups.set(d, [n]);
  }

  // Sort domains: named domains by descending size then alphabetically, "Unassigned" last
  const domainEntries = [...domainGroups.entries()].sort((a, b) => {
    if (a[0] === "Unassigned" && b[0] !== "Unassigned") return 1;
    if (b[0] === "Unassigned" && a[0] !== "Unassigned") return -1;
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  // Layout each domain island locally first
  interface Island {
    domain: string;
    nodeIds: string[];
    localPos: Map<string, Point>;
    width: number;
    height: number;
  }

  const islands: Island[] = [];

  for (const [domain, domainNodes] of domainEntries) {
    const domainIdSet = new Set(domainNodes.map((n) => n.id));
    const domainEdges = edges
      .filter((e) => domainIdSet.has(e.sourceId) && domainIdSet.has(e.targetId))
      .sort(stableEdgeCompare);

    const { localPos, localSpine, width, height } = layoutDomainIsland(domainNodes, domainEdges, boundsMap, byId);
    for (const eid of localSpine) spineEdgeIds.add(eid);
    islands.push({ domain, nodeIds: domainNodes.map((n) => n.id), localPos, width, height });
  }

  // Pack domain islands into organic macro-rows with explicit cross-domain corridors.
  const maxRowWidth = islands.length <= 2 ? Infinity : Math.max(1680, Math.min(3400, Math.sqrt(nodes.length) * 320));
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (let i = 0; i < islands.length; i++) {
    const island = islands[i]!;
    if (cursorX > 0 && cursorX + island.width > maxRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + CLUSTER_CORRIDOR_Y;
      rowHeight = 0;
    }

    // Gentle organic vertical stagger on alternate islands so the macro map avoids rigid table alignment
    const staggerY = i % 2 === 1 && cursorX > 0 ? 24 : 0;

    for (const id of island.nodeIds) {
      const p = island.localPos.get(id)!;
      positions.set(id, {
        x: snap4(cursorX + p.x),
        y: snap4(cursorY + staggerY + p.y),
      });
    }

    cursorX += island.width + CLUSTER_CORRIDOR_X;
    rowHeight = Math.max(rowHeight, island.height + staggerY);
  }

  return { positions, spineEdgeIds };
}

function layoutDomainIsland(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
  boundsMap: ReadonlyMap<string, NodeBounds>,
  byId: ReadonlyMap<string, ExplorationNode>,
): { localPos: Map<string, Point>; localSpine: Set<string>; width: number; height: number } {
  const localPos = new Map<string, Point>();
  const localSpine = new Set<string>();

  // Split into connected components (undirected) within this domain
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    adj.get(e.sourceId)?.push(e.targetId);
    adj.get(e.targetId)?.push(e.sourceId);
  }

  const visited = new Set<string>();
  const connectedComponents: ExplorationNode[][] = [];
  const singletons: ExplorationNode[] = [];

  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const comp: ExplorationNode[] = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const nodeObj = byId.get(cur);
      if (nodeObj) comp.push(nodeObj);
      for (const nb of adj.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    comp.sort(stableNodeCompare);
    if (comp.length === 1) singletons.push(comp[0]!);
    else connectedComponents.push(comp);
  }

  // Largest components first for visual hierarchy
  connectedComponents.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    return stableNodeCompare(a[0]!, b[0]!);
  });

  let currentY = 0;
  let maxIslandWidth = 0;

  for (const comp of connectedComponents) {
    const compIds = new Set(comp.map((n) => n.id));
    const compEdges = edges.filter((e) => compIds.has(e.sourceId) && compIds.has(e.targetId));
    const res = layoutComponentSpine(comp, compEdges, boundsMap);
    for (const eid of res.spineIds) localSpine.add(eid);

    for (const [id, p] of res.positions) {
      localPos.set(id, { x: snap4(p.x), y: snap4(currentY + p.y) });
    }
    maxIslandWidth = Math.max(maxIslandWidth, res.width);
    currentY += res.height + COMPONENT_GAP_Y;
  }

  // Place disconnected singletons in a clean horizontal lane at the bottom of the domain island
  if (singletons.length > 0) {
    const laneWrapWidth = Math.max(maxIslandWidth, 880);
    let sx = 0;
    let sy = currentY;
    let rowH = 0;
    for (const s of singletons) {
      const b = boundsMap.get(s.id) ?? { width: 200, height: 68 };
      if (sx > 0 && sx + b.width > laneWrapWidth) {
        sx = 0;
        sy += rowH + SIBLING_GAP_Y;
        rowH = 0;
      }
      localPos.set(s.id, { x: snap4(sx), y: snap4(sy) });
      sx += b.width + 32;
      rowH = Math.max(rowH, b.height);
      maxIslandWidth = Math.max(maxIslandWidth, sx);
    }
    currentY = sy + rowH + COMPONENT_GAP_Y;
  }

  const height = Math.max(0, currentY - COMPONENT_GAP_Y);
  return { localPos, localSpine, width: maxIslandWidth, height };
}

function layoutComponentSpine(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
  boundsMap: ReadonlyMap<string, NodeBounds>,
): { positions: Map<string, Point>; spineIds: Set<string>; width: number; height: number } {
  const { dagEdges } = breakCyclesDeterministically(nodes, edges);

  const incoming = new Map<string, ExplorationEdge[]>();
  const outgoing = new Map<string, ExplorationEdge[]>();
  for (const n of nodes) {
    incoming.set(n.id, []);
    outgoing.set(n.id, []);
  }
  for (const e of dagEdges) {
    incoming.get(e.targetId)?.push(e);
    outgoing.get(e.sourceId)?.push(e);
  }

  // Topological rank assignment (Kahn's algorithm) so multi-parent nodes always sit forward of max(parentRank).
  const inDeg = new Map<string, number>();
  const rank = new Map<string, number>();
  const queue: string[] = [];

  for (const n of nodes) {
    const deg = incoming.get(n.id)?.length ?? 0;
    inDeg.set(n.id, deg);
    rank.set(n.id, 0);
    if (deg === 0) queue.push(n.id);
  }

  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topoOrder.push(u);
    const uRank = rank.get(u) ?? 0;
    for (const e of outgoing.get(u) ?? []) {
      const nextRank = Math.max(rank.get(e.targetId) ?? 0, uRank + 1);
      rank.set(e.targetId, nextRank);
      const rem = (inDeg.get(e.targetId) ?? 1) - 1;
      inDeg.set(e.targetId, rem);
      if (rem === 0) queue.push(e.targetId);
    }
  }
  // Defensive fallback for any node not reached
  for (const n of nodes) {
    if (!topoOrder.includes(n.id)) topoOrder.push(n.id);
  }

  // Build primary spine forest: each node with parents chooses its deepest-rank parent as primary spine parent.
  const spineIds = new Set<string>();
  const spineChildren = new Map<string, string[]>();
  const spineParent = new Map<string, string | null>();
  for (const n of nodes) {
    spineChildren.set(n.id, []);
    spineParent.set(n.id, null);
  }

  for (const id of topoOrder) {
    const inc = incoming.get(id) ?? [];
    if (inc.length === 0) continue;
    // Pick parent with highest rank (closest causal predecessor), breaking ties by edge order
    let best = inc[0]!;
    let bestRank = rank.get(best.sourceId) ?? 0;
    for (let i = 1; i < inc.length; i++) {
      const candidate = inc[i]!;
      const r = rank.get(candidate.sourceId) ?? 0;
      if (r > bestRank) {
        best = candidate;
        bestRank = r;
      }
    }
    spineParent.set(id, best.sourceId);
    spineIds.add(best.id);
    spineChildren.get(best.sourceId)!.push(id);
  }

  // Compute max column width per rank so rank X coordinates never overlap even with wide CJK titles
  const maxRank = Math.max(0, ...[...rank.values()]);
  const rankWidths = new Array<number>(maxRank + 1).fill(160);
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    const b = boundsMap.get(n.id) ?? { width: 200, height: 72 };
    rankWidths[r] = Math.max(rankWidths[r]!, b.width);
  }

  const rankX = new Array<number>(maxRank + 1).fill(0);
  for (let r = 1; r <= maxRank; r++) {
    rankX[r] = rankX[r - 1]! + rankWidths[r - 1]! + RANK_GAP_X;
  }

  // Compute subtree height along primary spine
  const subtreeHeight = new Map<string, number>();
  const computeSubtreeH = (id: string, stackSeen: Set<string>): number => {
    const cached = subtreeHeight.get(id);
    if (cached !== undefined) return cached;
    if (stackSeen.has(id)) return (boundsMap.get(id)?.height ?? 72);
    stackSeen.add(id);

    const b = boundsMap.get(id) ?? { width: 200, height: 72 };
    const kids = spineChildren.get(id) ?? [];
    if (kids.length === 0) {
      subtreeHeight.set(id, b.height);
      return b.height;
    }
    let totalKidsH = 0;
    for (let i = 0; i < kids.length; i++) {
      if (i > 0) totalKidsH += SIBLING_GAP_Y;
      totalKidsH += computeSubtreeH(kids[i]!, stackSeen);
    }
    const h = Math.max(b.height, totalKidsH);
    subtreeHeight.set(id, h);
    return h;
  };

  const roots = nodes.filter((n) => spineParent.get(n.id) === null).map((n) => n.id);
  for (const r of roots) computeSubtreeH(r, new Set());

  // Assign positions top-down along spine trees, then nudge multi-parent nodes toward parent median without overlapping.
  const rawPos = new Map<string, Point>();
  const placedRects: Rect[] = [];

  const placeSubtree = (id: string, topY: number, siblingIndex: number, siblingCount: number) => {
    const r = rank.get(id) ?? 0;
    const b = boundsMap.get(id) ?? { width: 200, height: 72 };
    const subH = subtreeHeight.get(id) ?? b.height;

    // Gentle organic fan offset: outer siblings step slightly forward (0..20px) for a natural branch arc
    const distFromCenter = siblingCount > 1 ? Math.abs(siblingIndex - (siblingCount - 1) / 2) : 0;
    const organicArcX = Math.min(24, Math.round(distFromCenter * 10));

    const idealX = snap4(rankX[r]! + organicArcX);
    const idealY = snap4(topY + (subH - b.height) / 2);

    const slot = findCollisionFreeSlot({ x: idealX, y: idealY }, b, placedRects, { x: 0, y: 1 }, COLLISION_PADDING);
    rawPos.set(id, slot);
    placedRects.push({ x: slot.x, y: slot.y, width: b.width, height: b.height });

    const kids = spineChildren.get(id) ?? [];
    let childY = topY;
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i]!;
      placeSubtree(kid, childY, i, kids.length);
      childY += (subtreeHeight.get(kid) ?? 72) + SIBLING_GAP_Y;
    }
  };

  let rootCursorY = 0;
  for (const r of roots) {
    placeSubtree(r, rootCursorY, 0, 1);
    rootCursorY += (subtreeHeight.get(r) ?? 72) + SIBLING_GAP_Y * 1.5;
  }

  // Normalize local origin to (0, 0) and compute exact bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    const p = rawPos.get(n.id) ?? { x: 0, y: 0 };
    const b = boundsMap.get(n.id) ?? { width: 200, height: 72 };
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x + b.width > maxX) maxX = p.x + b.width;
    if (p.y + b.height > maxY) maxY = p.y + b.height;
  }

  const positions = new Map<string, Point>();
  for (const [id, p] of rawPos) {
    positions.set(id, { x: snap4(p.x - minX), y: snap4(p.y - minY) });
  }

  return {
    positions,
    spineIds,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}
