/** Candidate B: roots at the centre, subtrees in angular sectors sized by leaf weight, depth as rings. */
import { preorder, type Branch, type BranchLayout } from "./branch";
import type { Point } from "./types";

const RING_GAP = 232;
const ARC_PADDING = 24;

function place(branch: Branch): Map<string, Point> {
  const order = preorder(branch);
  const weight = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    weight.set(id, Math.max(1, branch.children(id).reduce((sum, k) => sum + weight.get(k)!, 0)));
  }

  // Several roots share the centre through a virtual hub, which pushes them to the first ring.
  const hub = branch.roots.length > 1 ? 1 : 0;
  const sector = new Map<string, { from: number; span: number }>();
  const depth = new Map<string, number>();
  const share = (ids: string[], from: number, span: number, level: number) => {
    const total = ids.reduce((sum, id) => sum + weight.get(id)!, 0);
    let angle = from;
    for (const id of ids) {
      const part = (span * weight.get(id)!) / total;
      sector.set(id, { from: angle, span: part });
      depth.set(id, level);
      angle += part;
    }
  };
  share(branch.roots, -Math.PI / 2, Math.PI * 2, hub);
  for (const id of order) {
    const s = sector.get(id)!;
    const kids = branch.children(id);
    if (kids.length > 0) share(kids, s.from, s.span, depth.get(id)! + 1);
  }

  // Each ring is far enough out for its tightest sector to hold its card.
  const needed: number[] = [];
  for (const id of order) {
    const d = depth.get(id)!;
    const size = branch.size(id);
    const arc = Math.max(size.width, size.height) + ARC_PADDING;
    needed[d] = Math.max(needed[d] ?? 0, d === 0 ? 0 : arc / Math.min(sector.get(id)!.span, Math.PI));
  }
  const radius = [0];
  for (let d = 1; d < needed.length; d++) radius[d] = Math.max(radius[d - 1]! + RING_GAP, needed[d] ?? 0);

  return new Map(
    order.map((id) => {
      const s = sector.get(id)!;
      const angle = s.from + s.span / 2;
      const r = radius[depth.get(id)!]!;
      const size = branch.size(id);
      return [id, { x: r * Math.cos(angle) - size.width / 2, y: r * Math.sin(angle) - size.height / 2 }];
    }),
  );
}

export const radialSector: BranchLayout = { name: "B: radial sectors + chord cross-links", place };
