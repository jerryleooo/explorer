import type { DiffEntry, Graph } from "./types";

export interface DiffRegion {
  id: string;
  domain: string;
  anchorId: string;
  changeIds: string[];
  crossReferenceIds: string[];
}

export function groupChanges(graph: Graph, entries: readonly DiffEntry[]): DiffRegion[] {
  const parents = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.type !== "led_to" && edge.type !== "derived_from" && edge.type !== "requires") continue;
    const list = parents.get(edge.targetId) ?? [];
    list.push(edge.sourceId);
    parents.set(edge.targetId, list);
  }
  const domainOf = new Map(graph.nodes.map((n) => [n.id, n.domain || "General"]));
  const regions = new Map<string, DiffRegion>();
  for (const entry of entries) {
    const locations = locationIds(entry, graph);
    const primary = locations[0] ?? entry.entityId;
    const domain = domainOf.get(primary) ?? "General";
    const anchor = branchAnchor(primary, parents);
    const id = `${domain}:${anchor}`;
    const region = regions.get(id) ?? { id, domain, anchorId: anchor, changeIds: [], crossReferenceIds: [] };
    if (!region.changeIds.includes(entry.changeId)) region.changeIds.push(entry.changeId);
    regions.set(id, region);
    for (const extra of locations.slice(1)) {
      const extraDomain = domainOf.get(extra) ?? "General";
      const extraId = `${extraDomain}:${branchAnchor(extra, parents)}`;
      if (extraId === id) continue;
      const cross = regions.get(extraId) ?? { id: extraId, domain: extraDomain, anchorId: branchAnchor(extra, parents), changeIds: [], crossReferenceIds: [] };
      if (!cross.crossReferenceIds.includes(entry.changeId)) cross.crossReferenceIds.push(entry.changeId);
      regions.set(extraId, cross);
    }
  }
  return [...regions.values()].sort((a, b) => a.domain.localeCompare(b.domain) || a.anchorId.localeCompare(b.anchorId));
}

function locationIds(entry: DiffEntry, graph: Graph): string[] {
  if (entry.entityType === "node" || entry.entityType === "frontier") return [entry.entityId];
  if (entry.entityType === "edge") {
    const edge = graph.edges.find((e) => e.id === entry.entityId);
    return edge ? [edge.sourceId, edge.targetId] : [entry.entityId];
  }
  const after = entry.after;
  if (after && "nodeId" in after) return [after.nodeId];
  return [entry.entityId];
}

function branchAnchor(id: string, parents: ReadonlyMap<string, string[]>): string {
  let current = id;
  const seen = new Set<string>();
  for (let depth = 0; depth < 3; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const parent = parents.get(current)?.[0];
    if (!parent) break;
    current = parent;
  }
  return current;
}

export function visibilityPartition(total: number, visible: number, offscreen: number, collapsed: number, filtered: number): boolean {
  return visible + offscreen + collapsed + filtered === total;
}
