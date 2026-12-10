import type { ClaimAttribution, ExplorationEdge, ExplorationNode, FrontierKnowledge, GraphDiff, NodeSourceAnchor } from "../domain/types";
import { deepEqual, frontierKnowledge } from "../domain/diff";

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

export const isAnchor = (a: Atom): a is AnchorAtom => a.kind === "anchor+" || a.kind === "anchor-";
export const isEdge = (a: Atom): a is EdgeAtom => a.kind === "edge+" || a.kind === "edge-";
export const isAnchorAdded = (a: Atom): a is AnchorAtom => a.kind === "anchor+";
export const isEdgeAdded = (a: Atom): a is EdgeAtom => a.kind === "edge+";
export const isNodeAdded = (a: Atom): a is NodeAddedAtom => a.kind === "node+";

/**
 * What the candidate's patch leaves behind once its explicit writes to `claimAttribution` / `sourceRefs` and its attachments
 * are neutralized (derived by the environment on a clone of S1, through #6's own apply path): the merge-implied part of
 * those fields, and the anchors merges move or materialize.
 */
export interface MergeBaseline {
  nodes: Map<string, { sourceRefs: string[]; claimAttribution: ClaimAttribution }>;
  anchors: Array<{ node: string; source: string; lineStart: number | null; lineEnd: number | null; attribution: ClaimAttribution }>;
}

export function extractAtoms(s1: GraphState, s2: GraphState, diff: GraphDiff | null, mergeBaseline?: MergeBaseline | null): Atom[] {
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
  // Expected `sourceRefs` / `claimAttribution` of every surviving node: the baseline #6 produces without the candidate's
  // explicit writes (so merge-implied changes are explained exactly as #6 does them), else the S1 value. A difference from
  // it is the candidate's own write and stays visible as a field change.
  const expected = new Map<string, { sourceRefs: string[]; claim: ClaimAttribution }>();
  for (const [id, node] of nodes1) {
    const b = mergeBaseline?.nodes.get(id);
    expected.set(id, { sourceRefs: b?.sourceRefs ?? node.sourceRefs, claim: b?.claimAttribution ?? node.claimAttribution });
  }
  // Anchors a merge moved or materialized (matched by content against the baseline, one baseline anchor per real anchor).
  const baselineAnchors = [...(mergeBaseline?.anchors ?? [])];
  const mergeAnchors = new Set<string>();
  for (const [id, a] of anchors2) {
    if (anchors1.has(id)) continue;
    const i = baselineAnchors.findIndex((b) => b.node === a.nodeId && b.source === a.sourceId && b.lineStart === (a.anchor?.lineStart ?? null) && b.lineEnd === (a.anchor?.lineEnd ?? null) && deepEqual(b.attribution, a.claimAttribution));
    if (i >= 0) {
      baselineAnchors.splice(i, 1);
      mergeAnchors.add(id);
    }
  }
  const removedNodes = new Set([...nodes1.keys()].filter((id) => !nodes2.has(id)));

  // Sources newly cited by attached anchors per node: attach_source adds the source to the node's sourceRefs.
  const attachedSources = new Map<string, Set<string>>();
  for (const [id, a] of anchors2) {
    if (anchors1.has(id) || mergeAnchors.has(id)) continue; // materialized by a merge: part of the merge, not an attachment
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
    const exp = expected.get(id)!;
    for (const field of KNOWLEDGE_FIELDS) {
      if (field === "sourceRefs") {
        // Implied set = what the merge (if any) leaves, plus every source an attached anchor on the node cites.
        const implied = [...new Set([...exp.sourceRefs, ...(attachedSources.get(id) ?? [])])];
        const same = implied.length === node.sourceRefs.length && implied.every((x) => node.sourceRefs.includes(x));
        if (same) continue;
        atoms.push({ kind: "field", uid: uid(), id, field, before: deepEqual(before.sourceRefs, node.sourceRefs) ? implied : before.sourceRefs, after: node.sourceRefs });
      } else if (field === "claimAttribution") {
        if (deepEqual(exp.claim, node.claimAttribution)) continue; // unchanged, or exactly what #6 derives from the merges
        atoms.push({ kind: "field", uid: uid(), id, field, before: deepEqual(before.claimAttribution, node.claimAttribution) ? exp.claim : before.claimAttribution, after: node.claimAttribution });
      } else if (!deepEqual(before[field], node[field])) {
        atoms.push({ kind: "field", uid: uid(), id, field, before: before[field], after: node[field] });
      }
    }
    if (before.status !== node.status) atoms.push({ kind: "status", uid: uid(), id, before: before.status, after: node.status, stopNote: node.stopNote });
    // A `stopNote` change is always its own atom; a status change that carries one consumes it implicitly (see score.ts).
    if (before.stopNote !== node.stopNote) atoms.push({ kind: "field", uid: uid(), id, field: "stopNote", before: before.stopNote, after: node.stopNote });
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
    if (anchors1.has(id) || mergeAnchors.has(id)) continue;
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
