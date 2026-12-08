import { changeTypeOf, CHANGE_TYPES, type DiffViewModel, type LayeredChange } from "./diffView";
import type { Graph } from "./types";

export interface DiffRegion {
  id: string;
  domain: string;
  anchorId: string;
  anchorTitle: string;
  depth: number;
  /** Changes whose primary region this is. Each change is primary exactly once. */
  changeIds: string[];
  /** Changes counted elsewhere that also touch this region. */
  crossReferenceIds: string[];
  /** Location nodes of both, for focusing the region. */
  nodeIds: string[];
}

const REASONING = new Set(["led_to", "derived_from", "requires"]);
/** How far up the reasoning edges a branch anchor sits. */
const ANCHOR_DEPTH = 2;
/** Location nodes this close (any relation) share a region when in the same domain. */
const MERGE_HOPS = 2;
const UNLOCATED = "unlocated";

function adjacency(graph: Graph) {
  const parents = new Map<string, string[]>();
  const neighbours = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const edge of graph.edges) {
    if (REASONING.has(edge.type)) push(parents, edge.targetId, edge.sourceId);
    push(neighbours, edge.sourceId, edge.targetId);
    push(neighbours, edge.targetId, edge.sourceId);
  }
  for (const list of parents.values()) list.sort();
  return { parents, neighbours };
}

function branchAnchor(id: string, parents: ReadonlyMap<string, string[]>): string {
  let current = id;
  const seen = new Set([id]);
  for (let step = 0; step < ANCHOR_DEPTH; step++) {
    const parent = parents.get(current)?.find((p) => !seen.has(p));
    if (!parent) break;
    seen.add(parent);
    current = parent;
  }
  return current;
}

/** Longest-first-parent depth from a root, cycle safe. */
function depthOf(id: string, parents: ReadonlyMap<string, string[]>): number {
  let current = id;
  const seen = new Set([id]);
  for (;;) {
    const parent = parents.get(current)?.find((p) => !seen.has(p));
    if (!parent) return seen.size - 1;
    seen.add(parent);
    current = parent;
  }
}

