import type { NewPatchOpInput } from "./repository";
import type { Graph, GraphRevisionChange } from "./types";

/**
 * A creating op whose canonical node reference existed at the patch's base but is gone from the head (#16 §7.4, #17 §5.3).
 * #6 stores every `add_edge` and `attach_source` as a draft row with real foreign keys to `nodes`, so such an op cannot be
 * kept as a `conflict` draft. It is refused as a whole, before any write, with `REFERENCE_REMOVED_SINCE_BASE`.
 * Ops that only modify existing entities create no FK-bound draft rows and keep #6's normal `conflict` behaviour.
 */
export interface RemovedReference {
  opId: string | null;
  /** Position of the op in the request. */
  index: number;
  role: "edge.sourceId" | "edge.targetId" | "attach_source.nodeId" | "add_node.possibleDuplicateOf";
  id: string;
  changedInSeq: number;
  /** Where the node went when it was merged (the end of the merge chain that is still present at the head). */
  mergedInto?: string;
}

export function findRemovedReferences(
  operations: readonly NewPatchOpInput[],
  base: Graph,
  head: Graph,
  changesSinceBase: readonly GraphRevisionChange[],
): RemovedReference[] {
  const atBase = new Set(base.nodes.map((n) => n.id));
  const atHead = new Set(head.nodes.map((n) => n.id));
  const created = new Set<string>();
  for (const op of operations) if (op.kind === "add_node" && op.node.id) created.add(op.node.id);

  const removal = new Map<string, { seq: number; mergedInto?: string }>();
  for (const change of changesSinceBase) {
    if (change.entityType !== "node" || (change.changeKind !== "deleted" && change.changeKind !== "merged")) continue;
    const into = change.changeKind === "merged" ? (change.after as { mergedInto?: unknown } | null)?.mergedInto : undefined;
    removal.set(change.entityId, { seq: change.revisionSeq ?? 0, ...(typeof into === "string" ? { mergedInto: into } : {}) });
  }

  const found: RemovedReference[] = [];
  const check = (index: number, opId: string | null, role: RemovedReference["role"], id: string) => {
    if (created.has(id) || !atBase.has(id) || atHead.has(id)) return;
    const gone = removal.get(id);
    if (!gone) return;
    let target = gone.mergedInto;
    for (let hops = 0; target !== undefined && !atHead.has(target) && hops < 64; hops++) target = removal.get(target)?.mergedInto;
    found.push({ opId, index, role, id, changedInSeq: gone.seq, ...(target !== undefined && atHead.has(target) ? { mergedInto: target } : {}) });
  };
  operations.forEach((op, index) => {
    const opId = op.opId ?? null;
    if (op.kind === "add_edge") {
      check(index, opId, "edge.sourceId", op.edge.sourceId);
      check(index, opId, "edge.targetId", op.edge.targetId);
    } else if (op.kind === "attach_source") {
      check(index, opId, "attach_source.nodeId", op.nodeId);
    } else if (op.kind === "add_node" && op.possibleDuplicateOf) {
      check(index, opId, "add_node.possibleDuplicateOf", op.possibleDuplicateOf.nodeId);
    }
  });
  return found;
}
