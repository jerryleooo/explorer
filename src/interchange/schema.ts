/**
 * The EGF format, defined once with zod (spec §4.4). JSON Schemas under `schemas/egf/` are generated from these
 * definitions; runtime validation uses them directly (no ajv / `new Function`, which Workers forbid).
 */
import { z } from "zod";
import {
  CLAIM_BASES,
  CLAIM_ORIGINS,
  EDGE_TYPES,
  GENERATION_TYPES,
  LEVELS,
  NODE_STATUSES,
  NODE_TYPES,
  STORED_SOURCE_KINDS,
  SOURCE_ORIGINS,
} from "../domain/types";
import { API_LIMITS } from "./limits";

export const EGF_FORMAT = "explorer-graph";
export const EGF_VERSION = "1.0";
export const EGF_MAJOR = 1;
export const EGF_MINOR = 0;
/** Optional features this reader understands (spec §4.5). */
export const SUPPORTED_FEATURES = ["layout:live", "layout:historical-hint", "conversations", "map-placements"] as const;
export const ARTIFACT_KINDS = ["snapshot", "patch", "archive-manifest"] as const;
export const PATCH_OP_KINDS = [
  "add_node",
  "add_edge",
  "update_node",
  "remove_node",
  "update_edge",
  "remove_edge",
  "merge_nodes",
  "attach_source",
  "set_frontier",
  "clear_frontier",
  "set_status",
] as const;

const L = API_LIMITS;

/** Opaque, bounded entity IDs (spec §4.1): `[A-Za-z0-9._:-]{1,128}`. */
export const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const TEMP_ID_PATTERN = /^\$[A-Za-z0-9._:-]{1,127}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA = /^sha256:[0-9a-f]{64}$/;

export const idSchema = z.string().regex(ID_PATTERN, "IDs are 1-128 characters of [A-Za-z0-9._:-]");
export const tempIdSchema = z.string().regex(TEMP_ID_PATTERN, "temp IDs are $ followed by [A-Za-z0-9._:-]");
/** A reference inside a Patch: a canonical ID or a temp ID introduced by an add_* op. */
export const REF_PATTERN = /^(\$[A-Za-z0-9._:-]{1,127}|[A-Za-z0-9._:-]{1,128})$/;
export const refSchema = z.string().regex(REF_PATTERN, "IDs are 1-128 characters of [A-Za-z0-9._:-]; temp IDs start with $");
export const timestampSchema = z.string().regex(ISO_MS, "RFC 3339 UTC with milliseconds");
export const digestSchema = z.string().regex(SHA, "sha256:<64 hex>");

const nodeType = z.enum(NODE_TYPES);
const edgeType = z.enum(EDGE_TYPES);
const nodeStatus = z.enum(NODE_STATUSES);
const level = z.enum(LEVELS);
const generationType = z.enum(GENERATION_TYPES);
const authorship = z.enum(["human", "ai", "mixed"]);
const claimOrigin = z.enum(CLAIM_ORIGINS);
const sourceKind = z.enum(STORED_SOURCE_KINDS);
const sourceOrigin = z.enum(SOURCE_ORIGINS);

const title = z.string().max(L.titleChars);
const body = z.string().max(L.bodyChars);
const confidence = z.number().min(0).max(1).nullable();
const coordinate = z.number().finite().nullable();

/** The claim attribution an author may declare (a Patch): never a `basis`, which only the writer assigns (#3). */
export const claimAttributionDeclaredSchema = z.strictObject({
  origin: claimOrigin,
  speaker: z.string().max(L.speakerChars).nullable(),
  evidence: z.string().max(L.evidenceChars).nullable(),
});

/** Persisted attribution of a node or anchor: `basis` records how it was determined; absent means `legacy` (#3 S3). */
export const claimAttributionSchema = claimAttributionDeclaredSchema.extend({ basis: z.enum(CLAIM_BASES).optional() }).strict();

export const sourceAnchorSchema = z.strictObject({
  lineStart: z.number().int().min(0),
  lineEnd: z.number().int().min(0),
  quote: z.string().max(L.quoteChars),
});