export function groupChanges(model: Pick<DiffViewModel, "union" | "changes" | "locations">): DiffRegion[] {
  const { parents, neighbours } = adjacency(model.union);
  const nodes = new Map(model.union.nodes.map((n) => [n.id, n]));
  const domainOf = (id: string) => nodes.get(id)?.domain || "General";

  const locationNodes = [...new Set(model.changes.flatMap((c) => model.locations.get(c.change.changeId) ?? []))].sort();
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(key, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const x = find(a);
    const y = find(b);
    if (x !== y) parent.set(x > y ? x : y, x > y ? y : x);
  };

  const keyOf = new Map<string, string>();
  for (const id of locationNodes) {
    const key = `${domainOf(id)}\u0000${branchAnchor(id, parents)}`;
    keyOf.set(id, key);
    parent.set(key, key);
  }
  const isLocation = new Set(locationNodes);
  for (const id of locationNodes) {
    let frontier = [id];
    const seen = new Set(frontier);
    for (let hop = 0; hop < MERGE_HOPS; hop++) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const other of neighbours.get(current) ?? []) {
          if (seen.has(other)) continue;
          seen.add(other);
          next.push(other);
          if (isLocation.has(other) && domainOf(other) === domainOf(id)) union(keyOf.get(id)!, keyOf.get(other)!);
        }
      }
      frontier = next;
    }
  }

  const regions = new Map<string, DiffRegion>();
  const anchorsByRoot = new Map<string, string[]>();
  for (const id of locationNodes) {
    const root = find(keyOf.get(id)!);
    const list = anchorsByRoot.get(root) ?? [];
    list.push(branchAnchor(id, parents));
    anchorsByRoot.set(root, list);
  }
  const title = (id: string) => nodes.get(id)?.title ?? id;
  const regionFor = (root: string): DiffRegion => {
    const existing = regions.get(root);
    if (existing) return existing;
    // The shallowest anchor names the merged region.
    const anchorId = [...(anchorsByRoot.get(root) ?? [])].sort(
      (a, b) => depthOf(a, parents) - depthOf(b, parents) || title(a).localeCompare(title(b)) || a.localeCompare(b),
    )[0]!;
    const domain = root.split("\u0000")[0]!;
    const region: DiffRegion = {
      id: `${domain}:${anchorId}`,
      domain,
      anchorId,
      anchorTitle: title(anchorId),
      depth: depthOf(anchorId, parents),
      changeIds: [],
      crossReferenceIds: [],
      nodeIds: [],
    };
    regions.set(root, region);
    return region;
  };
  const order = (a: DiffRegion, b: DiffRegion) =>
    a.domain.localeCompare(b.domain) || a.depth - b.depth || a.anchorTitle.localeCompare(b.anchorTitle) || a.id.localeCompare(b.id);

  const unlocated: string[] = [];
  for (const { change } of model.changes) {
    const places = model.locations.get(change.changeId) ?? [];
    if (places.length === 0) {
      unlocated.push(change.changeId);
      continue;
    }
    const touched = [...new Set(places.map((id) => regionFor(find(keyOf.get(id)!))))].sort(order);
    const primary = touched[0]!;
    if (!primary.changeIds.includes(change.changeId)) primary.changeIds.push(change.changeId);
    for (const other of touched.slice(1)) {
      if (!other.crossReferenceIds.includes(change.changeId)) other.crossReferenceIds.push(change.changeId);
    }
    for (const id of places) {
      const region = regionFor(find(keyOf.get(id)!));
      if (!region.nodeIds.includes(id)) region.nodeIds.push(id);
    }
  }

  const typeRank = new Map(model.changes.map((c) => [c.change.changeId, CHANGE_TYPES.indexOf(changeTypeOf(c.change))]));
  const titleRank = (changeId: string) => title(model.locations.get(changeId)?.[0] ?? "");
  const within = (a: string, b: string) => typeRank.get(a)! - typeRank.get(b)! || titleRank(a).localeCompare(titleRank(b)) || a.localeCompare(b);
  const result = [...regions.values()].sort(order);
  for (const region of result) {
    region.changeIds.sort(within);
    region.crossReferenceIds.sort(within);
    region.nodeIds.sort();
  }
  if (unlocated.length) {
    unlocated.sort();
    result.push({ id: UNLOCATED, domain: "General", anchorId: "", anchorTitle: "Not on the map", depth: 0, changeIds: unlocated, crossReferenceIds: [], nodeIds: [] });
  }
  return result;
}

/** Previous/next order: region by region, each change once. */
export function changeOrder(regions: readonly DiffRegion[]): string[] {
  return regions.flatMap((region) => region.changeIds);
}

export function stepChange(order: readonly string[], current: string | undefined, delta: 1 | -1): string | undefined {
  if (order.length === 0) return undefined;
  const index = current ? order.indexOf(current) : -1;
  if (index < 0) return delta === 1 ? order[0] : order[order.length - 1];
  return order[(index + delta + order.length) % order.length];
}

export function stepRegion(regions: readonly DiffRegion[], current: string | undefined, delta: 1 | -1): DiffRegion | undefined {
  const navigable = regions.filter((r) => r.changeIds.length > 0);
  if (navigable.length === 0) return undefined;
  const index = navigable.findIndex((r) => current !== undefined && r.changeIds.includes(current));
  if (index < 0) return delta === 1 ? navigable[0] : navigable[navigable.length - 1];
  return navigable[(index + delta + navigable.length) % navigable.length];
}

export function countsByDomain(model: Pick<DiffViewModel, "union" | "changes" | "locations">): Map<string, number> {
  const nodes = new Map(model.union.nodes.map((n) => [n.id, n]));
  const ids = new Map<string, Set<string>>();
  for (const { change } of model.changes) {
    for (const id of model.locations.get(change.changeId) ?? []) {
      const domain = nodes.get(id)?.domain || "General";
      const set = ids.get(domain) ?? new Set<string>();
      set.add(change.changeId);
      ids.set(domain, set);
    }
  }
  return new Map([...ids].map(([domain, set]) => [domain, set.size]));
}

export function changesById(model: Pick<DiffViewModel, "changes">): Map<string, LayeredChange> {
  return new Map(model.changes.map((c) => [c.change.changeId, c]));
}
