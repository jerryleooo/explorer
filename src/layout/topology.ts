/**
 * Deterministic reading of a directed graph: cycle back-edges, ranks and the primary spine.
 * These are layout hints only; no edge is ever dropped or reversed (invariant I5).
 */
import { compareIds } from "./geometry";
import type { LayoutTopology, TopologyEdge, TopologyNode } from "./types";

export const UNASSIGNED_DOMAIN = "Unassigned";
export const normalizeDomain = (domain: string): string => domain.trim() || UNASSIGNED_DOMAIN;

export interface TopologyAnalysis {
  nodes: Map<string, TopologyNode>;
  /** Node ids in (createdAt, id) order. */
  order: string[];
  /** Edges between known nodes, in id order. */
  edges: TopologyEdge[];
  backEdgeIds: Set<string>;
  /** Longest forward path from a root over same-domain causal edges. */
  rank: Map<string, number>;
  /** The one primary incoming edge of each non-root node. */
  spineParent: Map<string, TopologyEdge>;
  spineEdgeIds: Set<string>;
}

/** similar_to is an association, not a step of reasoning. */
export const isCausal = (edge: TopologyEdge): boolean => edge.type !== "similar_to";

export function analyzeTopology(graph: LayoutTopology): TopologyAnalysis {
  const sortedNodes = [...graph.nodes].sort((a, b) => compareIds(a.createdAt, b.createdAt) || compareIds(a.id, b.id));
  const nodes = new Map(sortedNodes.map((n) => [n.id, n]));
  const order = sortedNodes.map((n) => n.id);
  const position = new Map(order.map((id, i) => [id, i]));
  const edges = graph.edges.filter((e) => nodes.has(e.sourceId) && nodes.has(e.targetId)).sort((a, b) => compareIds(a.id, b.id));

  const forward = edges.filter(
    (e) => isCausal(e) && normalizeDomain(nodes.get(e.sourceId)!.domain) === normalizeDomain(nodes.get(e.targetId)!.domain),
  );
  const out = new Map<string, TopologyEdge[]>(order.map((id) => [id, []]));
  const indegree = new Map<string, number>(order.map((id) => [id, 0]));
  for (const e of forward) {
    out.get(e.sourceId)!.push(e);
    indegree.set(e.targetId, indegree.get(e.targetId)! + 1);
  }
  for (const list of out.values()) list.sort((a, b) => position.get(a.targetId)! - position.get(b.targetId)! || compareIds(a.id, b.id));

  // Iterative DFS, true roots first; an edge into a node still on the stack closes a cycle.
  const backEdgeIds = new Set<string>();
  const state = new Map<string, "active" | "done">();
  const finished: string[] = [];
  const starts = [...order.filter((id) => indegree.get(id) === 0), ...order];
  for (const start of starts) {
    if (state.has(start)) continue;
    const stack = [{ id: start, next: 0 }];
    state.set(start, "active");
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const edge = out.get(top.id)![top.next++];
      if (!edge) {
        state.set(top.id, "done");
        finished.push(top.id);
        stack.pop();
      } else if (state.get(edge.targetId) === "active") {
        backEdgeIds.add(edge.id);
      } else if (!state.has(edge.targetId)) {
        state.set(edge.targetId, "active");
        stack.push({ id: edge.targetId, next: 0 });
      }
    }
  }

  const rank = new Map<string, number>(order.map((id) => [id, 0]));
  for (let i = finished.length - 1; i >= 0; i--) {
    const id = finished[i]!;
    for (const e of out.get(id)!) {
      if (backEdgeIds.has(e.id)) continue;
      rank.set(e.targetId, Math.max(rank.get(e.targetId)!, rank.get(id)! + 1));
    }
  }

  const spineParent = new Map<string, TopologyEdge>();
  for (const e of forward) {
    if (backEdgeIds.has(e.id)) continue;
    const current = spineParent.get(e.targetId);
    const better =
      !current ||
      rank.get(e.sourceId)! > rank.get(current.sourceId)! ||
      (rank.get(e.sourceId)! === rank.get(current.sourceId)! && position.get(e.sourceId)! < position.get(current.sourceId)!);
    if (better) spineParent.set(e.targetId, e);
  }

  return { nodes, order, edges, backEdgeIds, rank, spineParent, spineEdgeIds: new Set([...spineParent.values()].map((e) => e.id)) };
}
