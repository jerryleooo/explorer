import type { ClaimAttribution, ExplorationEdge, ExplorationNode, FrontierKnowledge, GraphDiff, NodeSourceAnchor } from "../domain/types";
import { deepEqual, frontierKnowledge } from "../domain/diff";
import { mergeClaimAttribution } from "../domain/patch";

/**
 * Effect atoms (spec §5.2b): one independent knowledge change inside the candidate's net effect `S1 → S2`.
 * Grading consumes atoms, never the operations list, so equivalent patches grade the same.
 *
 * The values come from the S1 and S2 graph states (net, so a change and its undo vanish); `computeGraphDiff` supplies
 * merge identity and the incidental re-pointed edge / moved anchor sets that a merge atom consumes.
 */

export interface GraphState {
  nodes: ExplorationNode[];
  edges: ExplorationEdge[];
  anchors: NodeSourceAnchor[];
}

export interface AnchorAtom {
  kind: "anchor+" | "anchor-";
  uid: string;
  id: string;
  node: string;
  source: string;
  lineStart: number | null;
  lineEnd: number | null;
  attribution: ClaimAttribution;
  /** Primary provenance anchor of a new node (consumed implicitly with its `node+`). */
  primary: boolean;
}

export interface EdgeAtom {
  kind: "edge+" | "edge-";
  uid: string;
  id: string;
  src: string;
  dst: string;
  type: string;
}

export interface NodeAddedAtom {
  kind: "node+";
  uid: string;
  id: string;
  node: ExplorationNode;
}

export type Atom =
  | NodeAddedAtom
  | { kind: "field"; uid: string; id: string; field: string; before: unknown; after: unknown }
  | { kind: "status"; uid: string; id: string; before: string; after: string; stopNote: string | null }
  | EdgeAtom
  | { kind: "edgeType"; uid: string; id: string; src: string; dst: string; before: string; after: string }
  | AnchorAtom
  | { kind: "frontier"; uid: string; id: string; action: "set" | "cleared" | "changed"; before: FrontierKnowledge | null; after: FrontierKnowledge | null }
  | { kind: "merge"; uid: string; from: string; into: string }
  | { kind: "remove"; uid: string; id: string };

const KNOWLEDGE_FIELDS = ["type", "title", "body", "domain", "confidence", "claimAttribution", "sourceRefs"] as const;

function parseChangeIds(list: readonly string[] | undefined, prefix: string): Set<string> {
  const out = new Set<string>();
  for (const entry of list ?? []) {
    const m = new RegExp(`^${prefix}:([^@]+)@`).exec(entry);
    if (m) out.add(m[1]!);
  }
  return out;
}

/** `after` only adds sources that attached anchors on the node cite (and removes nothing). */
function onlyAdds(before: readonly string[], after: readonly string[], cited: Set<string>): boolean {
  return before.every((s) => after.includes(s)) && after.filter((s) => !before.includes(s)).every((s) => cited.has(s));
}

export const isAnchor = (a: Atom): a is AnchorAtom => a.kind === "anchor+" || a.kind === "anchor-";
export const isEdge = (a: Atom): a is EdgeAtom => a.kind === "edge+" || a.kind === "edge-";
export const isAnchorAdded = (a: Atom): a is AnchorAtom => a.kind === "anchor+";
export const isEdgeAdded = (a: Atom): a is EdgeAtom => a.kind === "edge+";
export const isNodeAdded = (a: Atom): a is NodeAddedAtom => a.kind === "node+";

