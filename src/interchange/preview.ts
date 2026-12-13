/**
 * The preview of a reviewed import, in the terms of #17 §5.5: what the #6 proposal would show (per-op state), and the digests
 * that identify exactly what the user saw. Pure functions over what `previewPatchProposal` and the compile returned.
 */
import type { BlockedOp, GraphDiff, PatchOperation } from "../domain/types";
import { digestOf } from "./canonical";
import type { Diagnostic } from "./diagnostics";

export interface OpPreview {
  opId: string;
  kind: string;
  /** `pending`/`conflict`/`blocked` are what #6 assigns the would-be proposal's op; `invalid` is an op with an error diagnostic. */
  state: "pending" | "conflict" | "blocked" | "invalid";
  conflict?: { entityType: string; entityId: string; changedInSeq: number };
  blocked?: BlockedOp;
  diagnostics: Diagnostic[];
}

export interface PreviewIdentity {
  artifactDigest: string;
  options: { layout: "keep" | "ignore"; rebaseToCurrentHead: boolean };
  compiledAgainst: { seq: number; revisionId: string };
  head: { seq: number; revisionId: string };
  candidateDigest: string;
  /** Content hash of the submitted text, which the proposal stores for review: another text is another preview, even when it compiles to the same ops. */
  sourceText: string | null;
}

export const previewDigestOf = (identity: PreviewIdentity): Promise<string> => digestOf(identity);

/**
 * `sha256(JCS({ base, normalizedOps }))` (#21): IDs minted by this compile (new nodes, edges and anchors) are renamed
 * `$1…$n` by first appearance and op IDs are dropped (their position is kept), so equal patches have equal digests whatever
 * IDs this attempt happened to mint.
 */
export async function candidateDigestOf(operations: readonly unknown[], base: number | null, mintedIds: readonly string[] = []): Promise<string> {
  const minted = new Set<string>(mintedIds);
  for (const op of operations as Array<Record<string, any>>) {
    const id = op.kind === "add_node" ? op.node?.id ?? op.nodeId : op.kind === "add_edge" ? op.edge?.id ?? op.edgeId : op.kind === "attach_source" ? op.anchorId : undefined;
    if (typeof id === "string") minted.add(id);
  }
  const position = new Map<string, string>();
  (operations as Array<Record<string, any>>).forEach((op, i) => typeof op.opId === "string" && position.set(op.opId, `#${i + 1}`));
  const rename = new Map<string, string>();
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!minted.has(value)) return value;
      if (!rename.has(value)) rename.set(value, `$${rename.size + 1}`);
      return rename.get(value);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "opId") continue;
        out[k] = k === "dependsOn" && Array.isArray(v) ? v.map((d) => position.get(d as string) ?? d) : visit(v);
      }
      return out;
    }
    return value;
  };
  return digestOf({ base, normalizedOps: operations.map((op) => visit(op)) });
}

/** Per-op state of the would-be proposal: `blocked` carries #6's `BlockedOp`, `conflict` the entity changed in `(base, head]`. */
export function opPreviews(operations: readonly PatchOperation[], preview: GraphDiff, artifactOpIds: Record<string, string>, diagnostics: readonly Diagnostic[]): OpPreview[] {
  const blocked = new Map<string, BlockedOp>((preview.blocked ?? []).map((b) => [b.opId, b]));
  return operations.map((op): OpPreview => {
    const artifactId = artifactOpIds[op.id] ?? op.id;
    const b = blocked.get(op.id);
    const base = { opId: artifactId, kind: op.op.kind, diagnostics: diagnostics.filter((d) => d.opId === artifactId) };
    if (!b) return { ...base, state: "pending" };
    const isConflict = b.code === undefined && b.entityType !== undefined && b.entityId !== undefined && typeof b.changedInSeq === "number";
    return isConflict
      ? { ...base, state: "conflict", conflict: { entityType: b.entityType!, entityId: b.entityId!, changedInSeq: b.changedInSeq as number }, blocked: { ...b, opId: artifactId } }
      : { ...base, state: "blocked", blocked: { ...b, opId: artifactId, ...(b.dependencyOpIds ? { dependencyOpIds: b.dependencyOpIds.map((d) => artifactOpIds[d] ?? d) } : {}) } };
  });
}
