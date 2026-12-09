/**
 * Phase 1 (§4.2): arrange each new or tidied branch internally, then anchor it beside what it is
 * connected to, or on its domain's island lane when it is connected to nothing.
 */
import type { Branch, BranchLayout } from "./branch";
import { boundingBox, compareIds } from "./geometry";
import { isCausal, normalizeDomain, type TopologyAnalysis } from "./topology";
import type { Box, LayoutMode, NodeBounds, Point } from "./types";

const ANCHOR_GAP = 96;
const SIBLING_GAP = 24;
const BRANCH_GAP = 56;
const ISLAND_GAP = 168;
const ASPECT = 1.6;

export interface PlanInput {
  analysis: TopologyAnalysis;
  layout: BranchLayout;
  mode: LayoutMode;
  movable: ReadonlyMap<string, NodeBounds>;
  fixed: ReadonlyMap<string, Box>;
  /** Positions the movable nodes had before a Tidy. */
  previous: ReadonlyMap<string, Point>;
  /** A local tidy with nothing to anchor to keeps this card where it is. */
  branchRootId?: string;
}

interface Block {
  ids: string[];
  positions: Map<string, Point>;
  width: number;
  height: number;
}

/** Shifts positions so the block's top-left is the origin. */
function toBlock(ids: string[], positions: Map<string, Point>, size: (id: string) => NodeBounds): Block {
  const box = boundingBox(ids.map((id) => ({ id, ...positions.get(id)!, ...size(id) })))!;
  return {
    ids,
    positions: new Map(ids.map((id) => [id, { x: positions.get(id)!.x - box.x, y: positions.get(id)!.y - box.y }])),
    width: box.width,
    height: box.height,
  };
}

function translate(block: Block, offset: Point, into: Map<string, Point>): void {
  for (const id of block.ids) {
    const p = block.positions.get(id)!;
    into.set(id, { x: p.x + offset.x, y: p.y + offset.y });
  }
}