export function extractAtoms(s1: GraphState, s2: GraphState, diff: GraphDiff | null): Atom[] {
  const atoms: Atom[] = [];
  let n = 0;
  const uid = () => `a${++n}`;

  const nodes1 = new Map(s1.nodes.map((x) => [x.id, x]));
  const nodes2 = new Map(s2.nodes.map((x) => [x.id, x]));
  const edges1 = new Map(s1.edges.map((x) => [x.id, x]));
  const edges2 = new Map(s2.edges.map((x) => [x.id, x]));
  const anchors1 = new Map(s1.anchors.map((x) => [x.id, x]));
  const anchors2 = new Map(s2.anchors.map((x) => [x.id, x]));

  const mergedFrom = new Map<string, string>();
  const repointedEdges = new Set<string>();
  const movedAnchors = new Set<string>();
  for (const e of diff?.entries ?? []) {
    if (e.entityType === "node" && e.kind === "merged" && e.mergedInto) {
      mergedFrom.set(e.entityId, e.mergedInto);
      for (const id of parseChangeIds(e.repointedEdgeChangeIds, "edge")) repointedEdges.add(id);
      for (const id of parseChangeIds(e.movedAnchorChangeIds, "anchor")) movedAnchors.add(id);
    }
  }
  // What the merges themselves do to a target's `sourceRefs` / `claimAttribution` (#6 merge semantics). The commit order of
  // several merges into one target is not recoverable from the diff, so `sourceRefs` (a set union) is order-free and
  // `claimAttribution` may equal the result of any merge order. Anything else stays visible as an ordinary field change.
  const finalTarget = (id: string): string => {
    let cur = id;
    for (let i = 0; i < 64 && mergedFrom.has(cur) && !nodes2.has(cur); i++) cur = mergedFrom.get(cur)!;
    return cur;
  };
  const mergeGroups = new Map<string, ExplorationNode[]>();
  for (const [fromId] of mergedFrom) {
    const target = finalTarget(fromId);
    const from = nodes1.get(fromId);
    if (!from || target === fromId || !nodes1.has(target)) continue;
    mergeGroups.set(target, [...(mergeGroups.get(target) ?? []), from]);
  }
  const mergeExpected = new Map<string, { sourceRefs: string[]; claims: ClaimAttribution[] | null }>();
  for (const [targetId, froms] of mergeGroups) {
    const into = nodes1.get(targetId)!;
    const sourceRefs = [...new Set([...into.sourceRefs, ...(into.provenance.sourceId ? [into.provenance.sourceId] : []), ...froms.flatMap((f) => [...f.sourceRefs, ...(f.provenance.sourceId ? [f.provenance.sourceId] : [])])])];
    let claims: ClaimAttribution[] | null = null;
    if (froms.length <= 5) {
      const found: ClaimAttribution[] = [];
      const walk = (cur: ExplorationNode, rest: ExplorationNode[]) => {
        if (rest.length === 0) {
          if (!found.some((c) => deepEqual(c, cur.claimAttribution))) found.push(cur.claimAttribution);
          return;
        }
        rest.forEach((f, i) => walk({ ...cur, claimAttribution: mergeClaimAttribution(cur, f) }, rest.filter((_, j) => j !== i)));
      };
      walk(into, froms);
      claims = found;
    }
    mergeExpected.set(targetId, { sourceRefs, claims });
  }
  const removedNodes = new Set([...nodes1.keys()].filter((id) => !nodes2.has(id)));

  // Sources newly cited by attached anchors per node: attach_source adds the source to the node's sourceRefs.
  const attachedSources = new Map<string, Set<string>>();
  for (const [id, a] of anchors2) {
    if (anchors1.has(id)) continue;
    const set = attachedSources.get(a.nodeId) ?? new Set<string>();
    set.add(a.sourceId);
    attachedSources.set(a.nodeId, set);
  }

  // Nodes
  for (const [id, node] of nodes2) {
    if (!nodes1.has(id)) {
      atoms.push({ kind: "node+", uid: uid(), id, node });
      if (node.provenance.anchor && node.provenance.sourceId) {
        atoms.push({
          kind: "anchor+",
          uid: uid(),
          id: `primary:${id}`,
          node: id,
          source: node.provenance.sourceId,
          lineStart: node.provenance.anchor.lineStart,
          lineEnd: node.provenance.anchor.lineEnd,
          attribution: node.claimAttribution,
          primary: true,
        });
      }
      if (node.frontier) atoms.push({ kind: "frontier", uid: uid(), id, action: "set", before: null, after: frontierKnowledge(node.frontier) });
      continue;
    }
    const before = nodes1.get(id)!;
    const merged = mergeExpected.get(id);
    for (const field of KNOWLEDGE_FIELDS) {
      if (field === "sourceRefs") {
        const expected = merged?.sourceRefs ?? before.sourceRefs;
        if (onlyAdds(expected, node.sourceRefs, attachedSources.get(id) ?? new Set())) continue; // incidental to the merge / attach_source
        atoms.push({ kind: "field", uid: uid(), id, field, before: merged && deepEqual(before.sourceRefs, node.sourceRefs) ? merged.sourceRefs : before.sourceRefs, after: node.sourceRefs });
      } else if (field === "claimAttribution" && merged) {
        if (merged.claims === null || merged.claims.some((c) => deepEqual(c, node.claimAttribution))) continue; // incidental to the merge
        atoms.push({ kind: "field", uid: uid(), id, field, before: deepEqual(before.claimAttribution, node.claimAttribution) ? merged.claims[0]! : before.claimAttribution, after: node.claimAttribution });
      } else if (!deepEqual(before[field], node[field])) {
        atoms.push({ kind: "field", uid: uid(), id, field, before: before[field], after: node[field] });
      }
    }
    if (before.status !== node.status) {
      atoms.push({ kind: "status", uid: uid(), id, before: before.status, after: node.status, stopNote: node.stopNote });
    } else if (before.stopNote !== node.stopNote) {
      atoms.push({ kind: "field", uid: uid(), id, field: "stopNote", before: before.stopNote, after: node.stopNote });
    }
    const fb = frontierKnowledge(before.frontier);
    const fa = frontierKnowledge(node.frontier);
    if (!deepEqual(fb, fa)) atoms.push({ kind: "frontier", uid: uid(), id, action: !fb ? "set" : !fa ? "cleared" : "changed", before: fb, after: fa });
  }
  for (const id of removedNodes) {
    const into = mergedFrom.get(id);
    if (into) atoms.push({ kind: "merge", uid: uid(), from: id, into });
    else atoms.push({ kind: "remove", uid: uid(), id });
  }

  // Edges (re-pointed by a merge, or incident to a removed node, are consumed by that merge / removal)
  const incidentToRemoved = (e: ExplorationEdge) => removedNodes.has(e.sourceId) || removedNodes.has(e.targetId);
  for (const [id, e] of edges2) {
    const before = edges1.get(id);
    if (!before) {
      if (repointedEdges.has(id)) continue;
      atoms.push({ kind: "edge+", uid: uid(), id, src: e.sourceId, dst: e.targetId, type: e.type });
    } else if (before.type !== e.type) {
      atoms.push({ kind: "edgeType", uid: uid(), id, src: e.sourceId, dst: e.targetId, before: before.type, after: e.type });
    }
  }
  for (const [id, e] of edges1) {
    if (edges2.has(id)) continue;
    if (repointedEdges.has(id) || incidentToRemoved(e)) continue;
    atoms.push({ kind: "edge-", uid: uid(), id, src: e.sourceId, dst: e.targetId, type: e.type });
  }

  // Attached anchors
  for (const [id, a] of anchors2) {
    if (anchors1.has(id)) continue;
    atoms.push({ kind: "anchor+", uid: uid(), id, node: a.nodeId, source: a.sourceId, lineStart: a.anchor?.lineStart ?? null, lineEnd: a.anchor?.lineEnd ?? null, attribution: a.claimAttribution, primary: false });
  }
  for (const [id, a] of anchors1) {
    if (anchors2.has(id) || movedAnchors.has(id) || removedNodes.has(a.nodeId)) continue;
    atoms.push({ kind: "anchor-", uid: uid(), id, node: a.nodeId, source: a.sourceId, lineStart: a.anchor?.lineStart ?? null, lineEnd: a.anchor?.lineEnd ?? null, attribution: a.claimAttribution, primary: false });
  }
  return atoms;
}

/** IDs of existing entities an atom touches (node ids, including edge endpoints). */
export function atomNodeIds(a: Atom): string[] {
  switch (a.kind) {
    case "node+":
    case "field":
    case "status":
    case "frontier":
    case "remove":
      return [a.id];
    case "edge+":
    case "edge-":
    case "edgeType":
      return [a.src, a.dst];
    case "anchor+":
    case "anchor-":
      return [a.node];
    case "merge":
      return [a.from, a.into];
  }
}
