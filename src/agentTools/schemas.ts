import { z } from "zod";
import { EDGE_TYPES, NODE_STATUSES, NODE_TYPES } from "../domain/types";
import { PERSPECTIVE_BUCKETS } from "../domain/attribution";
import type { ToolName } from "./catalog";
import { TOOL_ERROR_CODES, ToolError } from "./errors";

/**
 * Input schemas (§5.2). Every object is strict (`additionalProperties: false`): a model cannot even send a
 * `workspaceId`. Maxima equal #20's hard maxima, so JSON Schema consumers see the same numbers the service enforces.
 */
const id = z.string().min(1).max(200);
const int = (max: number, min = 0) => z.number().int().min(min).max(max);

/** The request assertion of the grant's revision (A3): the same two-key object as #1477's `RunToolBindingRevisionV1`. */
export const RevisionAssertionSchema = z.strictObject({ seq: z.number().int().min(0), revisionId: z.string().min(1).max(200) });

const FiltersSchema = z.strictObject({
  nodeTypes: z.array(z.enum(NODE_TYPES)).max(NODE_TYPES.length).optional(),
  statuses: z.array(z.enum(NODE_STATUSES)).max(NODE_STATUSES.length).optional(),
  domains: z.array(z.string().max(200)).max(50).optional(),
  perspectives: z.array(z.enum(PERSPECTIVE_BUCKETS)).max(PERSPECTIVE_BUCKETS.length).optional(),
});

const EvidenceRefSchema = z.strictObject({ nodeId: id, anchorId: id.nullable(), sourceId: id });

export const SearchInputSchema = z.strictObject({
  query: z.string().max(4_000),
  purpose: z.enum(["patch_matching", "qa", "focus"]).optional(),
  filters: FiltersSchema.optional(),
  limit: int(100).optional(),
  cursor: z.string().max(2_000).optional(),
  maxBodyChars: int(4_000).optional(),
  revision: RevisionAssertionSchema.optional(),
});

export const GetNodesInputSchema = z.strictObject({
  ids: z.array(id).max(100),
  maxBodyChars: int(4_000).optional(),
  evidencePerNode: int(10).optional(),
  revision: RevisionAssertionSchema.optional(),
});

export const NeighborhoodInputSchema = z.strictObject({
  ids: z.array(id).min(1).max(100),
  direction: z.enum(["out", "in", "both"]).optional(),
  edgeTypes: z.array(z.enum(EDGE_TYPES)).max(EDGE_TYPES.length).optional(),
  depth: int(4).optional(),
  fanout: int(64).optional(),
  maxNodes: int(200).optional(),
  filters: FiltersSchema.optional(),
  maxBodyChars: int(4_000).optional(),
  revision: RevisionAssertionSchema.optional(),
});

export const EvidenceInputSchema = z.strictObject({
  refs: z.array(EvidenceRefSchema).max(20),
  maxLines: int(80).optional(),
  maxChars: int(8_000).optional(),
  revision: RevisionAssertionSchema.optional(),
});

/** Operations use #6's typed patch input and are parsed by the very parser `POST /api/patches` uses (parity, §5.5). */
export const ValidatePatchInputSchema = z.strictObject({
  operations: z.array(z.record(z.string(), z.unknown())).max(200),
  sourceRefs: z.array(EvidenceRefSchema).max(50).optional(),
  revision: RevisionAssertionSchema.optional(),
});

export const INPUT_SCHEMAS = {
  graph_search: SearchInputSchema,
  graph_get_nodes: GetNodesInputSchema,
  graph_get_neighborhood: NeighborhoodInputSchema,
  graph_get_evidence: EvidenceInputSchema,
  graph_validate_patch: ValidatePatchInputSchema,
} satisfies Record<ToolName, z.ZodType>;

/** The envelope every read tool returns (§5.2). `revision` carries EXACTLY `seq` and `revisionId`. */
export const ToolReadResultSchema = z.strictObject({
  revision: RevisionAssertionSchema,
  retrieval: z.strictObject({ createdAt: z.string(), historyComplete: z.boolean(), resolvedFrom: z.literal("pinned") }),
  data: z.record(z.string(), z.unknown()),
  completeness: z.enum(["complete", "partial"]),
  partialReasons: z.array(z.string()),
  truncation: z.array(z.unknown()),
  missing: z.array(z.unknown()),
  coverage: z.unknown().optional(),
  page: z.unknown().optional(),
  trace: z.unknown(),
  toolCallId: z.string().nullable(),
});

export const ValidatePatchResultSchema = z.strictObject({
  status: z.enum(["valid", "invalid", "stale", "unavailable"]),
  candidateDigest: z.string(),
  baseRevision: RevisionAssertionSchema,
  head: z.strictObject({ seq: z.number().int(), drift: z.array(z.strictObject({ type: z.string(), id: z.string() })) }),
  diagnostics: z.array(z.strictObject({ code: z.string(), opId: z.string().nullable(), path: z.string().nullable(), message: z.string().max(300), repairable: z.boolean() })).max(100),
  counts: z.strictObject({ operations: z.number().int(), byKind: z.record(z.string(), z.number().int()) }),
  validator: z.strictObject({ contract: z.literal("explorer-patch/v1"), version: z.string() }),
  notice: z.string(),
});

/** Maps a zod failure to the §7.1 code: a value over its maximum is `LIMIT_EXCEEDED`, anything else `INVALID_ARGS`. */
export function toolErrorFromZod(err: z.ZodError): ToolError {
  const tooBig = err.issues.find((i) => i.code === "too_big");
  const first = err.issues[0]!;
  const path = first.path.join(".") || "(root)";
  if (tooBig && err.issues.every((i) => i.code === "too_big")) return new ToolError("LIMIT_EXCEEDED", `${tooBig.path.join(".") || "(root)"} is over its maximum`);
  const unknown = first.code === "unrecognized_keys" ? `unknown field(s) at ${path}` : `invalid value at ${path}`;
  return new ToolError("INVALID_ARGS", unknown);
}

export function parseToolInput<N extends ToolName>(name: N, args: unknown): z.infer<(typeof INPUT_SCHEMAS)[N]> {
  const res = INPUT_SCHEMAS[name].safeParse(args ?? {});
  if (!res.success) throw toolErrorFromZod(res.error);
  return res.data as z.infer<(typeof INPUT_SCHEMAS)[N]>;
}

/** The §6.2 place-3 / REST error object. Part of every tool's `outputSchema`, because MCP clients validate `structuredContent` of `isError` results too. */
export const ToolErrorResultSchema = z.strictObject({
  code: z.enum(TOOL_ERROR_CODES as [string, ...string[]]),
  error: z.string().max(300),
  retryAfterSeconds: z.number().int().min(0).optional(),
});