/** Where an entity came from in another lineage; makes re-import idempotent (spec §7.3). */
export const interchangeRefSchema = z.strictObject({
  namespace: idSchema,
  externalId: idSchema,
  artifactDigest: digestSchema,
  jobId: idSchema,
});

export const provenanceSchema = z.strictObject({
  generationType,
  sourceId: idSchema.optional(),
  anchor: sourceAnchorSchema.optional(),
  mergedCount: z.number().int().min(0).optional(),
  capabilityId: z.string().max(200).optional(),
  capabilityVersion: z.string().max(200).optional(),
  model: z.string().max(200).optional(),
  traceId: z.string().max(200).optional(),
  sessionId: z.string().max(200).optional(),
  interchange: interchangeRefSchema.optional(),
});

export const attributionSchema = z.strictObject({
  authorship,
  generationType,
  provenance: provenanceSchema,
  approvedByHuman: z.boolean(),
  approvedAt: timestampSchema.nullable(),
});

export const layoutSchema = z.strictObject({ x: coordinate, y: coordinate, pinned: z.boolean() });

export const nodeRecordSchema = z.strictObject({
  id: idSchema,
  type: nodeType,
  title,
  body,
  status: nodeStatus,
  stopNote: z.string().max(L.bodyChars).nullable(),
  confidence,
  domain: z.string().max(L.titleChars),
  sourceRefs: z.array(idSchema),
  claimAttribution: claimAttributionSchema,
  attribution: attributionSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  layout: layoutSchema.optional(),
});

export const edgeRecordSchema = z.strictObject({
  id: idSchema,
  sourceId: idSchema,
  targetId: idSchema,
  type: edgeType,
  metadata: z.record(z.string(), z.unknown()),
  attribution: attributionSchema,
  createdAt: timestampSchema,
});

export const frontierRecordSchema = z.strictObject({
  nodeId: idSchema,
  potential: level.nullable(),
  uncertainty: level.nullable(),
  nextAction: z.string().max(L.bodyChars).nullable(),
  blockedBy: z.string().max(L.bodyChars).nullable(),
  reopenCondition: z.string().max(L.bodyChars).nullable(),
  lastExploredAt: timestampSchema,
  authorship,
  generationType,
  approvedByHuman: z.boolean(),
});

export const anchorRecordSchema = z.strictObject({
  id: idSchema,
  nodeId: idSchema,
  sourceId: idSchema,
  lineStart: z.number().int().min(0).nullable(),
  lineEnd: z.number().int().min(0).nullable(),
  quote: z.string().max(L.quoteChars).nullable(),
  claimAttribution: claimAttributionSchema,
  createdAt: timestampSchema,
});

export const sourceRecordSchema = z.strictObject({
  id: idSchema,
  kind: sourceKind,
  origin: sourceOrigin,
  name: z.string().max(L.titleChars * 4),
  content: z.string().max(L.sourceChars),
  contentHash: digestSchema,
  /** Optional citation details (#3 S3), as of the snapshot's revision. Stored only; never fetched. */
  author: z.string().max(L.titleChars * 4).nullable().optional(),
  publisher: z.string().max(L.titleChars * 4).nullable().optional(),
  originalUrl: z.string().max(2048).nullable().optional(),
  publishedAt: z.string().max(80).nullable().optional(),
  createdAt: timestampSchema,
});

export const boundaryRefSchema = z.strictObject({
  edge: edgeRecordSchema,
  outside: z.strictObject({
    nodeId: idSchema,
    type: nodeType,
    title,
    domain: z.string().max(L.titleChars),
    side: z.enum(["source", "target"]),
  }),
});

export const revisionRefSchema = z.strictObject({ namespace: idSchema, seq: z.number().int().min(0), revisionId: idSchema });

// ---------------------------------------------------------------- envelope

const extensionsSchema = z.record(z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)+$/, "reverse-DNS key"), z.unknown());

