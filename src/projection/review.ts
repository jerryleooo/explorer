import type { ComparisonView } from "../domain/comparisonView";
import type { PatchOperation } from "../domain/types";
import type { ProjectionReview, ProjectionReviewOp } from "./contract";

function targetOf(op: PatchOperation): string | null {
  const body = op.op;
  switch (body.kind) {
    case "add_node":
    case "update_node":
    case "remove_node":
    case "attach_source":
    case "set_frontier":
    case "clear_frontier":
    case "set_status":
      return body.nodeId;
    case "merge_nodes":
      return body.fromId;
    case "add_edge":
    case "update_edge":
    case "remove_edge":
      return body.edgeId;
  }
}

function label(op: PatchOperation, name: (id: string) => string, edge: (id: string) => string): string {
  const body = op.op;
  switch (body.kind) {
    case "add_node":
      return `Add “${name(body.nodeId)}”`;
    case "add_edge":
      return `Link ${edge(body.edgeId)}`;
    case "update_node":
      return `Change ${Object.keys(body.set).join(", ")} of “${name(body.nodeId)}”`;
    case "remove_node":
      return `Remove “${name(body.nodeId)}”`;
    case "update_edge":
      return `Retype relation ${edge(body.edgeId)}`;
    case "remove_edge":
      return `Remove relation ${edge(body.edgeId)}`;
    case "merge_nodes":
      return `Merge “${name(body.fromId)}” into “${name(body.intoId)}”`;
    case "attach_source":
      return `Attach source to “${name(body.nodeId)}”`;
    case "set_frontier":
      return `Set frontier on “${name(body.nodeId)}”`;
    case "clear_frontier":
      return `Close frontier on “${name(body.nodeId)}”`;
    case "set_status":
      return `Mark “${name(body.nodeId)}” ${body.status}`;
  }
}

/** The operations to decide on, with #6's own approvability verdicts. Only unresolved operations are listed. */
export function projectReview(view: ComparisonView): ProjectionReview | undefined {
  if (!view.inputReview) return undefined;
  const { proposal: input, seq } = view.inputReview;
  const names = new Map<string, string>();
  for (const graph of [view.before, view.after, input.graph]) for (const node of graph.nodes) names.set(node.id, node.title);
  for (const node of input.mergeTargets) names.set(node.id, node.title);
  const edges = new Map([...view.before.edges, ...view.after.edges, ...input.graph.edges].map((e) => [e.id, e]));
  const name = (id: string) => names.get(id) ?? id;
  const edge = (id: string) => {
    const found = edges.get(id);
    return found ? `${name(found.sourceId)} → ${name(found.targetId)}` : id;
  };
  const all = new Map(input.operations.map((op) => [op.id, op]));
  const blocked = new Map(view.blockedReviewOps.map((item) => [item.opId, item.reason]));
  const rejectedBelow = (op: PatchOperation, seen = new Set<string>()): string | null => {
    for (const id of op.dependsOn) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dependency = all.get(id);
      if (!dependency) continue;
      if (dependency.status === "rejected") return id;
      const deeper = rejectedBelow(dependency, seen);
      if (deeper) return deeper;
    }
    return null;
  };
  const ops: ProjectionReviewOp[] = input.operations
    .filter((op) => op.status === "pending" || op.status === "conflict")
    .map((op) => {
      const rejected = rejectedBelow(op);
      const reason = rejected
        ? `rejected prerequisite: ${label(all.get(rejected)!, name, edge)}`
        : (blocked.get(op.id) ?? (op.status === "conflict" ? (op.conflict?.reason ?? "conflicts with a newer revision") : null));
      return { id: op.id, ord: op.ord, kind: op.op.kind, status: op.status, dependsOn: op.dependsOn, label: label(op, name, edge), entityId: targetOf(op), blocked: reason };
    });
  return {
    proposalId: input.proposal.id,
    status: input.proposal.status,
    reviewSeq: seq,
    headSeq: input.head,
    reviewBaseSeq: view.comparison.reviewBaseSeq ?? view.comparison.beforeSeq,
    stale: input.stale,
    ops,
  };
}
