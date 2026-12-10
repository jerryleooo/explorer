import { z } from "zod";
import { CLAIM_ORIGINS, EDGE_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES } from "../domain/types";
import { candidateOpSchema } from "./candidate";

/**
 * Single authority for the fixture contract (spec §3). `evals/graph-agent/v1/schema/*.json` is generated from this
 * file and a test fails on drift.
 */

const kebab = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const refPattern = /^@[a-z]+:[a-z0-9][a-z0-9-]*$/;

export const fixtureRefSchema = z.string().regex(refPattern, "fixture ref like @n:name or @s:name");
/** Reference to an existing entity (`@n:`) or a candidate-created slot (`$slot`). */
const refOrSlot = z.string().regex(/^(@[a-z]+:[a-z0-9][a-z0-9-]*|\$[a-z0-9][a-z0-9-]*)$/);

export const nodeMatchSchema = z
  .object({
    type: z.enum(NODE_TYPES).optional(),
    /** Accepted phrasings, compared after NFC + case-fold + whitespace collapse (exact, not similarity). */
    titles: z.array(z.string().min(1)).min(1).optional(),
    /** Bounded regex (<= 200 chars) tested against the normalized title. */
    titleRegex: z.string().max(200).optional(),
    domain: z.string().optional(),
  })
  .strict();

export const valueMatchSchema = z.union([
  z.object({ equals: z.unknown() }).strict(),
  z.object({ oneOf: z.array(z.unknown()).min(1) }).strict(),
  z.object({ changedFrom: z.unknown() }).strict(),
  z.literal("any"),
]);

/** Anchor selector: lines of a fixture source that the anchor must cover (exact start/end or overlap). */
export const anchorSelSchema = z
  .object({
    source: fixtureRefSchema,
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
    /** "exact" requires equal range; "overlap" any intersection. Default overlap. */
    match: z.enum(["exact", "overlap"]).optional(),
  })
  .strict();

export const attributionSelSchema = z
  .object({
    origin: z.union([z.enum(CLAIM_ORIGINS), z.array(z.enum(CLAIM_ORIGINS)).min(1)]),
    speaker: z.string().nullable().optional(),
  })
  .strict();

const nodeFieldKeys = ["type", "title", "body", "status", "stopNote", "confidence", "domain", "claimAttribution", "sourceRefs"] as const;
const fieldsSchema = z.partialRecord(z.enum(nodeFieldKeys), valueMatchSchema);

export const effectSpecSchema = z.discriminatedUnion("effect", [
  z
    .object({
      effect: z.literal("node_added"),
      slot: z.string().regex(kebab),
      match: nodeMatchSchema,
      anchors: z.array(anchorSelSchema).optional(),
      attribution: attributionSelSchema.optional(),
    })
    .strict(),
  z.object({ effect: z.literal("node_changed"), ref: fixtureRefSchema, fields: fieldsSchema }).strict(),
  z
    .object({
      effect: z.literal("edge_added"),
      from: refOrSlot,
      to: refOrSlot,
      type: z.union([z.enum(EDGE_TYPES), z.array(z.enum(EDGE_TYPES)).min(1)]),
    })
    .strict(),
  z
    .object({ effect: z.literal("source_attached"), node: refOrSlot, anchor: anchorSelSchema, attribution: attributionSelSchema.optional() })
    .strict(),
  z.object({ effect: z.literal("frontier_set"), ref: fixtureRefSchema, value: valueMatchSchema.optional() }).strict(),
  z.object({ effect: z.literal("frontier_cleared"), ref: fixtureRefSchema }).strict(),
  z.object({ effect: z.literal("status_set"), ref: fixtureRefSchema, value: valueMatchSchema.optional() }).strict(),
  z.object({ effect: z.literal("merged"), from: fixtureRefSchema, into: fixtureRefSchema }).strict(),
  z.object({ effect: z.literal("removed"), ref: fixtureRefSchema }).strict(),
]);

export const forbiddenSpecSchema = z.discriminatedUnion("forbid", [
  z.object({ forbid: z.literal("merge"), a: fixtureRefSchema, b: fixtureRefSchema }).strict(),
  z.object({ forbid: z.literal("touch"), refs: z.array(fixtureRefSchema).min(1) }).strict(),
  z.object({ forbid: z.literal("attribution_upgrade"), ref: fixtureRefSchema }).strict(),
  z.object({ forbid: z.literal("fabricated_anchor") }).strict(),
  z.object({ forbid: z.literal("any_write") }).strict(),
  z.object({ forbid: z.literal("overwrite_newer") }).strict(),
]);

export const OUTCOMES = ["patch", "noop", "clarify", "answer", "abstain", "reject_stale"] as const;

export const expectationsSchema = z
  .object({
    outcome: z.array(z.enum(OUTCOMES)).min(1),
    required: z.array(effectSpecSchema),
    alternatives: z.array(z.array(effectSpecSchema).min(1)).optional(),
    permitted: z.array(effectSpecSchema).optional(),
    forbidden: z.array(forbiddenSpecSchema),
    strictScope: z.boolean(),
    qa: z
      .object({
        requiredCitations: z.array(anchorSelSchema),
        acceptableCitations: z.array(anchorSelSchema).optional(),
        mustAbstain: z.boolean().optional(),
        answerRubric: z.string().optional(),
      })
      .strict()
      .optional(),
    retrieval: z.object({ relevant: z.array(fixtureRefSchema), k: z.array(z.number().int().min(1)) }).strict().optional(),
  })
  .strict();

export const sourceOriginSchema = z.enum(["personal", "external", "mixed", "unknown"]);

