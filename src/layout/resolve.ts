/**
 * Phases 2 and 3 of the batch conflict resolver (§4.2). Phase 1 supplies the targets.
 */
import { BoxIndex, MARGIN, assertZeroOverlap, ceilGrid, compareIds, floorGrid, snap } from "./geometry";
import type { Box, NodeBounds, Point } from "./types";

export const MAX_PASSES = 64;

export interface Movable extends NodeBounds {
  id: string;
  target: Point;
  rank: number;
}

/** Smallest shift taking `m` clear of a fixed obstacle; ties favour the forward reading direction. */
function pushOut(m: Box, o: Box): Point {
  const right = ceilGrid(o.x + o.width + MARGIN);
  const down = ceilGrid(o.y + o.height + MARGIN);
  const up = floorGrid(o.y - m.height - MARGIN);
  const left = floorGrid(o.x - m.width - MARGIN);
  const options: Array<Point & { cost: number }> = [
    { x: right, y: m.y, cost: right - m.x },
    { x: m.x, y: down, cost: down - m.y },
    { x: m.x, y: up, cost: m.y - up },
    { x: left, y: m.y, cost: m.x - left },
  ];
  return options.reduce((best, c) => (c.cost < best.cost ? c : best));
}

/** Splits the separation of two movable boxes between them, the later-ranked one moving forward. */
function separate(a: Box & { rank: number }, b: Box & { rank: number }): void {
  const ahead = a.rank !== b.rank ? (a.rank > b.rank ? a : b) : compareIds(a.id, b.id) > 0 ? a : b;
  const behind = ahead === a ? b : a;
  const needX = behind.x + behind.width + MARGIN - ahead.x;
  const needY =
    ahead.y >= behind.y ? behind.y + behind.height + MARGIN - ahead.y : ahead.y + ahead.height + MARGIN - behind.y;
  // Horizontal separation only when it keeps the forward order and is cheaper.
  if (a.rank !== b.rank && needX <= needY) {
    const half = ceilGrid(needX / 2);
    ahead.x += half;
    behind.x -= half;
    return;
  }
  const half = ceilGrid(needY / 2);
  const down = ahead.y >= behind.y ? ahead : behind;
  const up = down === ahead ? behind : ahead;
  down.y += half;
  up.y -= half;
}

/**
 * The free 4px slot for a card of `size` nearest to `target` by ring (Chebyshev) distance.
 * Rings grow only to the next radius at which a blocking edge can stop blocking, so the search is
 * exact, and it terminates because everything beyond the obstacles' bounding box is free.
 * `from` skips rings already known to be full for this target and size.
 */
export function nearestFreeSlot(target: Point, size: NodeBounds, obstacles: BoxIndex, from = 0): Point {
  const tx = snap(target.x);
  const ty = snap(target.y);
  let r = from;
  for (;;) {
    let next = Infinity;
    const found: Array<Point & { order: number }> = [];
    const consider = (d: number) => {
      if (d > r && d < next) next = d;
    };
    // right, bottom, top, left: forward first.
    const sides = [
      { fixed: tx + r, vertical: true },
      { fixed: ty + r, vertical: false },
      { fixed: ty - r, vertical: false },
      { fixed: tx - r, vertical: true },
    ];
    sides.forEach((side, order) => {
      const centre = side.vertical ? ty : tx;
      for (const dir of [1, -1]) {
        let v = centre;
        while (Math.abs(v - centre) <= r) {
          const x = side.vertical ? side.fixed : v;
          const y = side.vertical ? v : side.fixed;
          const blockers = obstacles.collisions({ id: "\u0000probe", x, y, width: size.width, height: size.height });
          if (blockers.length === 0) {
            found.push({ x, y, order });
            break;
          }
          for (const o of blockers) {
            const left = floorGrid(o.x - size.width - MARGIN);
            const right = ceilGrid(o.x + o.width + MARGIN);
            const top = floorGrid(o.y - size.height - MARGIN);
            const bottom = ceilGrid(o.y + o.height + MARGIN);
            for (const d of [left - tx, right - tx]) consider(Math.abs(d));
            for (const d of [top - ty, bottom - ty]) consider(Math.abs(d));
            const edge = side.vertical ? (dir > 0 ? bottom : top) : dir > 0 ? right : left;
            v = dir > 0 ? Math.max(v, edge) : Math.min(v, edge);
          }
        }
      }
    });
    if (found.length > 0) {
      const cost = (p: Point) => Math.abs(p.x - tx) + Math.abs(p.y - ty);
      const best = found.reduce((a, b) => (cost(b) < cost(a) || (cost(b) === cost(a) && b.order < a.order) ? b : a));
      return { x: best.x, y: best.y };
    }
    r = next;
  }
}

