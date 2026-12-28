import type { Listing } from "./listing.ts";

export const MAX_PER_APPROVAL = 20;

export type Selection =
  | { kind: "quit" }
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | { kind: "too-many"; message: string }
  | { kind: "picked"; numbers: number[] };

/** `1-3,7`, `p2` (all of project 2) or `q`. Duplicates collapse; the result is sorted. */
export function parseSelection(input: string, listing: Listing): Selection {
  const text = input.trim().toLowerCase();
  if (text === "q" || text === "quit") return { kind: "quit" };
  if (!text) return { kind: "empty" };
  const picked = new Set<number>();
  const known = (n: number) => n >= 1 && n <= listing.items.length;
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    let m = /^p(\d+)$/.exec(token);
    if (m) {
      const project = listing.projects[Number(m[1]) - 1];
      if (!project) return { kind: "error", message: `There is no project ${m[1]}.` };
      for (const it of project.items) picked.add(it.n);
      continue;
    }
    m = /^(\d+)-(\d+)$/.exec(token);
    if (m) {
      const [a, b] = [Number(m[1]), Number(m[2])];
      if (a > b || !known(a) || !known(b)) return { kind: "error", message: `"${token}" is not a valid range of the numbers above.` };
      for (let i = a; i <= b; i++) picked.add(i);
      continue;
    }
    m = /^(\d+)$/.exec(token);
    if (m && known(Number(token))) {
      picked.add(Number(token));
      continue;
    }
    return { kind: "error", message: `"${token}" is not one of the numbers above.` };
  }
  if (picked.size > MAX_PER_APPROVAL) return { kind: "too-many", message: `Pick at most ${MAX_PER_APPROVAL} per approval (you picked ${picked.size}). Run again for the rest.` };
  return { kind: "picked", numbers: [...picked].sort((x, y) => x - y) };
}
