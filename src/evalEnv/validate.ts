import { validatePatchAtRevision } from "../agentTools/validatePatchTool";
import { UnprocessableError, type NewPatchOpInput } from "../domain/repository";
import { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { checkAnchorExact } from "./anchors";
import type { SourceRef } from "./candidate";
import type { GraphAgentEnv } from "./env";
import type { RunConfig } from "./types";

export interface Diagnostic {
  opId: string;
  code: string;
  message?: string;
}

/** Spec §4.3 step 2: statuses of the evaluator-side verdict. `stale` cannot occur in v1 (nothing moves head). */
export type Verdict =
  | { status: "valid"; diagnostics: []; candidateDigest?: `sha256:${string}` }
  | { status: "invalid"; diagnostics: Diagnostic[]; candidateDigest?: `sha256:${string}` }
  | { status: "unavailable" | "stale"; diagnostics: Diagnostic[]; reason: string; candidateDigest?: `sha256:${string}` };

/**
 * Authorized source set `A` (§4.3): the task's source IDs ∪ every source proven at S0 by an explicit `sourceRefs`
 * entry. Never "all sources of the workspace", which is what plain #6 admission uses.
 */
export async function authorizedSources(env: GraphAgentEnv, sourceRefs: readonly SourceRef[]): Promise<Set<string>> {
  const authorized = new Set(env.sourceIds.task);
  const graph = await env.repo.getGraphAt(env.s0.seq);
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const ref of sourceRefs) {
    const node = nodes.get(ref.nodeId);
    if (!node) continue;
    if (ref.anchorId !== null) {
      const anchor = graph.anchors.find((a) => a.id === ref.anchorId);
      if (anchor && anchor.nodeId === ref.nodeId && anchor.sourceId === ref.sourceId) authorized.add(ref.sourceId);
    } else if (node.provenance.anchor && node.provenance.sourceId === ref.sourceId) {
      authorized.add(ref.sourceId);
    }
  }
  return authorized;
}

export async function validateAtS0(input: Parameters<typeof validateAdmissionAtS0>[0]): Promise<Verdict> {
  const { env, operations, sourceRefs, run } = input;
  const result = await validatePatchAtRevision(env.db.sql, {
    workspaceId: "default",
    principalId: "explorer-local-evaluator",
    revision: { seq: env.s0.seq, revisionId: env.s0.revisionId },
    producingClaimOrigin: run.producingClaimOrigin,
    producingSpeaker: run.producingSpeaker,
    taskSourceIds: env.sourceIds.task,
  }, {
    operations: operations.map((op) => op.kind === "add_node" && op.node.anchor
      ? { ...op, node: { ...op.node, sourceId: env.sourceIds.primary } }
      : op),
    sourceRefs: [...sourceRefs],
  }, { toolCallId: null, deadlineMs: 15_000, now: () => new Date(env.s0.createdAt) });
  const diagnostics = result.diagnostics.map(({ opId, code, message }) => ({ opId: opId ?? operations[0]?.opId ?? "-", code, message }));
  const candidateDigest = result.candidateDigest as `sha256:${string}`;
  if (result.status === "valid") return { status: "valid", diagnostics: [], candidateDigest };
  if (result.status === "invalid") return { status: "invalid", diagnostics, candidateDigest };
  return { status: result.status, diagnostics, reason: diagnostics[0]?.code ?? result.status, candidateDigest };
}

/**
 * Slice 1–2 pure verdict: #6 admission (`createPatchProposal`: materialization + `validatePatch`) on a throw-away copy of
 * the authoritative S0 database, then the evaluator's `A`-membership and exact-anchor checks on the same operations.
 * The candidate's grant is not involved (there is none in slice 1), and nothing here writes to the authoritative database.
 */
