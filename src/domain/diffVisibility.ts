import { changeTypeOf, type DiffViewModel, type LayeredChange } from "./diffView";
import { indexGraph } from "./graph";
import type { Graph } from "./types";

export type Lens = "full" | "context" | "changes";

export const CARD_WIDTH = 240;
export const CARD_HEIGHT = 92;

export interface Point {
  x: number;
  y: number;
}

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Node ids a lens keeps. Changed entities and their endpoints survive every lens. */
export function lensNodes(model: Pick<DiffViewModel, "union" | "changes" | "locations">, lens: Lens, hops = 1): Set<string> {
  if (lens === "full") return new Set(model.union.nodes.map((n) => n.id));
  const changed = new Set(model.changes.flatMap((c) => model.locations.get(c.change.changeId) ?? []));
  if (lens === "changes") return changed;
  const index = indexGraph(model.union);
  const kept = new Set(changed);
  let frontier = [...changed];
  for (let hop = 0; hop < hops; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      const around = [...(index.outgoing.get(id) ?? []).map((e) => e.targetId), ...(index.incoming.get(id) ?? []).map((e) => e.sourceId)];
      for (const other of around) {
        if (kept.has(other)) continue;
        kept.add(other);
        next.push(other);
      }
    }
    frontier = next;
  }
  return kept;
}