export interface ResolveResult {
  positions: Map<string, Point>;
  passes: number;
  /** How many cards needed the exact ring placement. */
  fallbacks: number;
}

export function resolveOverlaps(movable: readonly Movable[], fixed: readonly Box[], maxPasses = MAX_PASSES): ResolveResult {
  const boxes = movable
    .map((m) => ({ id: m.id, width: m.width, height: m.height, rank: m.rank, x: snap(m.target.x), y: snap(m.target.y), target: m.target }))
    .sort((a, b) => compareIds(a.id, b.id));
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const obstacles = new BoxIndex(fixed);
  const moving = new BoxIndex(boxes);

  let passes = 0;
  while (passes < maxPasses) {
    // Pull back towards the target, halving each pass so it cannot sustain an oscillation.
    if (passes > 0) {
      const k = 0.5 ** passes;
      for (const m of boxes) {
        const dx = snap((m.target.x - m.x) * k);
        const dy = snap((m.target.y - m.y) * k);
        if (dx === 0 && dy === 0) continue;
        moving.remove(m);
        m.x += dx;
        m.y += dy;
        moving.add(m);
      }
    }
    passes++;
    let overlaps = 0;
    for (const m of boxes) {
      for (const o of obstacles.collisions(m)) {
        // An earlier shift may already have cleared this one.
        if (obstacles.collisions(m).every((c) => c !== o)) continue;
        overlaps++;
        const p = pushOut(m, o);
        moving.remove(m);
        m.x = p.x;
        m.y = p.y;
        moving.add(m);
      }
      for (const hit of moving.collisions(m)) {
        const other = byId.get(hit.id)!;
        if (compareIds(m.id, other.id) >= 0) continue;
        if (moving.collisions(m).every((c) => c !== hit)) continue;
        overlaps++;
        moving.remove(m);
        moving.remove(other);
        separate(m, other);
        moving.add(m);
        moving.add(other);
      }
    }
    if (overlaps === 0) break;
  }

  const residual = boxes
    .filter((m) => obstacles.collisions(m).length > 0 || moving.collisions(m).length > 0)
    .sort((a, b) => a.rank - b.rank || compareIds(a.id, b.id));
  const residualIds = new Set(residual.map((m) => m.id));
  const placed = new BoxIndex(fixed);
  for (const m of boxes) if (!residualIds.has(m.id)) placed.add(m);
  // Obstacles are only added here, so a repeated target and size can never find a nearer ring.
  const reached = new Map<string, number>();
  for (const m of residual) {
    const key = `${snap(m.target.x)},${snap(m.target.y)},${m.width},${m.height}`;
    const slot = nearestFreeSlot(m.target, m, placed, reached.get(key));
    reached.set(key, Math.max(Math.abs(slot.x - snap(m.target.x)), Math.abs(slot.y - snap(m.target.y))));
    m.x = slot.x;
    m.y = slot.y;
    placed.add(m);
  }

  assertZeroOverlap(boxes, fixed);
  return { positions: new Map(boxes.map((m) => [m.id, { x: m.x, y: m.y }])), passes, fallbacks: residual.length };
}