export async function validateAdmissionAtS0(input: { env: GraphAgentEnv; operations: NewPatchOpInput[]; sourceRefs: readonly SourceRef[]; run: RunConfig }): Promise<Verdict> {
  const { env, operations, run } = input;
  const diagnostics: Diagnostic[] = [];

  const seen = new Set<string>();
  for (const op of operations) {
    const id = op.opId!;
    if (seen.has(id)) diagnostics.push({ opId: id, code: "DUPLICATE_OP_ID" });
    seen.add(id);
  }

  if (diagnostics.length === 0) {
    const clone = await env.db.clone();
    try {
      let tick = 0;
      let n = 0;
      const repo = new SqlGraphRepository(clone.sql, {
        now: () => new Date(Date.UTC(2026, 0, 2) + tick++ * 1000),
        newId: () => `throwaway-${(n++).toString(16)}`,
      });
      try {
        await repo.createPatchProposal({
          operations,
          sourceId: env.sourceIds.primary,
          producingClaimOrigin: run.producingClaimOrigin,
          producingSpeaker: run.producingSpeaker,
        });
      } catch (error) {
        if (error instanceof UnprocessableError && error.code === "ATTRIBUTION_NOT_ALLOWED") {
          // Materialization refuses an attribution the node's generation type forbids (#3). That is the candidate's
          // doing, not an environment fault: surface it as a diagnostic on the offending operation (C6).
          diagnostics.push({ opId: attributionOpId(operations, error), code: "ATTRIBUTION_NOT_ALLOWED", message: error.message });
        } else if (error instanceof UnprocessableError && error.code === "INVALID_PATCH") {
          const errors = ((error.details?.errors as Array<{ opId: string; code: string; message?: string }> | undefined) ?? []);
          for (const e of errors) diagnostics.push({ opId: e.opId, code: e.code, message: e.message });
          if (errors.length === 0) diagnostics.push({ opId: operations[0]?.opId ?? "-", code: "INVALID_PATCH", message: error.message });
        } else {
          return { status: "unavailable", diagnostics: [], reason: `admission failed unexpectedly: ${(error as Error).message}` };
        }
      }
    } finally {
      await clone.close();
    }
  }

  // Evaluator checks that plain #6 admission does not do (A-membership, exact anchors).
  const authorized = await authorizedSources(env, input.sourceRefs);
  const content = new Map((await env.repo.listSources()).map((s) => [s.id, s.content]));
  const primary = env.sourceIds.primary;
  const s0Nodes = new Map((await env.repo.getGraphAt(env.s0.seq)).nodes.map((n) => [n.id, n]));
  const unauthorized = new Set<string>();
  const sourceRefWrites = new Map<string, number>();
  for (const op of operations) if (op.kind === "update_node" && op.set.sourceRefs !== undefined) sourceRefWrites.set(op.nodeId, (sourceRefWrites.get(op.nodeId) ?? 0) + 1);
  for (const op of operations) {
    const opId = op.opId!;
    if (op.kind === "attach_source") {
      if (!authorized.has(op.sourceId!)) {
        unauthorized.add(opId);
        continue;
      }
      if (op.anchor) pushAnchor(diagnostics, opId, content.get(op.sourceId!), op.anchor);
    } else if (op.kind === "update_node" && op.set.sourceRefs !== undefined) {
      // Any write of a source id must be authorized. Keeping an id the node already carries at S0 is not a new claim, but
      // only when this is the node's single `sourceRefs` write: with several, an earlier one may have removed the id and a
      // later one would be re-adding it (needs `A` like any other new claim).
      const existing = new Set(sourceRefWrites.get(op.nodeId) === 1 ? (s0Nodes.get(op.nodeId)?.sourceRefs ?? []) : []);
      if (op.set.sourceRefs.some((id) => !authorized.has(id) && !existing.has(id))) unauthorized.add(opId);
    } else if (op.kind === "add_node" && op.node.anchor) {
      pushAnchor(diagnostics, opId, content.get(primary), op.node.anchor);
    }
  }
  if (unauthorized.size > 0) {
    // An unknown id and a workspace-existing but unauthorized id must be indistinguishable (spec §4.3 / #21 §5.5):
    // one SOURCE_NOT_FOUND per such operation, replacing admission's source-related diagnostics only (an attribution
    // violation on the same operation stays visible to C6).
    const sourceDiagnostic = (d: Diagnostic) => d.code === "SOURCE_NOT_FOUND" || (d.code === "DANGLING_REFERENCE" && /^source /.test(d.message ?? ""));
    const kept = diagnostics.filter((d) => !(unauthorized.has(d.opId) && sourceDiagnostic(d)));
    diagnostics.length = 0;
    diagnostics.push(...kept);
    for (const opId of unauthorized) diagnostics.push({ opId, code: "SOURCE_NOT_FOUND" });
  }

  return diagnostics.length === 0 ? { status: "valid", diagnostics: [] } : { status: "invalid", diagnostics };
}

function pushAnchor(out: Diagnostic[], opId: string, content: string | undefined, anchor: { lineStart: number; lineEnd: number; quote: string }): void {
  if (content === undefined) {
    out.push({ opId, code: "SOURCE_NOT_FOUND" });
    return;
  }
  const check = checkAnchorExact(content, anchor);
  if (!check.ok) out.push({ opId, code: check.code });
}

/** Best-effort mapping of a materialization-time attribution refusal back to the operation that caused it. */
function attributionOpId(operations: NewPatchOpInput[], error: UnprocessableError): string {
  const direct = error.details?.opId;
  if (typeof direct === "string" && operations.some((op) => op.opId === direct)) return direct;
  const nodeId = (error.details?.nodeId as string | null | undefined) ?? null;
  for (const op of operations) {
    if (op.kind === "add_node" && ((nodeId !== null && op.node.id === nodeId) || error.message.startsWith(`node "${op.node.title}"`))) return op.opId!;
    if ((op.kind === "update_node" || op.kind === "attach_source") && nodeId !== null && op.nodeId === nodeId) return op.opId!;
    if (op.kind === "merge_nodes" && nodeId !== null && (op.intoId === nodeId || op.fromId === nodeId)) return op.opId!;
  }
  return operations[0]?.opId ?? "-";
}