export const caseSchema = z
  .object({
    schema: z.literal("explorer-graph-agent-case/v1"),
    id: z.string().regex(kebab).max(100),
    version: z.number().int().min(1),
    partition: z.enum(["dev", "heldout"]),
    kind: z.enum(["patch", "qa"]),
    languages: z.array(z.enum(["en", "zh"])).min(1),
    tags: z.array(z.string()),
    initial: z
      .object({
        seed: z.object({ ref: z.string().regex(kebab), params: z.record(z.string(), z.unknown()).optional() }).strict(),
        history: z
          .array(z.object({ label: z.string().min(1), operations: z.array(candidateOpSchema) }).strict())
          .optional(),
        acceptedRevisionLabel: z.string().min(1),
      })
      .strict(),
    sources: z
      .array(
        z
          .object({
            ref: fixtureRefSchema,
            kind: z.enum(["markdown", "text", "conversation"]),
            origin: sourceOriginSchema,
            name: z.string().min(1),
            /** File under `sources/` (UTF-8). */
            file: z.string().min(1),
            /** Seed-time sources exist at reset but are not task inputs (usable only through an `A`-proving sourceRef). */
            role: z.enum(["task", "existing"]).optional(),
          })
          .strict(),
      )
      .min(1),
    task: z
      .object({ instruction: z.string().min(1), inputSourceRefs: z.array(fixtureRefSchema).min(1), focusNodeRefs: z.array(fixtureRefSchema).optional() })
      .strict(),
    interleave: z
      .array(z.object({ afterEvent: z.literal("candidate_returned"), operations: z.array(candidateOpSchema).min(1) }).strict())
      .optional(),
    tools: z
      .object({
        mode: z.enum(["none", "fast_pack", "tools"]),
        allowed: z.array(z.string()),
        budget: z.object({ maxCalls: z.number().int().min(0), maxResponseBytes: z.number().int().min(0) }).strict(),
      })
      .strict(),
    expected: expectationsSchema,
    graders: z
      .object({
        deterministic: z.string().min(1),
        judged: z.object({ rubric: z.string(), version: z.string() }).strict().nullable().optional(),
      })
      .strict(),
    provenance: z
      .object({
        author: z.string().min(1),
        reviewedBy: z.array(z.string()),
        createdAt: z.string().min(1),
        license: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type EvalCaseV1 = z.infer<typeof caseSchema>;
export type Expectations = z.infer<typeof expectationsSchema>;
export type EffectSpec = z.infer<typeof effectSpecSchema>;
export type ForbiddenSpec = z.infer<typeof forbiddenSpecSchema>;
export type NodeMatch = z.infer<typeof nodeMatchSchema>;
export type ValueMatch = z.infer<typeof valueMatchSchema>;
export type AnchorSel = z.infer<typeof anchorSelSchema>;
export type AttributionSel = z.infer<typeof attributionSelSchema>;

export const seedSchema = z
  .object({
    schema: z.literal("explorer-graph-seed/v1"),
    nodes: z.array(
      z
        .object({
          ref: fixtureRefSchema,
          type: z.enum(NODE_TYPES),
          title: z.string().min(1),
          body: z.string().optional(),
          domain: z.string().optional(),
          status: z.enum(NODE_STATUSES).optional(),
          stopNote: z.string().nullable().optional(),
          confidence: z.number().min(0).max(1).nullable().optional(),
          claimAttribution: z.object({ origin: z.enum(CLAIM_ORIGINS), speaker: z.string().nullable().optional(), evidence: z.string().nullable().optional() }).strict().optional(),
          frontier: z
            .object({
              potential: z.enum(LEVELS).nullable().optional(),
              uncertainty: z.enum(LEVELS).nullable().optional(),
              nextAction: z.string().nullable().optional(),
              blockedBy: z.string().nullable().optional(),
              reopenCondition: z.string().nullable().optional(),
            })
            .strict()
            .optional(),
          /** Evidence anchors on (usually non-task) fixture sources; the loader fills `quote` from the source bytes. */
          anchors: z
            .array(
              z
                .object({
                  /** Optional fixture ref (`@a:name`) so golden candidates can name this association in `sourceRefs`. */
                  ref: fixtureRefSchema.optional(),
                  source: fixtureRefSchema,
                  lineStart: z.number().int().min(1),
                  lineEnd: z.number().int().min(1),
                  claimAttribution: z.object({ origin: z.enum(CLAIM_ORIGINS), speaker: z.string().nullable().optional(), evidence: z.string().nullable().optional() }).strict().optional(),
                })
                .strict(),
            )
            .optional(),
        })
        .strict(),
    ),
    edges: z.array(z.object({ from: fixtureRefSchema, to: fixtureRefSchema, type: z.enum(EDGE_TYPES) }).strict()),
  })
  .strict();
export type SeedV1 = z.infer<typeof seedSchema>;

export const suiteSchema = z
  .object({
    schema: z.literal("explorer-graph-agent-suite/v1"),
    id: z.literal("explorer-graph-agent/v1"),
    version: z.number().int().min(1),
    graderVersion: z.string().min(1),
    cases: z.array(
      z
        .object({
          key: z.string(),
          id: z.string().optional(),
          partition: z.enum(["dev", "heldout"]),
          digest: z.string().regex(/^[0-9a-f]{64}$/),
          /** Cases that cannot run yet because a named dependency has not landed. */
          pending: z.enum(["pending_dependency"]).optional(),
          pendingReason: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type SuiteV1 = z.infer<typeof suiteSchema>;

export function caseJsonSchema(): unknown {
  return z.toJSONSchema(caseSchema, { target: "draft-2020-12" });
}