/** For the Changes Only lens: how many connections of each shown node were elided. */
export function elidedConnections(graph: Graph, shown: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const edge of graph.edges) {
    const source = shown.has(edge.sourceId);
    const target = shown.has(edge.targetId);
    if (source === target) continue;
    const id = source ? edge.sourceId : edge.targetId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export type Visibility =
  | { state: "visible" }
  | { state: "offscreen" }
  | { state: "collapsed"; under: string }
  | { state: "filtered"; by: "lens" | "domain" | "focus" | "mode" };

export interface VisibilityInput {
  changes: readonly LayeredChange[];
  locations: ReadonlyMap<string, string[]>;
  union: Graph;
  /** The graph the current mode draws (Before, Diff union or After). */
  drawn: Graph;
  lens: ReadonlySet<string>;
  /** null when no focus mode / domain scope applies. */
  focus: ReadonlySet<string> | null;
  domain: ReadonlySet<string> | null;
  /** Node ids force-shown by Reveal. */
  revealed: ReadonlySet<string>;
  positions?: ReadonlyMap<string, Point>;
  viewport?: ViewportRect | null;
}

export function shownNodeIds(input: Pick<VisibilityInput, "drawn" | "lens" | "focus" | "domain" | "revealed">): Set<string> {
  const shown = new Set<string>();
  for (const node of input.drawn.nodes) {
    const kept = input.lens.has(node.id) && (!input.focus || input.focus.has(node.id)) && (!input.domain || input.domain.has(node.id));
    if (kept || input.revealed.has(node.id)) shown.add(node.id);
  }
  return shown;
}

function inView(point: Point | undefined, viewport: ViewportRect): boolean {
  if (!point) return true;
  return (
    point.x + CARD_WIDTH > viewport.x &&
    point.x < viewport.x + viewport.width &&
    point.y + CARD_HEIGHT > viewport.y &&
    point.y < viewport.y + viewport.height
  );
}

/** Nearest shown node above a hidden one, i.e. where its aggregate badge sits. */
export function shownAncestor(graph: Graph, id: string, shown: ReadonlySet<string>): string | null {
  const index = indexGraph(graph);
  const seen = new Set([id]);
  let frontier = [id];
  while (frontier.length) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const edge of index.incoming.get(current) ?? []) {
        if (seen.has(edge.sourceId)) continue;
        if (shown.has(edge.sourceId)) return edge.sourceId;
        seen.add(edge.sourceId);
        next.push(edge.sourceId);
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * Focus-view nodes that must stay drawn whatever the lens or domain says, because
 * changes are collapsed beneath them: without them there is nowhere to put the badge.
 */
export function badgeHosts(input: Pick<VisibilityInput, "changes" | "locations" | "union" | "drawn" | "focus">): Set<string> {
  const hosts = new Set<string>();
  if (!input.focus) return hosts;
  const focus = input.focus;
  const candidates = new Set(input.drawn.nodes.filter((n) => focus.has(n.id)).map((n) => n.id));
  for (const { change } of input.changes) {
    for (const id of input.locations.get(change.changeId) ?? []) {
      if (focus.has(id)) continue;
      const host = shownAncestor(input.union, id, candidates);
      if (host) hosts.add(host);
    }
  }
  return hosts;
}

/**
 * Classifies every change exactly once, so
 * total = visible + offscreen + collapsed + filtered over unique changeIds.
 */
export function computeVisibility(input: VisibilityInput): Map<string, Visibility> {
  const shown = shownNodeIds(input);
  const drawnNodes = new Set(input.drawn.nodes.map((n) => n.id));
  const drawnEdges = new Set(input.drawn.edges.map((e) => e.id));
  const result = new Map<string, Visibility>();
  for (const { change } of input.changes) {
    const places = input.locations.get(change.changeId) ?? [];
    const drawnHere =
      places.length > 0 &&
      (change.entityType === "edge" ? drawnEdges.has(change.entityId) : places.every((id) => drawnNodes.has(id)));
    if (!drawnHere) {
      result.set(change.changeId, { state: "filtered", by: "mode" });
      continue;
    }
    const hidden = places.find((id) => !shown.has(id));
    if (hidden === undefined) {
      const onScreen = !input.viewport || places.some((id) => inView(input.positions?.get(id), input.viewport!));
      result.set(change.changeId, onScreen ? { state: "visible" } : { state: "offscreen" });
      continue;
    }
    const under = input.focus && !input.focus.has(hidden) ? shownAncestor(input.union, hidden, shown) : null;
    if (under) result.set(change.changeId, { state: "collapsed", under });
    else if (input.focus && !input.focus.has(hidden)) result.set(change.changeId, { state: "filtered", by: "focus" });
    else if (input.domain && !input.domain.has(hidden)) result.set(change.changeId, { state: "filtered", by: "domain" });
    else result.set(change.changeId, { state: "filtered", by: "lens" });
  }
  return result;
}

export function visibilityTotals(visibility: ReadonlyMap<string, Visibility>) {
  const totals = { total: visibility.size, visible: 0, offscreen: 0, collapsed: 0, filtered: 0 };
  for (const item of visibility.values()) totals[item.state]++;
  return totals;
}

export interface Aggregate {
  changeIds: string[];
  added: number;
  changed: number;
  removed: number;
}

/** Badges on collapsed nodes: unique changes hidden beneath each, by type. */
export function collapsedAggregates(
  changes: readonly LayeredChange[],
  visibility: ReadonlyMap<string, Visibility>,
): Map<string, Aggregate> {
  const result = new Map<string, Aggregate>();
  for (const { change } of changes) {
    const item = visibility.get(change.changeId);
    if (item?.state !== "collapsed") continue;
    const aggregate = result.get(item.under) ?? { changeIds: [], added: 0, changed: 0, removed: 0 };
    if (aggregate.changeIds.includes(change.changeId)) continue;
    aggregate.changeIds.push(change.changeId);
    const type = changeTypeOf(change);
    if (type.endsWith("-added")) aggregate.added++;
    else if (type.endsWith("-removed") || type === "node-merged") aggregate.removed++;
    else aggregate.changed++;
    result.set(item.under, aggregate);
  }
  return result;
}

export function aggregateText(aggregate: Aggregate): string {
  return [
    aggregate.added ? `+${aggregate.added}` : "",
    aggregate.changed ? `Δ${aggregate.changed}` : "",
    aggregate.removed ? `−${aggregate.removed}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Space one pointer takes on screen (its widest label plus a gap). */
export const INDICATOR_WIDTH = 188;
export const INDICATOR_HEIGHT = 28;

export interface OffscreenIndicator {
  regionId: string;
  count: number;
  /** Pixel position inside the canvas, clamped to its edge. */
  left: number;
  top: number;
  /** Radians from the canvas centre towards the region. */
  angle: number;
}

/**
 * One edge-of-viewport pointer per region that has drawn but offscreen changes.
 * `viewport` is in graph coordinates, `size` in pixels.
 */
export function offscreenIndicators(
  regions: ReadonlyArray<{ id: string; changeIds: string[] }>,
  visibility: ReadonlyMap<string, Visibility>,
  locations: ReadonlyMap<string, string[]>,
  positions: ReadonlyMap<string, Point>,
  viewport: ViewportRect,
  size: { width: number; height: number },
  margin = 36,
): OffscreenIndicator[] {
  const result: OffscreenIndicator[] = [];
  for (const region of regions) {
    const hidden = region.changeIds.filter((id) => visibility.get(id)?.state === "offscreen");
    if (hidden.length === 0) continue;
    const points = hidden.flatMap((id) => locations.get(id) ?? []).flatMap((id) => positions.get(id) ?? []);
    if (points.length === 0) continue;
    const cx = points.reduce((sum, p) => sum + p.x + CARD_WIDTH / 2, 0) / points.length;
    const cy = points.reduce((sum, p) => sum + p.y + CARD_HEIGHT / 2, 0) / points.length;
    const dx = ((cx - (viewport.x + viewport.width / 2)) / viewport.width) * size.width;
    const dy = ((cy - (viewport.y + viewport.height / 2)) / viewport.height) * size.height;
    const scale = Math.min(
      dx === 0 ? Infinity : (size.width / 2 - margin) / Math.abs(dx),
      dy === 0 ? Infinity : (size.height / 2 - margin) / Math.abs(dy),
      1,
    );
    result.push({
      regionId: region.id,
      count: hidden.length,
      left: size.width / 2 + dx * scale,
      top: size.height / 2 + dy * scale,
      angle: Math.atan2(dy, dx),
    });
  }
  return separate(result, size);
}

/** Moves pointers that would cover each other to the nearest free row, whole and inside the canvas. */
function separate(indicators: OffscreenIndicator[], size: { width: number; height: number }): OffscreenIndicator[] {
  const clamp = (value: number, half: number, length: number) => Math.min(Math.max(value, half), Math.max(half, length - half));
  const placed: OffscreenIndicator[] = [];
  for (const item of [...indicators].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const left = clamp(item.left, INDICATOR_WIDTH / 2, size.width);
    const start = clamp(item.top, INDICATOR_HEIGHT / 2, size.height);
    const free = (top: number) =>
      top >= INDICATOR_HEIGHT / 2 &&
      top <= size.height - INDICATOR_HEIGHT / 2 &&
      placed.every((other) => Math.abs(other.top - top) >= INDICATOR_HEIGHT || Math.abs(other.left - left) >= INDICATOR_WIDTH);
    let top = start;
    for (let row = 1; !free(top) && row * INDICATOR_HEIGHT <= size.height; row++) {
      top = free(start + row * INDICATOR_HEIGHT) ? start + row * INDICATOR_HEIGHT : start - row * INDICATOR_HEIGHT;
    }
    placed.push({ ...item, left, top: free(top) ? top : start });
  }
  return placed;
}
