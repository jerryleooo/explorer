/** Candidate A: a left-to-right reasoning spine whose children fan out in proportion to their subtrees. */
import { preorder, type Branch, type BranchLayout } from "./branch";
import type { Point } from "./types";

const COLUMN_GAP = 96;
const ROW_GAP = 24;
/** Outer children of a fan sit up to this much closer to their parent, so siblings read as an arc. */
const FAN_BOW = 28;
/** More leaf children than this wrap into sub-columns instead of one very tall stack. */
const LEAF_COLUMN = 8;

interface Fan {
  /** Children with their own subtrees (or all children when few), stacked vertically. */
  stacked: string[];
  /** A wide set of leaves packed into a grid under the stacked children. */
  grid: string[];
}

/**
 * Reorders siblings (and roots) towards the other cards their subtrees connect to, which shortens
 * cross-links and untangles multiple parents.
 */
function reorder(branch: Branch, positions: ReadonlyMap<string, Point>): Branch {
  const centre = (id: string) => positions.get(id)!.y + branch.size(id).height / 2;
  const order = preorder(branch);
  const pull = new Map<string, { sum: number; count: number }>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    const total = { sum: 0, count: 0 };
    for (const other of branch.links(id)) {
      total.sum += centre(other);
      total.count++;
    }
    for (const kid of branch.children(id)) {
      total.sum += pull.get(kid)!.sum;
      total.count += pull.get(kid)!.count;
    }
    pull.set(id, total);
  }
  const key = (id: string) => (pull.get(id)!.count > 0 ? pull.get(id)!.sum / pull.get(id)!.count : centre(id));
  const sorted = (ids: string[]) => [...ids].sort((a, b) => key(a) - key(b));
  const children = new Map(order.map((id) => [id, sorted(branch.children(id))]));
  // Roots keep their depth order; only roots of equal depth swap.
  const roots = [...branch.roots].sort((a, b) => branch.rank(a) - branch.rank(b) || key(a) - key(b));
  return { ...branch, roots, children: (id) => children.get(id) ?? [] };
}

const SWEEPS = 2;

function place(input: Branch): Map<string, Point> {
  let branch = input;
  let positions = arrange(branch);
  if (!branch.ids.some((id) => branch.links(id).length > 0)) return positions;
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    branch = reorder(branch, positions);
    positions = arrange(branch);
  }
  return positions;
}

function arrange(branch: Branch): Map<string, Point> {
  const order = preorder(branch);

  const columnWidth: number[] = [];
  for (const id of order) columnWidth[branch.rank(id)] = Math.max(columnWidth[branch.rank(id)] ?? 0, branch.size(id).width);
  const columnX: number[] = [];
  for (let r = 0, x = 0; r < columnWidth.length; r++) {
    columnX[r] = x;
    x += (columnWidth[r] ?? 0) + COLUMN_GAP;
  }

  const fanOf = (id: string): Fan => {
    const kids = branch.children(id);
    const leaves = kids.filter((k) => branch.children(k).length === 0);
    if (leaves.length <= LEAF_COLUMN) return { stacked: kids, grid: [] };
    return { stacked: kids.filter((k) => branch.children(k).length > 0), grid: leaves };
  };
  const gridHeight = (grid: string[]): number => {
    let height = 0;
    const rows = Math.ceil(grid.length / Math.ceil(grid.length / LEAF_COLUMN));
    for (let start = 0; start < grid.length; start += rows) {
      const column = grid.slice(start, start + rows);
      height = Math.max(height, column.reduce((sum, k) => sum + branch.size(k).height + ROW_GAP, -ROW_GAP));
    }
    return height;
  };

  const blockHeight = new Map<string, number>();
  const bandHeight = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    const fan = fanOf(id);
    const parts = fan.stacked.map((k) => bandHeight.get(k)!);
    if (fan.grid.length > 0) parts.push(gridHeight(fan.grid));
    const block = parts.reduce((sum, h) => sum + h + ROW_GAP, parts.length > 0 ? -ROW_GAP : 0);
    blockHeight.set(id, block);
    bandHeight.set(id, Math.max(block, branch.size(id).height));
  }

  const positions = new Map<string, Point>();
  const bandTop = new Map<string, number>();
  const bow = new Map<string, number>();
  let top = 0;
  for (const root of branch.roots) {
    bandTop.set(root, top);
    top += bandHeight.get(root)! + ROW_GAP * 2;
  }
  for (const id of order) {
    const bandY = bandTop.get(id);
    if (bandY === undefined) continue; // grid leaves are positioned by their parent
    const size = branch.size(id);
    const band = bandHeight.get(id)!;
    positions.set(id, { x: columnX[branch.rank(id)]! + (bow.get(id) ?? 0), y: bandY + (band - size.height) / 2 });

    const fan = fanOf(id);
    let y = bandY + (band - blockHeight.get(id)!) / 2;
    const mid = (fan.stacked.length - 1) / 2;
    fan.stacked.forEach((kid, i) => {
      bandTop.set(kid, y);
      const spread = mid > 0 ? (i - mid) / mid : 0;
      bow.set(kid, (bow.get(id) ?? 0) - (fan.stacked.length >= 3 ? FAN_BOW * spread * spread : 0));
      y += bandHeight.get(kid)! + ROW_GAP;
    });
    if (fan.grid.length > 0) {
      const rows = Math.ceil(fan.grid.length / Math.ceil(fan.grid.length / LEAF_COLUMN));
      let x = columnX[branch.rank(id) + 1]! + (bow.get(id) ?? 0);
      for (let start = 0; start < fan.grid.length; start += rows) {
        const column = fan.grid.slice(start, start + rows);
        let leafY = y;
        for (const leaf of column) {
          positions.set(leaf, { x, y: leafY });
          leafY += branch.size(leaf).height + ROW_GAP;
        }
        x += Math.max(...column.map((k) => branch.size(k).width)) + ROW_GAP * 2;
      }
    }
  }
  return positions;
}

export const directionalSpine: BranchLayout = { name: "A: directional spine + organic fan", place };
