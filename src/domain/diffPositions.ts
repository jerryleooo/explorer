import dagre from "@dagrejs/dagre";
import { CARD_HEIGHT, CARD_WIDTH, type Point } from "./diffVisibility";
import type { ExplorationNode, Graph } from "./types";

/** Deterministic layout over the whole comparison union, never a filtered subset. */
export function fallbackLayout(graph: Graph): Map<string, Point> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 90 });
  g.setDefaultEdgeLabel(() => ({}));
  const nodes = [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(nodes.map((n) => n.id));
  for (const n of nodes) g.setNode(n.id, { width: CARD_WIDTH, height: CARD_HEIGHT });
  for (const e of [...graph.edges].sort((a, b) => a.id.localeCompare(b.id))) {
    if (ids.has(e.sourceId) && ids.has(e.targetId)) g.setEdge(e.sourceId, e.targetId);
  }
  dagre.layout(g);
  return new Map(
    nodes.map((n) => {
      const p = g.node(n.id);
      return [n.id, { x: Math.round((p.x - CARD_WIDTH / 2) / 4) * 4, y: Math.round((p.y - CARD_HEIGHT / 2) / 4) * 4 }];
    }),
  );
}

function coords(node: ExplorationNode | undefined): Point | null {
  return node && node.x != null && node.y != null ? { x: node.x, y: node.y } : null;
}

/** The fallback layout ignores recorded coordinates, so move down until no card is covered. */
function freeSpot(start: Point, taken: readonly Point[]): Point {
  let { y } = start;
  for (;;) {
    const hit = taken.find((p) => Math.abs(p.x - start.x) < CARD_WIDTH && Math.abs(p.y - y) < CARD_HEIGHT);
    if (!hit) return { x: start.x, y };
    y = hit.y + CARD_HEIGHT + 28;
  }
}

export interface PositionInput {
  union: Graph;
  before: Graph;
  after: Graph;
  coordinateTime: "live" | { seq: number };
  /** Current persisted layout; consulted only in live coordinate time. */
  live?: ReadonlyMap<string, ExplorationNode>;
  /** Fallback placements already handed out for this comparison; entries never move. */
  cache?: ReadonlyMap<string, Point>;
}

export function resolvePositions(input: PositionInput): { positions: Map<string, Point>; cache: Map<string, Point> } {
  const after = new Map(input.after.nodes.map((n) => [n.id, n]));
  const before = new Map(input.before.nodes.map((n) => [n.id, n]));
  const cache = new Map(input.cache);
  const positions = new Map<string, Point>();
  const unplaced: string[] = [];
  for (const node of input.union.nodes) {
    const current = input.coordinateTime === "live" && after.has(node.id) ? coords(input.live?.get(node.id)) : null;
    // `node` carries locator coordinates for stubs that neither snapshot holds.
    const recorded = current ?? coords(after.get(node.id)) ?? coords(before.get(node.id)) ?? coords(node) ?? cache.get(node.id);
    if (recorded) positions.set(node.id, recorded);
    else unplaced.push(node.id);
  }
  if (unplaced.length) {
    const fallback = fallbackLayout(input.union);
    const taken = [...positions.values()];
    for (const id of unplaced.sort((a, b) => a.localeCompare(b))) {
      const point = freeSpot(fallback.get(id)!, taken);
      taken.push(point);
      positions.set(id, point);
      cache.set(id, point);
    }
  }
  return { positions, cache };
}