export const envelopeShape = {
  format: z.literal(EGF_FORMAT),
  formatVersion: z.string().regex(/^\d+\.\d+$/),
  namespace: idSchema,
  features: z.array(z.string().max(80)),
  requires: z.array(z.string().max(80)),
  generator: z.strictObject({ name: z.string().max(80), version: z.string().max(80), schemaLevel: z.string().max(20) }),
  generatedAt: timestampSchema.optional(),
  contentDigest: digestSchema,
  extensions: extensionsSchema.optional(),
};

// ---------------------------------------------------------------- snapshot

export const scopeSchema = z.strictObject({
  rootNodeIds: z.array(idSchema),
  depth: z.number().int().min(0).max(5),
  domains: z.array(z.string().max(L.titleChars)).nullable(),
  edgeTypes: z.array(edgeType).nullable(),
});

export const snapshotSchema = z.strictObject({
  ...envelopeShape,
  kind: z.literal("snapshot"),
  profile: z.literal("knowledge"),
  revision: z.strictObject({
    namespace: idSchema,
    seq: z.number().int().min(0),
    revisionId: idSchema,
    historyComplete: z.boolean(),
  }),
  scope: scopeSchema.nullable(),
  /** How source details were resolved (#3 §7): `fixed` per revision, or `live` with the cutoff that replays it. */
  sourceMetadata: z.strictObject({
    mode: z.enum(["fixed", "live"]),
    cutoff: z.record(idSchema, z.number().int().min(0)),
    /** Details before a source's first recorded correction are the baseline values, not a recorded history. */
    history: z.literal("from-baseline"),
    /** False when the export carries live view state (`layout:live`): replaying it with the cutoff reproduces knowledge, not that layout. */
    replayable: z.boolean(),
  }),
  nodes: z.array(nodeRecordSchema),
  edges: z.array(edgeRecordSchema),
  boundary: z.array(boundaryRefSchema),
  frontiers: z.array(frontierRecordSchema),
  anchors: z.array(anchorRecordSchema),
  sources: z.array(sourceRecordSchema),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export type NodeRecord = z.infer<typeof nodeRecordSchema>;
export type EdgeRecord = z.infer<typeof edgeRecordSchema>;
export type FrontierRecord = z.infer<typeof frontierRecordSchema>;
export type AnchorRecord = z.infer<typeof anchorRecordSchema>;
export type SourceRecord = z.infer<typeof sourceRecordSchema>;
export type BoundaryRef = z.infer<typeof boundaryRefSchema>;
export type Scope = z.infer<typeof scopeSchema>;

// ---------------------------------------------------------------- patch

const knowledgeSet = z.strictObject({
  type: nodeType.optional(),
  title: title.optional(),
  body: body.optional(),
  status: nodeStatus.optional(),
  stopNote: z.string().max(L.bodyChars).nullable().optional(),
  confidence: confidence.optional(),
  domain: z.string().max(L.titleChars).optional(),
  claimAttribution: claimAttributionDeclaredSchema.optional(),
  sourceRefs: z.array(idSchema).optional(),
});

const frontierKnowledge = z.strictObject({
  potential: level.nullable(),
  uncertainty: level.nullable(),
  nextAction: z.string().max(L.bodyChars).nullable(),
  blockedBy: z.string().max(L.bodyChars).nullable(),
  reopenCondition: z.string().max(L.bodyChars).nullable(),
});

/** Self-contained draft node payload of `add_node` (spec §4.2.2). */
export const draftNodeSchema = z.strictObject({
  type: nodeType,
  title,
  body: body.optional(),
  domain: z.string().max(L.titleChars).optional(),
  confidence: confidence.optional(),
  status: nodeStatus.optional(),
  stopNote: z.string().max(L.bodyChars).nullable().optional(),
  generationType: generationType.optional(),
  anchor: sourceAnchorSchema.nullable().optional(),
  claimAttribution: claimAttributionDeclaredSchema.partial().optional(),
  frontier: frontierKnowledge.partial().nullable().optional(),
  x: coordinate.optional(),
  y: coordinate.optional(),
});

const dependsOn = z.array(z.string().min(1).max(128));

/** The #6 `PatchOp` union as an interchange payload. Parity with `parsePatchOpInput` is tested. */
export const patchOpSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("add_node"),
    nodeId: tempIdSchema,
    node: draftNodeSchema,
    possibleDuplicateOf: z.strictObject({ nodeId: idSchema, reason: z.string().max(L.titleChars) }).optional(),
  }),
  z.strictObject({
    kind: z.literal("add_edge"),
    edgeId: tempIdSchema,
    sourceId: refSchema,
    targetId: refSchema,
    type: edgeType,
    generationType: generationType.optional(),
  }),
  z.strictObject({ kind: z.literal("update_node"), nodeId: refSchema, set: knowledgeSet, expect: knowledgeSet.optional() }),
  z.strictObject({ kind: z.literal("remove_node"), nodeId: idSchema, expect: knowledgeSet.optional() }),
  z.strictObject({
    kind: z.literal("update_edge"),
    edgeId: idSchema,
    set: z.strictObject({ type: edgeType }),
    expect: z.strictObject({ type: edgeType }).optional(),
  }),
  z.strictObject({ kind: z.literal("remove_edge"), edgeId: idSchema, expect: z.strictObject({ type: edgeType }).optional() }),
  z.strictObject({ kind: z.literal("merge_nodes"), fromId: refSchema, intoId: refSchema }),
  z.strictObject({
    kind: z.literal("attach_source"),
    nodeId: refSchema,
    sourceId: idSchema.optional(),
    anchor: sourceAnchorSchema.nullable().optional(),
    claimAttribution: claimAttributionDeclaredSchema.partial().optional(),
  }),
  z.strictObject({ kind: z.literal("set_frontier"), nodeId: refSchema, set: frontierKnowledge, expect: frontierKnowledge.nullable().optional() }),
  z.strictObject({ kind: z.literal("clear_frontier"), nodeId: refSchema, expect: frontierKnowledge.optional() }),
  z.strictObject({
    kind: z.literal("set_status"),
    nodeId: refSchema,
    status: nodeStatus,
    stopNote: z.string().max(L.bodyChars).nullable().optional(),
    expect: z.strictObject({ status: nodeStatus }).optional(),
  }),
]);
export type PatchOpArtifact = z.infer<typeof patchOpSchema>;

