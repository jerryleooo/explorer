import type { PatchOperationArtifact } from "./schema";

/**
 * Maps one EGF patch operation to the request shape `POST /api/patches` reads (`parsePatchOpInput`). Phase C builds
 * on it; today it is the executable statement of how the two operation vocabularies correspond. Temp IDs stay as
 * given: minting real IDs is the importer's job (#6 I5).
 */
export function toPatchRequestOp(operation: PatchOperationArtifact): Record<string, unknown> {
  const { opId, dependsOn, op } = operation;
  switch (op.kind) {
    case "add_node":
      return { opId, dependsOn, kind: op.kind, node: { id: op.nodeId, ...op.node } };
    case "add_edge":
      return {
        opId,
        dependsOn,
        kind: op.kind,
        edge: { id: op.edgeId, sourceId: op.sourceId, targetId: op.targetId, type: op.type, ...(op.generationType ? { generationType: op.generationType } : {}) },
      };
    default:
      return { opId, dependsOn, ...op };
  }
}
