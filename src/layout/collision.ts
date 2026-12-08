import type { ExplorationEdge, ExplorationNode } from "../domain/types";
import { COLLISION_PADDING } from "./bounds";
import { snap4, stableEdgeCompare, stableNodeCompare, type NodeBounds, type Point, type Rect } from "./types";

export function rectsOverlap(a: Rect, b: Rect, padding = COLLISION_PADDING): boolean {
  return (
    a.x < b.x + b.width + padding &&
    a.x + a.width + padding > b.x &&
    a.y < b.y + b.height + padding &&
    a.y + a.height + padding > b.y
  );
}

export function overlapsAny(candidate: Rect, obstacles: ReadonlyArray<Rect>, padding = COLLISION_PADDING): boolean {
  for (let i = 0; i < obstacles.length; i++) {
    if (rectsOverlap(candidate, obstacles[i]!, padding)) return true;
  }
  return false;
}

export function countPairwiseOverlaps(rects: ReadonlyArray<Rect>, padding = 0): number {
  let count = 0;
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (rectsOverlap(rects[i]!, rects[j]!, padding)) count++;
    }
  }
  return count;
}

/**
 * Deterministic collision-free slot finder expanding outward from `target`
 * along a preferred forward direction vector `(dirX, dirY)`.
 */
export function findCollisionFreeSlot(
  target: Point,
  bounds: NodeBounds,
  obstacles: ReadonlyArray<Rect>,
  preferredDir: Point = { x: 1, y: 0 },
  padding = COLLISION_PADDING,
): Point {
  const startX = snap4(target.x);
  const startY = snap4(target.y);
  if (!overlapsAny({ x: startX, y: startY, width: bounds.width, height: bounds.height }, obstacles, padding)) {
    return { x: startX, y: startY };
  }

  const len = Math.hypot(preferredDir.x, preferredDir.y) || 1;
  const ux = preferredDir.x / len;
  const uy = preferredDir.y / len;
  // Perpendicular vector
  const px = -uy;
  const py = ux;

  const stepX = Math.max(48, Math.round((bounds.width + padding) * 0.45));
  const stepY = Math.max(36, Math.round((bounds.height + padding) * 0.55));

  // Fan out along preferred forward direction first, then lateral & spiral rings.
  const angleOffsets = [0, 0.35, -0.35, 0.72, -0.72, 1.15, -1.15, 1.57, -1.57, 2.15, -2.15, Math.PI];

  for (let ring = 1; ring <= 48; ring++) {
    // First test clean forward-fan offsets along (u, p)
    for (let lat = 0; lat <= ring; lat++) {
      const signs = lat === 0 ? [0] : [1, -1];
      for (const s of signs) {
        const fwd = ring - lat * 0.35;
        const cx = snap4(startX + ux * fwd * stepX + px * s * lat * stepY);
        const cy = snap4(startY + uy * fwd * stepX + py * s * lat * stepY);
        if (!overlapsAny({ x: cx, y: cy, width: bounds.width, height: bounds.height }, obstacles, padding)) {
          return { x: cx, y: cy };
        }
      }
    }
    // Also test angular ring around target
    const rx = ring * stepX * 0.85;
    const ry = ring * stepY * 0.95;
    for (const a of angleOffsets) {
      const baseAngle = Math.atan2(uy, ux) + a;
      const cx = snap4(startX + Math.cos(baseAngle) * rx);
      const cy = snap4(startY + Math.sin(baseAngle) * ry);
      if (!overlapsAny({ x: cx, y: cy, width: bounds.width, height: bounds.height }, obstacles, padding)) {
        return { x: cx, y: cy };
      }
    }
  }

  // Deterministic guaranteed-clear fallback below the global bounding box
  let maxY = startY;
  for (const r of obstacles) {
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: startX, y: snap4(maxY + padding * 2) };
}

/**
 * Deterministic collision-free offset for an entire cohesive mini-subgraph
 * (e.g., an imported branch or draft tree), preserving internal relative positions.
 */
export function findCollisionFreeGroupOffset(
  localRects: ReadonlyArray<Rect>,
  targetOffset: Point,
  obstacles: ReadonlyArray<Rect>,
  preferredDir: Point = { x: 1, y: 0 },
  padding = COLLISION_PADDING,
): Point {
  if (localRects.length === 0) return { x: snap4(targetOffset.x), y: snap4(targetOffset.y) };

  const fitsAt = (ox: number, oy: number): boolean => {
    for (let i = 0; i < localRects.length; i++) {
      const r = localRects[i]!;
      if (overlapsAny({ x: r.x + ox, y: r.y + oy, width: r.width, height: r.height }, obstacles, padding)) {
        return false;
      }
    }
    return true;
  };

  const baseOx = snap4(targetOffset.x);
  const baseOy = snap4(targetOffset.y);
  if (fitsAt(baseOx, baseOy)) return { x: baseOx, y: baseOy };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of localRects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  const groupW = Math.max(160, maxX - minX);
  const groupH = Math.max(80, maxY - minY);

  const len = Math.hypot(preferredDir.x, preferredDir.y) || 1;
  const ux = preferredDir.x / len;
  const uy = preferredDir.y / len;
  const stepX = Math.max(64, Math.round(groupW * 0.35));
  const stepY = Math.max(56, Math.round(groupH * 0.45));
  const angles = [0, 0.45, -0.45, 0.9, -0.9, 1.57, -1.57, 2.3, -2.3, Math.PI];

  for (let ring = 1; ring <= 40; ring++) {
    for (const a of angles) {
      const theta = Math.atan2(uy, ux) + a;
      const ox = snap4(baseOx + Math.cos(theta) * ring * stepX);
      const oy = snap4(baseOy + Math.sin(theta) * ring * stepY);
      if (fitsAt(ox, oy)) return { x: ox, y: oy };
    }
  }

  let obsMaxY = 0;
  for (const o of obstacles) {
    if (o.y + o.height > obsMaxY) obsMaxY = o.y + o.height;
  }
  return { x: baseOx, y: snap4(obsMaxY + padding * 3 - minY) };
}

