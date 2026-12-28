import { z } from "zod";
import { CLAIM_ORIGINS, EDGE_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES, type SourceAnchor } from "../domain/types";
import { ValidatePatchInputSchema } from "../agentTools/schemas";
import type { RuntimePatchOutputSchema, PatchOpName } from "./patchContract";

const generationType = z.enum(["ai_extracted", "ai_generated", "ai_transformed"]);
const anchor = z.strictObject({ lineStart: z.number().int().min(1), lineEnd: z.number().int().min(1), quote: z.string() });
const claim = z.strictObject({ origin: z.enum(CLAIM_ORIGINS), speaker: z.string().nullable(), evidence: z.string().nullable() });
const frontier = z.strictObject({ nextAction: z.string().nullable(), potential: z.enum(LEVELS).nullable(), uncertainty: z.enum(LEVELS).nullable() });
const nodeId = z.string().min(1);
const knowledge = z.strictObject({
  title: z.string().min(1).optional(), body: z.string().optional(),
  type: z.enum(NODE_TYPES).optional(), confidence: z.number().min(0).max(1).optional(),
});
const operation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("add_node"), node: z.strictObject({
    id: nodeId, type: z.enum(NODE_TYPES), title: z.string().min(1), body: z.string(),
    sourceId: nodeId, anchor: anchor.nullable(), claimAttribution: claim,
    generationType, confidence: z.number().min(0).max(1).nullable(),
    frontier: frontier.nullable(), status: z.enum(NODE_STATUSES).optional(), stopNote: z.string().nullable().optional(),
  }) }),
  z.strictObject({ kind: z.literal("add_edge"), edge: z.strictObject({
    sourceId: nodeId, targetId: nodeId, type: z.enum(EDGE_TYPES), generationType,
  }) }),
  z.strictObject({ kind: z.literal("attach_source"), nodeId, sourceId: nodeId, anchor, claimAttribution: claim }),
  z.strictObject({ kind: z.literal("update_node"), nodeId, set: knowledge }),
  z.strictObject({ kind: z.literal("set_status"), nodeId, status: z.enum(NODE_STATUSES), stopNote: z.string().nullable() }),
  z.strictObject({ kind: z.literal("set_frontier"), nodeId, set: frontier }),
  z.strictObject({ kind: z.literal("clear_frontier"), nodeId }),
]);

export const PatchArtifactSchema = z.strictObject({
  domain: z.string(),
  // Revision is injected by the dispatcher. The model supplies only proposal data.
  patch: ValidatePatchInputSchema.pick({ operations: true }).extend({ operations: z.array(operation).max(200) }),
  mergeCandidates: z.array(z.strictObject({ key: z.string(), existingNodeId: z.string(), likelihood: z.number().min(0).max(1), reason: z.string() })),
  notes: z.array(z.string()),
});

/** Adapt the domain-validated operations to the existing conversation attribution and proposal compiler. */
export function patchArtifactToLegacy(
  raw: unknown,
  sourcesByKey: ReadonlyMap<string, { id: string }>,
  quoteMatches?: (sourceId: string, span: SourceAnchor) => boolean,
): z.infer<typeof RuntimePatchOutputSchema> | null {
  const parsed = PatchArtifactSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { domain, patch, mergeCandidates, notes } = parsed.data;
  const keys = new Map([...sourcesByKey].map(([key, source]) => [source.id, key]));
  const attachments = new Map<string, Extract<z.infer<typeof operation>, { kind: "attach_source" }>>();
  for (const op of patch.operations) {
    if (op.kind === "attach_source") {
      // Ambiguous grounding must fail the whole artifact.
      if (attachments.has(op.nodeId) || (quoteMatches && !quoteMatches(op.sourceId, op.anchor))) return null;
      attachments.set(op.nodeId, op);
    }
  }
  const operations: Record<string, unknown>[] = [];
  const grounding = (sourceId: string, span: z.infer<typeof anchor> | null, attribution: z.infer<typeof claim>) => ({
    sourceKey: keys.get(sourceId), lineStart: span?.lineStart ?? null, lineEnd: span?.lineEnd ?? null,
    claimOrigin: attribution.origin, claimSpeaker: attribution.speaker, reason: attribution.evidence ?? "",
  });
  for (const op of patch.operations) {
    const kind: PatchOpName = op.kind;
    if (op.kind === "add_node") {
      const n = op.node;
      if (!keys.has(n.sourceId) || (n.anchor && quoteMatches && !quoteMatches(n.sourceId, n.anchor))) return null;
      operations.push({ ...n, op: kind, key: n.id, ...grounding(n.sourceId, n.anchor, n.claimAttribution) });
    } else if (op.kind === "add_edge") {
      operations.push({ op: kind, source: op.edge.sourceId, target: op.edge.targetId, edgeType: op.edge.type, generationType: op.edge.generationType });
    } else {
      const cited = attachments.get(op.nodeId);
      if (!cited || !keys.has(cited.sourceId) || !cited.claimAttribution.evidence?.trim()) return null;
      operations.push({
        op: kind, nodeId: op.nodeId, ...grounding(cited.sourceId, cited.anchor, cited.claimAttribution),
        ...(op.kind === "update_node" ? op.set : {}),
        ...(op.kind === "set_status" ? { status: op.status, stopNote: op.stopNote } : {}),
        ...(op.kind === "set_frontier" ? { frontier: op.set } : {}),
      });
    }
  }
  return { domain, operations, mergeCandidates, notes };
}
