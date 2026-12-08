import type { DiffEntry, Graph } from "./types";
import type { ComparisonView } from "./comparisonView";

export type EntityStatus = "unchanged" | "added" | "changed" | "removed" | "merged-away" | "frontier-transition";

export interface DiffEntity {
  id: string;
  entityType: "node" | "edge";
  status: EntityStatus;
  ghost: boolean;
  changeIds: string[];
}

export function buildDiffView(view: ComparisonView, entries: readonly DiffEntry[]): { nodes: string[]; edges: string[]; entities: DiffEntity[] } {
  const beforeNodes = new Set(view.before.nodes.map((n) => n.id));
  const afterNodes = new Set(view.after.nodes.map((n) => n.id));
  const beforeEdges = new Set(view.before.edges.map((e) => e.id));
  const afterEdges = new Set(view.after.edges.map((e) => e.id));
  const byEntity = new Map<string, DiffEntry[]>();
  for (const entry of entries) {
    const key = `${entry.entityType}:${entry.entityId}`;
    const list = byEntity.get(key) ?? [];
    list.push(entry);
    byEntity.set(key, list);
  }
  const entities: DiffEntity[] = [];
  const nodeIds = new Set([...beforeNodes, ...afterNodes]);
  for (const id of [...nodeIds].sort()) {
    const changes = byEntity.get(`node:${id}`) ?? [];
    const status = statusOf(beforeNodes.has(id), afterNodes.has(id), changes);
    entities.push({ id, entityType: "node", status, ghost: status === "removed" || status === "merged-away", changeIds: changes.map((c) => c.changeId) });
  }
  const edgeIds = new Set([...beforeEdges, ...afterEdges]);
  for (const id of [...edgeIds].sort()) {
    const changes = byEntity.get(`edge:${id}`) ?? [];
    const status = statusOf(beforeEdges.has(id), afterEdges.has(id), changes);
    entities.push({ id, entityType: "edge", status, ghost: status === "removed", changeIds: changes.map((c) => c.changeId) });
  }
  return {
    nodes: [...nodeIds].sort(),
    edges: [...edgeIds].filter((id) => {
      const edge = view.after.edges.find((e) => e.id === id) ?? view.before.edges.find((e) => e.id === id);
      return edge ? nodeIds.has(edge.sourceId) && nodeIds.has(edge.targetId) : false;
    }),
    entities,
  };
}

function statusOf(presentBefore: boolean, presentAfter: boolean, changes: readonly DiffEntry[]): EntityStatus {
  const kind = changes[0]?.kind;
  if (kind === "merged") return "merged-away";
  if (changes.some((c) => c.entityType === "frontier")) return "frontier-transition";
  if (!presentBefore && presentAfter) return "added";
  if (presentBefore && !presentAfter) return "removed";
  if (kind === "changed") return "changed";
  return "unchanged";
}

export function unionGraph(before: Graph, after: Graph): Graph {
  const nodes = new Map(before.nodes.map((n) => [n.id, n]));
  for (const node of after.nodes) nodes.set(node.id, node);
  const edges = new Map(before.edges.map((e) => [e.id, e]));
  for (const edge of after.edges) edges.set(edge.id, edge);
  return {
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}
