import type { ComparisonView } from "../../src/domain/comparisonView";
import { changeTypeOf, mergedIntoOf, type DiffViewModel, type LayeredChange } from "../../src/domain/diffView";
import type { PatchOperation, ProposalView } from "../../src/domain/types";
import { EDGE_TYPE_LABEL, changeTypeMeta } from "../labels";
import { getMessages } from "../messages";

export function nodeTitle(model: DiffViewModel, id: string): string {
  return model.union.nodes.find((n) => n.id === id)?.title ?? id;
}

/** Human name of the thing a change is about. */
export function changeSubject(model: DiffViewModel, item: LayeredChange): string {
  const { change } = item;
  if (change.entityType === "edge") {
    const edge = model.union.edges.find((e) => e.id === change.entityId);
    if (!edge) return change.entityId;
    return `${nodeTitle(model, edge.sourceId)} — ${EDGE_TYPE_LABEL[edge.type]} → ${nodeTitle(model, edge.targetId)}`;
  }
  const [node] = model.locations.get(change.changeId) ?? [];
  const name = node ? nodeTitle(model, node) : change.entityId;
  const survivor = mergedIntoOf(change);
  return survivor ? `${name}${getMessages().mergedIntoSuffix(nodeTitle(model, survivor))}` : name;
}

export function changeMeta(item: LayeredChange) {
  const type = changeTypeOf(item.change);
  return { type, ...changeTypeMeta(type) };
}

export const layerWord = (item: LayeredChange) => (item.draft ? getMessages().layerDraft : getMessages().layerAcceptedWord);

export function showValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.length ? value.map(showValue).join(", ") : "—";
  if (typeof value === "object") {
    const parts = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([k, v]) => `${k}: ${showValue(v)}`);
    return parts.length ? parts.join(" · ") : "—";
  }
  return String(value);
}

export interface ReviewOp {
  op: PatchOperation;
  label: string;
  /** Why it cannot be approved right now; null when approvable. */
  blocked: string | null;
}

function operationLabel(op: PatchOperation, names: Map<string, string>, view: ProposalView): string {
  const m = getMessages();
  const name = (id: string) => names.get(id) ?? id;
  const edge = (id: string) => {
    const draft = view.graph.edges.find((e) => e.id === id);
    return draft ? `${name(draft.sourceId)} → ${name(draft.targetId)}` : id;
  };
  const body = op.op;
  switch (body.kind) {
    case "add_node":
      return m.opAdd(name(body.nodeId));
    case "add_edge":
      return m.opLink(edge(body.edgeId));
    case "update_node":
      return m.opChange(Object.keys(body.set).join(", "), name(body.nodeId));
    case "remove_node":
      return m.opRemove(name(body.nodeId));
    case "update_edge":
      return m.opRetype(edge(body.edgeId));
    case "remove_edge":
      return m.opRemoveRelation(edge(body.edgeId));
    case "merge_nodes":
      return m.opMerge(name(body.fromId), name(body.intoId));
    case "attach_source":
      return m.opAttach(name(body.nodeId));
    case "set_frontier":
      return m.opSetFrontier(name(body.nodeId));
    case "clear_frontier":
      return m.opCloseFrontier(name(body.nodeId));
    case "set_status":
      return m.opMark(name(body.nodeId), body.status);
  }
}

/**
 * Unresolved operations of an input. Approvability comes from #6: its blocked list,
 * the operation status and rejected prerequisites.
 */
export function reviewOps(proposal: ProposalView | null, basis: ComparisonView, names: Map<string, string>): ReviewOp[] {
  if (!proposal) return [];
  const all = new Map(proposal.operations.map((op) => [op.id, op]));
  const named = new Map(names);
  for (const node of [...proposal.graph.nodes, ...proposal.mergeTargets]) named.set(node.id, node.title);
  const blocked = new Map(basis.blockedReviewOps.map((item) => [item.opId, item.reason]));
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
  return proposal.operations
    .filter((op) => op.status === "pending" || op.status === "conflict")
    .map((op) => {
      const rejected = rejectedBelow(op);
      const prerequisite = rejected ? operationLabel(all.get(rejected)!, named, proposal) : null;
      const reason = prerequisite
        ? getMessages().rejectedPrerequisite(prerequisite)
        : (blocked.get(op.id) ?? (op.status === "conflict" ? (op.conflict?.reason ?? getMessages().conflictsNewer) : null));
      return { op, label: operationLabel(op, named, proposal), blocked: reason };
    });
}
