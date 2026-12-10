import { z } from "zod";
import { CLAIM_ORIGINS, EDGE_TYPES, GENERATION_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES } from "../domain/types";
import type { NewPatchOpInput } from "../domain/repository";

/**
 * Strict candidate schema (spec §2 *Candidate*, §4.3 *Source binding*). `additionalProperties: false` everywhere:
 * policy inputs (`producingClaimOrigin`, `producingSpeaker`), proposal-level `source`/`sourceId`/`domain` and a
 * missing `attach_source.sourceId` all fail parsing (`invalid_schema`, the same outcome as #21's `INVALID_ARGS`).
 */

const anchor = z.object({ lineStart: z.number().int(), lineEnd: z.number().int(), quote: z.string() }).strict();
const claim = z
  .object({ origin: z.enum(CLAIM_ORIGINS), speaker: z.string().nullable().optional(), evidence: z.string().nullable().optional() })
  .strict();
const claimPartial = claim.partial().strict();
const frontierKnowledge = z
  .object({
    potential: z.enum(LEVELS).nullable(),
    uncertainty: z.enum(LEVELS).nullable(),
    nextAction: z.string().nullable(),
    blockedBy: z.string().nullable(),
    reopenCondition: z.string().nullable(),
  })
  .strict();
const nodeKnowledgePartial = z
  .object({
    type: z.enum(NODE_TYPES),
    title: z.string(),
    body: z.string(),
    status: z.enum(NODE_STATUSES),
    stopNote: z.string().nullable(),
    confidence: z.number().nullable(),
    domain: z.string(),
    claimAttribution: claim,
    sourceRefs: z.array(z.string()),
  })
  .partial()
  .strict();

const opBase = { opId: z.string().min(1).optional(), dependsOn: z.array(z.string()).optional() };

export const candidateOpSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...opBase,
      kind: z.literal("add_node"),
      node: z
        .object({
          id: z.string().min(1).optional(),
          type: z.enum(NODE_TYPES),
          title: z.string(),
          body: z.string().optional(),
          domain: z.string().optional(),
          confidence: z.number().nullable().optional(),
          status: z.enum(NODE_STATUSES).optional(),
          stopNote: z.string().nullable().optional(),
          generationType: z.enum(GENERATION_TYPES).optional(),
          anchor: anchor.nullable().optional(),
          claimAttribution: claimPartial.optional(),
          frontier: z
            .object({
              potential: z.enum(LEVELS).nullable().optional(),
              uncertainty: z.enum(LEVELS).nullable().optional(),
              nextAction: z.string().nullable().optional(),
              blockedBy: z.string().nullable().optional(),
              reopenCondition: z.string().nullable().optional(),
            })
            .strict()
            .nullable()
            .optional(),
        })
        .strict(),
      possibleDuplicateOf: z.object({ nodeId: z.string(), reason: z.string() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      ...opBase,
      kind: z.literal("add_edge"),
      edge: z
        .object({
          id: z.string().min(1).optional(),
          sourceId: z.string(),
          targetId: z.string(),
          type: z.enum(EDGE_TYPES),
          generationType: z.enum(GENERATION_TYPES).optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...opBase, kind: z.literal("update_node"), nodeId: z.string(), set: nodeKnowledgePartial, expect: nodeKnowledgePartial.optional() }).strict(),
  z.object({ ...opBase, kind: z.literal("remove_node"), nodeId: z.string(), expect: nodeKnowledgePartial.optional() }).strict(),
  z
    .object({
      ...opBase,
      kind: z.literal("update_edge"),
      edgeId: z.string(),
      set: z.object({ type: z.enum(EDGE_TYPES) }).strict(),
      expect: z.object({ type: z.enum(EDGE_TYPES) }).strict().optional(),
    })
    .strict(),
  z.object({ ...opBase, kind: z.literal("remove_edge"), edgeId: z.string(), expect: z.object({ type: z.enum(EDGE_TYPES) }).strict().optional() }).strict(),
  z.object({ ...opBase, kind: z.literal("merge_nodes"), fromId: z.string(), intoId: z.string() }).strict(),
  z
    .object({
      ...opBase,
      kind: z.literal("attach_source"),
      nodeId: z.string(),
      /** Required: a missing sourceId would let #6 default to its "Typed patch" source (§4.3 Source binding). */
      sourceId: z.string().min(1),
      anchor: anchor.nullable().optional(),
      claimAttribution: claimPartial.optional(),
    })
    .strict(),
  z.object({ ...opBase, kind: z.literal("set_frontier"), nodeId: z.string(), set: frontierKnowledge, expect: frontierKnowledge.nullable().optional() }).strict(),
  z.object({ ...opBase, kind: z.literal("clear_frontier"), nodeId: z.string(), expect: frontierKnowledge.optional() }).strict(),
  z
    .object({
      ...opBase,
      kind: z.literal("set_status"),
      nodeId: z.string(),
      status: z.enum(NODE_STATUSES),
      stopNote: z.string().nullable().optional(),
      expect: z.object({ status: z.enum(NODE_STATUSES) }).strict().optional(),
    })
    .strict(),
]);

/** #20/#21 `EvidenceRef`: proves access to a source through an existing node/anchor association at S0. */
export const sourceRefSchema = z.object({ nodeId: z.string().min(1), anchorId: z.string().min(1).nullable(), sourceId: z.string().min(1) }).strict();
export type SourceRef = z.infer<typeof sourceRefSchema>;

export const candidateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("patch"), operations: z.array(candidateOpSchema).min(1).max(500), sourceRefs: z.array(sourceRefSchema).max(50).optional() }).strict(),
  z.object({ kind: z.literal("answer"), text: z.string(), citations: z.array(z.object({ nodeId: z.string(), anchorId: z.string(), sourceId: z.string(), lineStart: z.number().int(), lineEnd: z.number().int() }).strict()) }).strict(),
  z.object({ kind: z.enum(["noop", "clarify", "abstain", "reject_stale"]), note: z.string().optional() }).strict(),
]);

export type Candidate = z.infer<typeof candidateSchema>;
export type PatchCandidate = Extract<Candidate, { kind: "patch" }>;
export type CandidateOp = z.infer<typeof candidateOpSchema>;

export type ParseResult = { ok: true; candidate: Candidate } | { ok: false; issues: string[] };

export function parseCandidate(raw: unknown): ParseResult {
  const parsed = candidateSchema.safeParse(raw);
  if (parsed.success) return { ok: true, candidate: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
}

/** Candidate ops are a structural subset of #6's `NewPatchOpInput`. */
export function toPatchInput(ops: readonly CandidateOp[]): NewPatchOpInput[] {
  return ops as unknown as NewPatchOpInput[];
}
