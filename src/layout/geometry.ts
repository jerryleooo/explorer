import { LayoutInvariantError, type Box, type Point } from "./types";

export const GRID = 4;
/** Clear space required between a movable card and anything else (invariant I3). */
export const MARGIN = 16;
/** Coordinates beyond this are corrupt input rather than a large map. */
const LIMIT = 1e9;

export const snap = (v: number): number => Math.round(v / GRID) * GRID + 0;
export const floorGrid = (v: number): number => Math.floor(v / GRID) * GRID + 0;
export const ceilGrid = (v: number): number => Math.ceil(v / GRID) * GRID + 0;

/** Deterministic, locale-independent string order. */
export const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function collides(a: Box, b: Box, margin = MARGIN): boolean {
  return (
    a.x < b.x + b.width + margin &&
    b.x < a.x + a.width + margin &&
    a.y < b.y + b.height + margin &&
    b.y < a.y + a.height + margin
  );
}

export function assertUsableBox(box: Box): void {
  const ok =
    [box.x, box.y, box.width, box.height].every((v) => Number.isFinite(v) && Math.abs(v) <= LIMIT) &&
    box.width > 0 &&
    box.height > 0;
  if (!ok) throw new LayoutInvariantError(`Unusable geometry for ${box.id}`);
}

const CELL = 320;
/** Boxes covering more cells than this are scanned linearly instead of being bucketed. */
const MAX_CELLS = 64;

/**
 * Uniform-grid index over boxes. Boxes are mutable, so remove one before moving it and add it again.
 * Query results are sorted by id so nothing depends on insertion history.
 */
export class BoxIndex {
  private cells = new Map<string, Set<Box>>();
  private large = new Set<Box>();

  constructor(boxes: Iterable<Box> = []) {
    for (const b of boxes) this.add(b);
  }

  private keys(x0: number, y0: number, x1: number, y1: number): string[] | null {
    const cx0 = Math.floor(x0 / CELL);
    const cx1 = Math.floor(x1 / CELL);
    const cy0 = Math.floor(y0 / CELL);
    const cy1 = Math.floor(y1 / CELL);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS) return null;
    const keys: string[] = [];
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) keys.push(`${cx},${cy}`);
    return keys;
  }

  add(box: Box): void {
    const keys = this.keys(box.x, box.y, box.x + box.width, box.y + box.height);
    if (!keys) {
      this.large.add(box);
      return;
    }
    for (const k of keys) {
      const cell = this.cells.get(k);
      if (cell) cell.add(box);
      else this.cells.set(k, new Set([box]));
    }
  }

  remove(box: Box): void {
    if (this.large.delete(box)) return;
    for (const k of this.keys(box.x, box.y, box.x + box.width, box.y + box.height) ?? []) this.cells.get(k)?.delete(box);
  }

  /** Every indexed box closer than `margin` to `probe`, excluding the probe itself. */
  collisions(probe: Box, margin = MARGIN): Box[] {
    const hits = new Set<Box>();
    const consider = (b: Box) => {
      if (b !== probe && b.id !== probe.id && collides(probe, b, margin)) hits.add(b);
    };
    const keys = this.keys(probe.x - margin, probe.y - margin, probe.x + probe.width + margin, probe.y + probe.height + margin);
    if (keys) for (const k of keys) this.cells.get(k)?.forEach(consider);
    else for (const cell of this.cells.values()) cell.forEach(consider);
    this.large.forEach(consider);
    return [...hits].sort((a, b) => compareIds(a.id, b.id));
  }
}

/** Throws unless every movable box clears all fixed boxes and every other movable box. */
export function assertZeroOverlap(movable: readonly Box[], fixed: readonly Box[], margin = MARGIN): void {
  const index = new BoxIndex(fixed);
  for (const box of movable) {
    assertUsableBox(box);
    const hit = index.collisions(box, margin)[0];
    if (hit) throw new LayoutInvariantError(`${box.id} overlaps ${hit.id}`);
    index.add(box);
  }
}

export function boundingBox(boxes: readonly Box[]): (Point & { width: number; height: number }) | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.width);
    y1 = Math.max(y1, b.y + b.height);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
