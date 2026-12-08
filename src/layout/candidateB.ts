import type { ExplorationEdge, ExplorationNode } from "../domain/types";
import { COLLISION_PADDING } from "./bounds";
import { breakCyclesDeterministically, findCollisionFreeSlot } from "./collision";
import type { CandidateLayoutOutput } from "./candidateA";
import { normalizeDomain, snap4, stableEdgeCompare, stableNodeCompare, type NodeBounds, type Point, type Rect } from "./types";

const RING_STEP = 250;
const CLUSTER_GAP = 180;

/**
 * Candidate B: Radial / Sector Branch Fan + Chord Cross-Links.
 *
 * Implemented for the mandatory 2-prototype benchmark comparison (Spec §4.1, AC4):
 * - Focal/root questions occupy cluster centers; child branches radiate outward
 *   into angular sectors proportional to subtree leaf weight on concentric depth rings.
 * - Resolves AABB collisions deterministically outward so 0 overlaps occur.
 */
export function layoutCandidateB(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
  boundsMap: ReadonlyMap<string, NodeBounds>,
): CandidateLayoutOutput {
  const positions = new Map<string, Point>();
  const spineEdgeIds = new Set<string>();
  if (nodes.length === 0) return { positions, spineEdgeIds };

  const sortedNodes = [...nodes].sort(stableNodeCompare);
  const domainGroups = new Map<string, ExplorationNode[]>();
  for (const n of sortedNodes) {
    const d = normalizeDomain(n.domain);
    const list = domainGroups.get(d);
    if (list) list.push(n);
    else domainGroups.set(d, [n]);
  }

  const domainEntries = [...domainGroups.entries()].sort((a, b) => {
    if (a[0] === "Unassigned" && b[0] !== "Unassigned") return 1;
    if (b[0] === "Unassigned" && a[0] !== "Unassigned") return -1;
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  let macroX = 0;
  let macroY = 0;
  let macroRowH = 0;
  const maxMacroW = Math.max(1800, Math.sqrt(nodes.length) * 380);

  for (const [, domainNodes] of domainEntries) {
    const domainIds = new Set(domainNodes.map((n) => n.id));
    const domainEdges = edges
      .filter((e) => domainIds.has(e.sourceId) && domainIds.has(e.targetId))
      .sort(stableEdgeCompare);

    const { dagEdges } = breakCyclesDeterministically(domainNodes, domainEdges);

    // Build BFS spanning tree from root(s)
    const outgoing = new Map<string, ExplorationEdge[]>();
    const inDeg = new Map<string, number>();
    for (const n of domainNodes) {
      outgoing.set(n.id, []);
      inDeg.set(n.id, 0);
    }
    for (const e of dagEdges) {
      outgoing.get(e.sourceId)!.push(e);
      inDeg.set(e.targetId, (inDeg.get(e.targetId) ?? 0) + 1);
    }

    const roots = domainNodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    if (roots.length === 0 && domainNodes.length > 0) roots.push(domainNodes[0]!.id);

    const children = new Map<string, string[]>();
    for (const n of domainNodes) children.set(n.id, []);
    const visited = new Set<string>(roots);
    const queue = [...roots];

    while (queue.length > 0) {
      const u = queue.shift()!;
      for (const e of outgoing.get(u) ?? []) {
        if (!visited.has(e.targetId)) {
          visited.add(e.targetId);
          children.get(u)!.push(e.targetId);
          spineEdgeIds.add(e.id);
          queue.push(e.targetId);
        }
      }
    }
    // Attach any remaining unvisited nodes as additional roots
    for (const n of domainNodes) {
      if (!visited.has(n.id)) {
        visited.add(n.id);
        roots.push(n.id);
      }
    }

    const leafWeight = new Map<string, number>();
    const calcWeight = (id: string): number => {
      const kids = children.get(id) ?? [];
      if (kids.length === 0) {
        leafWeight.set(id, 1);
        return 1;
      }
      const w = kids.reduce((acc, k) => acc + calcWeight(k), 0);
      leafWeight.set(id, w);
      return w;
    };
    const totalWeight = roots.reduce((acc, r) => acc + calcWeight(r), 0) || 1;

    const localRaw = new Map<string, Point>();
    const placedRects: Rect[] = [];

    const placeRadial = (id: string, depth: number, startAngle: number, endAngle: number) => {
      const midAngle = (startAngle + endAngle) / 2;
      const radius = depth * RING_STEP;
      const b = boundsMap.get(id) ?? { width: 200, height: 72 };
      const idealX = snap4(Math.cos(midAngle) * radius - b.width / 2);
      const idealY = snap4(Math.sin(midAngle) * radius - b.height / 2);
      const dir = depth === 0 ? { x: 1, y: 0 } : { x: Math.cos(midAngle), y: Math.sin(midAngle) };
      const slot = findCollisionFreeSlot({ x: idealX, y: idealY }, b, placedRects, dir, COLLISION_PADDING);
      localRaw.set(id, slot);
      placedRects.push({ x: slot.x, y: slot.y, width: b.width, height: b.height });

      const kids = children.get(id) ?? [];
      const w = leafWeight.get(id) ?? 1;
      let cursorAngle = startAngle;
      for (const kid of kids) {
        const kw = leafWeight.get(kid) ?? 1;
        const span = ((endAngle - startAngle) * kw) / w;
        placeRadial(kid, depth + 1, cursorAngle, cursorAngle + span);
        cursorAngle += span;
      }
    };

    if (roots.length === 1) {
      placeRadial(roots[0]!, 0, 0, Math.PI * 2);
    } else {
      let angle = 0;
      for (const r of roots) {
        const span = (Math.PI * 2 * (leafWeight.get(r) ?? 1)) / totalWeight;
        placeRadial(r, 1, angle, angle + span);
        angle += span;
      }
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of domainNodes) {
      const p = localRaw.get(n.id) ?? { x: 0, y: 0 };
      const b = boundsMap.get(n.id) ?? { width: 200, height: 72 };
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + b.width);
      maxY = Math.max(maxY, p.y + b.height);
    }

    const islandW = Math.max(0, maxX - minX);
    const islandH = Math.max(0, maxY - minY);
    if (macroX > 0 && macroX + islandW > maxMacroW) {
      macroX = 0;
      macroY += macroRowH + CLUSTER_GAP;
      macroRowH = 0;
    }

    for (const [id, p] of localRaw) {
      positions.set(id, {
        x: snap4(macroX + p.x - minX),
        y: snap4(macroY + p.y - minY),
      });
    }

    macroX += islandW + CLUSTER_GAP;
    macroRowH = Math.max(macroRowH, islandH);
  }

  return { positions, spineEdgeIds };
}