export const patchOperationSchema = z.strictObject({
  opId: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  dependsOn,
  op: patchOpSchema,
});
export type PatchOperationArtifact = z.infer<typeof patchOperationSchema>;

export const patchSchema = z.strictObject({
  ...envelopeShape,
  kind: z.literal("patch"),
  profile: z.literal("knowledge"),
  base: revisionRefSchema,
  sources: z.array(sourceRecordSchema),
  operations: z.array(patchOperationSchema),
});
export type PatchArtifact = z.infer<typeof patchSchema>;

// ---------------------------------------------------------------- legacy v1 (GraphExport)

/** Detection only needs `version: 1`; the body is read leniently and mapped, never trusted (spec §4.7). */
export const legacyV1Schema = z.looseObject({
  version: z.literal(1),
  exportedAt: z.string(),
  nodes: z.array(z.looseObject({ id: z.string() })),
  edges: z.array(z.looseObject({ id: z.string() })),
  sources: z.array(z.looseObject({ id: z.string() })),
});

export const SCHEMA_FILES = {
  envelope: z.strictObject({ ...envelopeShape, kind: z.enum(ARTIFACT_KINDS), profile: z.enum(["knowledge", "lossless"]) }),
  snapshot: snapshotSchema,
  patch: patchSchema,
  records: z.strictObject({
    node: nodeRecordSchema,
    edge: edgeRecordSchema,
    frontier: frontierRecordSchema,
    anchor: anchorRecordSchema,
    source: sourceRecordSchema,
    boundary: boundaryRefSchema,
    operation: patchOperationSchema,
  }),
} as const;