export interface CycleBreakResult {
  dagEdges: ExplorationEdge[];
  backEdgeIds: Set<string>;
}

/**
 * Deterministic DFS feedback-arc cycle breaking.
 * Does NOT discard edges from the graph — only marks back-edges so rank/layer
 * assignment is finite and deterministic on arbitrary directed cycles & self-loops.
 */
export function breakCyclesDeterministically(
  nodes: ReadonlyArray<ExplorationNode>,
  edges: ReadonlyArray<ExplorationEdge>,
): CycleBreakResult {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const sortedNodes = [...nodes].sort(stableNodeCompare);
  const sortedEdges = [...edges]
    .filter((e) => nodeIds.has(e.sourceId) && nodeIds.has(e.targetId))
    .sort(stableEdgeCompare);

  const outgoing = new Map<string, ExplorationEdge[]>();
  const inDegree = new Map<string, number>();
  for (const n of sortedNodes) {
    outgoing.set(n.id, []);
    inDegree.set(n.id, 0);
  }
  for (const e of sortedEdges) {
    if (e.sourceId === e.targetId) continue;
    outgoing.get(e.sourceId)!.push(e);
    inDegree.set(e.targetId, (inDegree.get(e.targetId) ?? 0) + 1);
  }

  // Visit roots (inDegree === 0) first in stable order, then remaining nodes.
  const order = [...sortedNodes].sort((a, b) => {
    const da = inDegree.get(a.id) ?? 0;
    const db = inDegree.get(b.id) ?? 0;
    if ((da === 0) !== (db === 0)) return da === 0 ? -1 : 1;
    return stableNodeCompare(a, b);
  });

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const backEdgeIds = new Set<string>();

  for (const e of sortedEdges) {
    if (e.sourceId === e.targetId) backEdgeIds.add(e.id);
  }

  const dfs = (startId: string) => {
    const stack: Array<{ id: string; idx: number }> = [{ id: startId, idx: 0 }];
    state.set(startId, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const outs = outgoing.get(top.id) ?? [];
      if (top.idx >= outs.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const edge = outs[top.idx++]!;
      const targetState = state.get(edge.targetId) ?? 0;
      if (targetState === 1) {
        backEdgeIds.add(edge.id);
      } else if (targetState === 0) {
        state.set(edge.targetId, 1);
        stack.push({ id: edge.targetId, idx: 0 });
      }
    }
  };

  for (const n of order) {
    if ((state.get(n.id) ?? 0) === 0) dfs(n.id);
  }

  const dagEdges = sortedEdges.filter((e) => !backEdgeIds.has(e.id));
  return { dagEdges, backEdgeIds };
}

/**
 * Counts geometric line-segment intersections between non-adjacent edges
 * (used for Candidate A vs Candidate B benchmark scoring).
 */
export function countEdgeCrossings(
  edges: ReadonlyArray<ExplorationEdge>,
  positions: ReadonlyMap<string, Point>,
  boundsMap: ReadonlyMap<string, NodeBounds>,
): number {
  const segments: Array<{ u: string; v: string; x1: number; y1: number; x2: number; y2: number }> = [];
  for (const e of edges) {
    const p1 = positions.get(e.sourceId);
    const p2 = positions.get(e.targetId);
    if (!p1 || !p2 || e.sourceId === e.targetId) continue;
    const b1 = boundsMap.get(e.sourceId) ?? { width: 200, height: 72 };
    const b2 = boundsMap.get(e.targetId) ?? { width: 200, height: 72 };
    segments.push({
      u: e.sourceId,
      v: e.targetId,
      x1: p1.x + b1.width / 2,
      y1: p1.y + b1.height / 2,
      x2: p2.x + b2.width / 2,
      y2: p2.y + b2.height / 2,
    });
  }

  let crossings = 0;
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i]!;
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j]!;
      if (a.u === b.u || a.u === b.v || a.v === b.u || a.v === b.v) continue;
      if (segmentsIntersect(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2)) {
        crossings++;
      }
    }
  }
  return crossings;
}

function ccw(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (cy - ay) * (bx - ax) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const d1 = ccw(ax, ay, bx, by, cx, cy);
  const d2 = ccw(ax, ay, bx, by, dx, dy);
  const d3 = ccw(cx, cy, dx, dy, ax, ay);
  const d4 = ccw(cx, cy, dx, dy, bx, by);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