/** Row-wrapping packer; keeps the given order. */
function shelve(blocks: Block[], gap: number): Block {
  const area = blocks.reduce((sum, b) => sum + (b.width + gap) * (b.height + gap), 0);
  const maxWidth = Math.max(Math.sqrt(area * ASPECT), ...blocks.map((b) => b.width));
  const positions = new Map<string, Point>();
  const ids: string[] = [];
  let x = 0;
  let y = 0;
  let row = 0;
  let width = 0;
  for (const block of blocks) {
    if (x > 0 && x + block.width > maxWidth) {
      x = 0;
      y += row + gap;
      row = 0;
    }
    translate(block, { x, y }, positions);
    ids.push(...block.ids);
    width = Math.max(width, x + block.width);
    x += block.width + gap;
    row = Math.max(row, block.height);
  }
  return { ids, positions, width, height: y + row };
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export function planTargets(input: PlanInput): Map<string, Point> {
  const { analysis, layout, mode, movable, fixed, previous, branchRootId } = input;
  const { nodes, order, edges, rank, spineParent, backEdgeIds } = analysis;
  const domainOf = (id: string) => normalizeDomain(nodes.get(id)!.domain);
  const size = (id: string) => movable.get(id)!;

  // Connected branches of the cohort, within one domain.
  const parentOf = new Map<string, string>([...movable.keys()].map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parentOf.get(root) !== root) root = parentOf.get(root)!;
    while (parentOf.get(id) !== root) {
      const next = parentOf.get(id)!;
      parentOf.set(id, root);
      id = next;
    }
    return root;
  };
  for (const e of edges) {
    if (!isCausal(e) || !movable.has(e.sourceId) || !movable.has(e.targetId) || domainOf(e.sourceId) !== domainOf(e.targetId)) continue;
    parentOf.set(find(e.sourceId), find(e.targetId));
  }
  const members = new Map<string, string[]>();
  for (const id of order) {
    if (!movable.has(id)) continue;
    const key = find(id);
    const list = members.get(key);
    if (list) list.push(id);
    else members.set(key, [id]);
  }

  const children = new Map<string, string[]>();
  for (const id of order) {
    const edge = spineParent.get(id);
    if (!edge || !movable.has(id) || !movable.has(edge.sourceId)) continue;
    const list = children.get(edge.sourceId);
    if (list) list.push(id);
    else children.set(edge.sourceId, [id]);
  }

  const crossLinks = new Map<string, string[]>();
  for (const e of edges) {
    if (spineParent.get(e.targetId)?.id === e.id || e.sourceId === e.targetId) continue;
    if (!movable.has(e.sourceId) || !movable.has(e.targetId) || find(e.sourceId) !== find(e.targetId)) continue;
    for (const [from, to] of [[e.sourceId, e.targetId], [e.targetId, e.sourceId]] as const) {
      const list = crossLinks.get(from);
      if (list) list.push(to);
      else crossLinks.set(from, [to]);
    }
  }

  const blocks = [...members.values()].map((ids) => {
    const base = Math.min(...ids.map((id) => rank.get(id)!));
    const roots = ids.filter((id) => !movable.has(spineParent.get(id)?.sourceId ?? ""));
    const branch: Branch = {
      ids,
      roots: roots.sort((a, b) => rank.get(a)! - rank.get(b)!),
      children: (id) => children.get(id) ?? [],
      links: (id) => crossLinks.get(id) ?? [],
      rank: (id) => rank.get(id)! - base,
      size,
    };
    return toBlock(ids, layout.place(branch), size);
  });

  // Edges between each cohort node and fixed cards.
  const links = new Map<string, Array<{ other: Box; direction: "parent" | "child"; causal: boolean; sameDomain: boolean }>>();
  const link = (id: string, otherId: string, direction: "parent" | "child", causal: boolean) => {
    const other = fixed.get(otherId);
    if (!movable.has(id) || !other) return;
    const sameDomain = nodes.has(otherId) && domainOf(otherId) === domainOf(id);
    const list = links.get(id) ?? [];
    list.push({ other, direction, causal, sameDomain });
    links.set(id, list);
  };
  for (const e of edges) {
    // A cycle back-edge points against the reading direction, so it anchors the other way round.
    const [from, to] = backEdgeIds.has(e.id) ? [e.targetId, e.sourceId] : [e.sourceId, e.targetId];
    link(to, from, "parent", isCausal(e));
    link(from, to, "child", isCausal(e));
  }

  const targets = new Map<string, Point>();
  const anchored = new Map<string, Array<{ block: Block; chosen: Array<{ id: string; other: Box; direction: "parent" | "child" }> }>>();
  const islands: Block[] = [];
  for (const block of blocks) {
    let chosen = block.ids.flatMap((id) => (links.get(id) ?? []).map((l) => ({ id, ...l })));
    if (mode === "incremental") {
      // New knowledge sits beside whatever it connects to: reasoning links first, then this domain.
      for (const keep of [(l: (typeof chosen)[number]) => l.causal, (l: (typeof chosen)[number]) => l.sameDomain]) {
        const filtered = chosen.filter(keep);
        if (filtered.length > 0) chosen = filtered;
      }
    } else {
      // A tidy must not drag an existing branch across the map along a long cross-link.
      chosen = chosen.filter((l) => l.causal && l.sameDomain);
    }
    if (chosen.length === 0) {
      islands.push(block);
      continue;
    }
    if (chosen.some((l) => l.direction === "parent")) chosen = chosen.filter((l) => l.direction === "parent");
    // Branches hanging off the same card are stacked as one fan.
    const key = `${chosen[0]!.direction}:${chosen.map((l) => l.other.id).sort(compareIds)[0]}`;
    const group = anchored.get(key) ?? [];
    group.push({ block, chosen });
    anchored.set(key, group);
  }

  for (const group of anchored.values()) {
    let y = 0;
    const offsets = group.map(({ block }) => {
      const at = y;
      y += block.height + SIBLING_GAP;
      return at;
    });
    const wanted = group.flatMap(({ block, chosen }, i) =>
      chosen.map((l) => {
        const rel = block.positions.get(l.id)!;
        const card = size(l.id);
        const x = l.direction === "parent" ? l.other.x + l.other.width + ANCHOR_GAP : l.other.x - ANCHOR_GAP - card.width;
        return {
          direction: l.direction,
          dx: x - rel.x,
          dy: l.other.y + l.other.height / 2 - card.height / 2 - (rel.y + offsets[i]!),
        };
      }),
    );
    // Forward of every parent, or behind every child, centred on their middle.
    const dxs = wanted.map((w) => w.dx);
    const dx = wanted[0]!.direction === "parent" ? Math.max(...dxs) : Math.min(...dxs);
    const dy = median(wanted.map((w) => w.dy));
    group.forEach(({ block }, i) => translate(block, { x: dx, y: dy + offsets[i]! }, targets));
  }

  // Islands: pack each domain's loose branches together.
  const byDomain = new Map<string, Block[]>();
  for (const block of islands) {
    const domain = domainOf(block.ids[0]!);
    const list = byDomain.get(domain) ?? [];
    list.push(block);
    byDomain.set(domain, list);
  }
  const lanes: Block[] = [];
  const allFixed = [...fixed.values()];
  for (const [domain, list] of byDomain) {
    // Largest first; ties keep reading order because `blocks` was built in reading order.
    const packed = shelve([...list].sort((a, b) => b.ids.length - a.ids.length), BRANCH_GAP);
    const old = packed.ids.flatMap((id) => (previous.has(id) ? [{ id, ...previous.get(id)!, ...size(id) }] : []));
    const here = boundingBox(allFixed.filter((b) => nodes.has(b.id) && domainOf(b.id) === domain));
    const root = branchRootId && packed.positions.has(branchRootId) ? previous.get(branchRootId) : undefined;
    let origin: Point | null = null;
    if (mode === "tidy_branch" && root) {
      const rel = packed.positions.get(branchRootId!)!;
      origin = { x: root.x - rel.x, y: root.y - rel.y };
    } else if (mode === "tidy_branch" && old.length > 0) origin = boundingBox(old)!;
    if (origin) translate(packed, origin, targets);
    else if (here && mode === "incremental") translate(packed, { x: here.x, y: here.y + here.height + BRANCH_GAP }, targets);
    else lanes.push(packed);
  }
  if (lanes.length > 0) {
    const world = shelve(lanes, ISLAND_GAP);
    const old = boundingBox(world.ids.flatMap((id) => (previous.has(id) ? [{ id, ...previous.get(id)!, ...size(id) }] : [])));
    const here = boundingBox(allFixed);
    // A full tidy stays where the map already was; new domains start below everything placed.
    const origin = old ?? (here ? { x: here.x, y: here.y + here.height + ISLAND_GAP } : { x: 0, y: 0 });
    translate(world, origin, targets);
  }
  return targets;
}
