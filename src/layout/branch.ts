/** The part that differs between layout candidates: how one connected branch is arranged internally. */
import type { NodeBounds, Point } from "./types";

export interface Branch {
  /** Members in reading order. */
  ids: string[];
  roots: string[];
  children: (id: string) => string[];
  /** Members joined to `id` by an edge outside the spine, in either direction. */
  links: (id: string) => string[];
  /** Depth relative to the branch's shallowest member. */
  rank: (id: string) => number;
  size: (id: string) => NodeBounds;
}

export interface BranchLayout {
  readonly name: string;
  /** Top-left positions relative to the branch; any origin. */
  place(branch: Branch): Map<string, Point>;
}

/** Spine nodes ordered so that every parent precedes its children. */
export function preorder(branch: Branch): string[] {
  const out: string[] = [];
  const stack = [...branch.roots].reverse();
  while (stack.length > 0) {
    const id = stack.pop()!;
    out.push(id);
    const kids = branch.children(id);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return out;
}
