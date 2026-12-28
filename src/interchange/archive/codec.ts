/**
 * The archive codec registry (spec §4.2.3, §5.4): for every persisted table that an archive carries, its file, its
 * columns (with kind, nullability and references) and its sort key. It is the single declaration that drives export,
 * record validation, reference closure and the F6 coverage test; nothing else lists columns.
 *
 * Records use camelCase field names. `workspace_id` is implicit (an archive describes one workspace and is
 * workspace-agnostic). JSON columns are carried as parsed JSON, plus `<field>Text` only when the stored text is not
 * exactly what `JSON.stringify` of the parsed value produces, so restore can write back the identical text.
 */
import { z } from "zod";
import { CLAIM_BASES, CLAIM_ORIGINS, EDGE_TYPES, GENERATION_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES, STORED_SOURCE_KINDS, SOURCE_ORIGINS } from "../../domain/types";
import { canonicalize } from "../canonical";
import { ID_PATTERN } from "../schema";

export type ColumnKind = "id" | "text" | "int" | "real" | "bool" | "json";

export interface ColumnSpec {
  column: string;
  kind: ColumnKind;
  nullable: boolean;
  enum?: readonly string[];
  /** The record type this column references (a real foreign key or a declared logical reference). */
  ref?: string;
  /** True when the reference is a logical one (no SQL foreign key). */
  logical?: boolean;
  /** The column exists only when this optional feature's migration is applied (and is declared in the manifest). */
  feature?: ArchiveFeature;
}

export type ArchiveFeature = "core" | "conversations" | "map-placements";

export interface RecordSpec {
  record: string;
  table: string;
  path: string;
  feature: ArchiveFeature;
  columns: ColumnSpec[];
  /** Sort key as record field names; strings compare by code unit, numbers numerically. */
  sort: string[];
  /** Primary-key fields (duplicate detection). */
  key: string[];
  /** WHERE clause (one `?` for the workspace) for tables that have no `workspace_id` of their own. */
  scope?: string;
}

const id = (column: string, ref?: string, nullable = false, logical = false): ColumnSpec => ({ column, kind: "id", nullable, ...(ref ? { ref, ...(logical ? { logical: true } : {}) } : {}) });
const gated = (feature: ArchiveFeature, col: ColumnSpec): ColumnSpec => ({ ...col, feature });
const text = (column: string, nullable = false, enumValues?: readonly string[]): ColumnSpec => ({ column, kind: "text", nullable, ...(enumValues ? { enum: enumValues } : {}) });
const int = (column: string, nullable = false): ColumnSpec => ({ column, kind: "int", nullable });
const real = (column: string, nullable = false): ColumnSpec => ({ column, kind: "real", nullable });
const bool = (column: string): ColumnSpec => ({ column, kind: "bool", nullable: false });
const json = (column: string, nullable = false): ColumnSpec => ({ column, kind: "json", nullable });

const AUTHORSHIP = ["human", "ai", "mixed"] as const;

export const RECORD_SPECS: RecordSpec[] = [
  {
    record: "node", table: "nodes", path: "graph/nodes.jsonl", feature: "core", sort: ["id"], key: ["id"],
    columns: [
      id("id"), id("proposal_id", "proposal", true), text("type", false, NODE_TYPES), text("title"), text("body"), text("status", false, NODE_STATUSES),
      text("stop_note", true), real("confidence", true), text("domain"), json("source_refs"), text("authorship", false, AUTHORSHIP), text("generation_type", false, GENERATION_TYPES),
      json("provenance"), bool("approved_by_human"), text("approved_at", true), text("created_at"), text("updated_at"), real("x", true), real("y", true), bool("pinned"),
      text("claim_origin", false, CLAIM_ORIGINS), text("claim_speaker", true), text("claim_evidence", true), text("claim_basis", false, CLAIM_BASES),
    ],
  },
  {
    record: "edge", table: "edges", path: "graph/edges.jsonl", feature: "core", sort: ["id"], key: ["id"],
    columns: [
      id("id"), id("proposal_id", "proposal", true), id("source_node_id", "node"), id("target_node_id", "node"), text("type", false, EDGE_TYPES), json("metadata"),
      text("authorship", false, AUTHORSHIP), text("generation_type", false, GENERATION_TYPES), json("provenance"), bool("approved_by_human"), text("approved_at", true), text("created_at"),
    ],
  },
  {
    record: "frontier", table: "frontiers", path: "graph/frontiers.jsonl", feature: "core", sort: ["nodeId"], key: ["nodeId"],
    columns: [
      id("node_id", "node"), text("potential", true, LEVELS), text("uncertainty", true, LEVELS), text("next_action", true), text("blocked_by", true), text("reopen_condition", true),
      text("authorship", false, AUTHORSHIP), text("generation_type", false, GENERATION_TYPES), bool("approved_by_human"), text("last_explored_at"), text("created_at"),
    ],
  },
  {
    record: "anchor", table: "node_source_anchors", path: "graph/anchors.jsonl", feature: "core", sort: ["id"], key: ["id"],
    columns: [
      id("id"), id("proposal_id", "proposal", true), id("node_id", "node", false, true), id("source_id", "source"), int("line_start", true), int("line_end", true), text("quote", true),
      text("claim_origin", false, CLAIM_ORIGINS), text("claim_speaker", true), text("claim_evidence", true), id("revision_id", "revision", true), text("created_at"),
    ],
  },
  {
    record: "revision", table: "graph_revisions", path: "history/revisions.jsonl", feature: "core", sort: ["seq"], key: ["id"],
    columns: [
      id("id"), int("seq"), int("parent_seq", true), int("review_base_seq", true), id("review_log_id", "review-log", true, true), text("kind"), text("actor_type"),
      id("proposal_id", "proposal", true), id("session_id", undefined, true), bool("history_complete"), json("summary"), text("created_at"),
    ],
  },
  {
    record: "revision-change", table: "graph_revision_changes", path: "history/revision-changes.jsonl", feature: "core", sort: ["seq", "ord"], key: ["id"],
    columns: [
      id("id"), id("revision_id", "revision"), int("seq"), int("ord"), id("op_id", undefined, true), text("entity_type"), id("entity_id"), text("change_kind"),
      json("cause", true), json("before", true), json("after", true),
    ],
  },
  {
    record: "proposal", table: "proposals", path: "proposals/proposals.jsonl", feature: "core", sort: ["createdAt", "id"], key: ["id"],
    columns: [
      id("id"), id("source_id", "source"), text("status"), text("domain"), text("extractor"), json("merge_candidates"), text("created_at"), text("resolved_at", true),
      int("base_revision_seq", true), int("input_base_revision_seq", true), text("input_base_kind"), int("review_base_revision_seq", true), text("input_patch_hash", true), text("input_kind"),
      gated("conversations", id("turn_id", "turn", true, true)), gated("conversations", id("supersedes_proposal_id", "proposal", true, true)),
    ],
  },
  {
    record: "operation", table: "proposal_operations", path: "proposals/operations.jsonl", feature: "core", sort: ["proposalId", "ord"], key: ["id"],
    columns: [
      id("id"), id("proposal_id", "proposal"), int("ord"), text("kind"), json("payload"), text("original_kind"), json("original_payload"), json("expect"), json("conflict", true),
      json("depends_on"), text("status"), json("decision", true), id("committed_revision_id", "revision", true), text("created_at"),
    ],
  },
  {
    record: "review-log", table: "proposal_review_log", path: "proposals/review-log.jsonl", feature: "core", sort: ["proposalId", "seq"], key: ["id"],
    columns: [
      id("id"), id("proposal_id", "proposal"), int("seq"), text("action"), text("idempotency_key", true), text("request_hash"), json("result"), id("revision_id", "revision", true), text("created_at"),
    ],
  },
  {
    record: "source", table: "sources", path: "sources/sources.jsonl", feature: "core", sort: ["id"], key: ["id"],
    // `content` is carried once per distinct text in sources/contents.jsonl and joined through `contentDigest`.
    columns: [
      id("id"), text("kind", false, STORED_SOURCE_KINDS), text("name"), text("created_at"), text("origin", false, SOURCE_ORIGINS), text("content_hash", true), text("author", true),
      text("publisher", true), text("original_url", true), text("published_at", true), int("metadata_seq"),
    ],
  },
  {
    record: "source-metadata-change", table: "source_metadata_changes", path: "sources/metadata-changes.jsonl", feature: "core", sort: ["sourceId", "seq"], key: ["sourceId", "seq"],
    columns: [
      id("source_id", "source"), int("seq"), json("before"), json("after"), text("reason", true), int("graph_revision_seq", true), int("head_at_write"), bool("head_asserted"), text("created_at"),
    ],
  },
  {
    record: "node-revision", table: "node_revisions", path: "audit/node-revisions.jsonl", feature: "core", sort: ["createdAt", "id"], key: ["id"],
    columns: [
      id("id"), id("node_id"), id("previous_revision_id", undefined, true), json("content"), text("actor_type"), text("generation_type", false, GENERATION_TYPES),
      json("provenance"), id("session_id", undefined, true), text("created_at"),
    ],
  },
  {
    record: "event", table: "session_events", path: "audit/events.jsonl", feature: "core", sort: ["timestamp", "id"], key: ["id"],
    columns: [
      id("id"), id("session_id", "session", true), text("actor_type"), text("event_type"), text("entity_type"), id("entity_id"), json("before", true), json("after", true),
      text("timestamp"), id("revision_id", "revision", true, true),
    ],
  },
  {
    record: "session", table: "exploration_sessions", path: "audit/sessions.jsonl", feature: "core", sort: ["id"], key: ["id"],
    columns: [id("id"), text("title"), text("started_at"), text("ended_at", true), text("summary", true)],
  },
  {
    record: "cursor", table: "graph_cursors", path: "state/cursors.jsonl", feature: "core", sort: ["name"], key: ["name"],
    columns: [text("name"), int("revision_seq"), text("updated_at")],
  },
  {
    record: "thread", table: "conversation_threads", path: "conversations/threads.jsonl", feature: "conversations", sort: ["id"], key: ["id"],
    columns: [id("id"), text("title"), text("created_at"), text("updated_at")],
  },
  {
    record: "turn", table: "conversation_turns", path: "conversations/turns.jsonl", feature: "conversations", sort: ["threadId", "seq"], key: ["id"],
    columns: [
      id("id"), id("thread_id", "thread"), int("seq"), text("client_turn_id"), text("request_hash"), text("intent"), text("mode"), text("status"), int("attempt"), json("focus"),
      bool("include_drafts"), id("refines_proposal_id", "proposal", true), id("copied_from_turn_id", "turn", true), json("refinement_snapshot", true), int("base_revision_seq", true),
      json("context_manifest"), json("producer"), json("error", true), text("created_at"), text("completed_at", true),
    ],
  },
  {
    record: "attempt", table: "conversation_turn_attempts", path: "conversations/attempts.jsonl", feature: "conversations", sort: ["turnId", "attempt"], key: ["turnId", "attempt"],
    scope: "turn_id IN (SELECT id FROM conversation_turns WHERE workspace_id = ?)",
    columns: [id("turn_id", "turn"), int("attempt"), text("started_at")],
  },
  {
    record: "outcome", table: "conversation_turn_outcomes", path: "conversations/outcomes.jsonl", feature: "conversations", sort: ["turnId", "attempt"], key: ["turnId", "attempt"],
    scope: "turn_id IN (SELECT id FROM conversation_turns WHERE workspace_id = ?)",
    columns: [id("turn_id", "turn"), int("attempt"), text("outcome"), text("created_at")],
  },
  {
    record: "message", table: "conversation_messages", path: "conversations/messages.jsonl", feature: "conversations", sort: ["turnId", "ord"], key: ["id"],
    columns: [
      id("id"), id("thread_id", "thread"), id("turn_id", "turn"), int("ord"), text("role"), text("kind"), id("source_id", "source", true), id("proposal_id", "proposal", true),
      id("revision_id", "revision", true), text("body"), json("payload"), text("created_at"),
    ],
  },
  {
    record: "proposal-source", table: "proposal_sources", path: "proposals/proposal-sources.jsonl", feature: "conversations", sort: ["proposalId", "ord"], key: ["proposalId", "sourceId"],
    scope: "proposal_id IN (SELECT id FROM proposals WHERE workspace_id = ?)",
    columns: [id("proposal_id", "proposal"), id("source_id", "source"), int("ord")],
  },
  {
    record: "placement", table: "map_placements", path: "view/placements.jsonl", feature: "map-placements", sort: ["viewId", "nodeId"], key: ["viewId", "nodeId"],
    columns: [text("view_id"), id("node_id"), real("x", true), real("y", true), real("width", true), real("height", true), bool("pinned"), text("updated_at")],
  },
  {
    record: "layout-version", table: "map_layout_versions", path: "view/layout-versions.jsonl", feature: "map-placements", sort: ["viewId"], key: ["viewId"],
    columns: [text("view_id"), int("version")],
  },
];

/** Tables whose rows are not archived, with the reason (spec §5.4). The coverage test fails on any table in neither list. */
export const EXCLUDED_TABLES: Record<string, string> = {
  proposal_creation_requests: "idempotency cache holding serialized responses; derived, not knowledge",
  interchange_jobs: "operational log of this database",
  interchange_publications: "operational log of this database",
  interchange_job_steps: "operational log of this database",
  map_layout_guards: "transient compare-and-set rows, empty outside a batch",
  conversation_thread_locks: "transient lock; export refuses while one exists",
  graph_search_terms: "derived lexical index (#20); rebuilt from accepted nodes by the index writer, not knowledge",
  graph_search_index_state: "derived index cursor and lease (#20); an imported workspace starts uninitialized and is rebuilt",
  graph_search_index_fence: "derived index write fence (#20); not knowledge",
  graph_source_lines: "derived line-offset index of source text (#20); rebuilt from sources.content, not knowledge",
  agent_tool_grants: "run-scoped tool grants (#21): bearer-token hashes and budgets, operational and secret-adjacent; never exported",
  agent_tool_audit: "metadata-only tool-call audit (#21): operational data, not knowledge (#21 §8)",
  captures: "agent captures (#42): the raw envelope may hold material the user never accepted; not yet archived. #42 §8.3 intends coverage (with the sensitive-data warning), which needs its own record types and a format decision, so it is a follow-up",
  capture_receipts: "agent capture receipts (#42): provenance of a capture; excluded together with captures",
  capture_device_requests: "pending device-flow approvals (#42): operational, short-lived, never exported",
  capture_oauth_codes: "authorization code hashes of persistent capture connections (#110): secret-adjacent and short-lived, never exported",
  capture_connections: "persistent capture connections (#110): operational state of this database, never exported; a restored workspace has none",
  capture_connection_tokens: "refresh token hashes of persistent capture connections (#110): secret-adjacent, never exported",
  workspaces: "workspace registry; its namespace is the manifest namespace, the rest is bookkeeping of this database",
};

/** Columns that are not record fields on purpose, per table: scope, or carried by another entry. */
export const IMPLICIT_COLUMNS: Record<string, Record<string, string>> = {
  sources: { content: "carried once per distinct text in sources/contents.jsonl (joined by contentDigest)" },
  conversation_turns: { capture_id: "links a turn to an agent capture (#42); captures are not archived yet, so a restored turn is a plain turn in its own thread" },
};
const WORKSPACE_COLUMN = "workspace_id";

export const CONTENTS_PATH = "sources/contents.jsonl";
export const MANIFEST_PATH = "manifest.json";

export const camel = (column: string): string => column.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

export function specFor(record: string): RecordSpec {
  const spec = RECORD_SPECS.find((s) => s.record === record);
  if (!spec) throw new Error(`unknown archive record type ${record}`);
  return spec;
}

/** Paths a feature set contributes (always includes the manifest for core). */
export function pathsFor(features: Iterable<ArchiveFeature>): string[] {
  const wanted = new Set<ArchiveFeature>(["core", ...features]);
  const out = [MANIFEST_PATH];
  for (const spec of RECORD_SPECS) if (wanted.has(spec.feature)) out.push(spec.path);
  if (wanted.has("core")) out.push(CONTENTS_PATH);
  return out.sort();
}

export function featureOfPath(path: string): ArchiveFeature | null {
  if (path === MANIFEST_PATH || path === CONTENTS_PATH) return "core";
  return RECORD_SPECS.find((s) => s.path === path)?.feature ?? null;
}

// ---------------------------------------------------------------- row <-> record

export type Row = Record<string, unknown>;
export type ArchiveRecord = Record<string, unknown>;

export class CodecError extends Error {}

export type ActiveFeatures = ReadonlySet<ArchiveFeature>;
const ALL_FEATURES: ActiveFeatures = new Set<ArchiveFeature>(["core", "conversations", "map-placements"]);

/** The columns of a record type that exist for the given features (gated columns drop out without their feature). */
export function activeColumns(spec: RecordSpec, features: ActiveFeatures = ALL_FEATURES): ColumnSpec[] {
  return spec.columns.filter((c) => !c.feature || features.has(c.feature));
}

/** SQL columns the export selects for one record type (everything but `workspace_id`, and `content` for sources). */
export function selectColumns(spec: RecordSpec, features: ActiveFeatures = ALL_FEATURES): string[] {
  return activeColumns(spec, features).map((c) => c.column);
}

export function rowToRecord(spec: RecordSpec, row: Row, features: ActiveFeatures = ALL_FEATURES): ArchiveRecord {
  const out: ArchiveRecord = {};
  for (const col of activeColumns(spec, features)) {
    const field = camel(col.column);
    const raw = row[col.column];
    if (raw === null || raw === undefined) {
      if (!col.nullable) throw new CodecError(`${spec.table}.${col.column} is NULL but not nullable`);
      out[field] = null;
      continue;
    }
    switch (col.kind) {
      case "id":
      case "text":
        if (typeof raw !== "string") throw new CodecError(`${spec.table}.${col.column} is not text`);
        out[field] = raw;
        break;
      case "int":
        if (typeof raw !== "number" || !Number.isSafeInteger(raw)) throw new CodecError(`${spec.table}.${col.column} is not a safe integer`);
        out[field] = raw;
        break;
      case "real":
        if (typeof raw !== "number" || !Number.isFinite(raw)) throw new CodecError(`${spec.table}.${col.column} is not a finite number`);
        out[field] = raw;
        break;
      case "bool":
        if (raw !== 0 && raw !== 1) throw new CodecError(`${spec.table}.${col.column} is not 0 or 1`);
        out[field] = raw === 1;
        break;
      case "json": {
        if (typeof raw !== "string") throw new CodecError(`${spec.table}.${col.column} is not text`);
        let parsed: unknown;
        let ok = true;
        try {
          parsed = JSON.parse(raw);
        } catch {
          ok = false;
        }
        // The wire form is canonical JSON (keys sorted), so "same text" means the canonical text of the parsed value.
        // A JSON `null` text keeps a sidecar: on the wire a bare null means SQL NULL, so the two must stay distinguishable.
        if (ok && parsed !== null && canonicalize(parsed) === raw) {
          out[field] = parsed;
        } else {
          // Not the text the application writes: keep it exactly, and the parsed value only when there is one.
          out[field] = ok ? parsed : null;
          out[`${field}Text`] = raw;
        }
        break;
      }
    }
  }
  return out;
}

/** The inverse of `rowToRecord`: the column values to write back (restore, round-trip tests). */
export function recordToRow(spec: RecordSpec, record: ArchiveRecord, features: ActiveFeatures = ALL_FEATURES): Row {
  const out: Row = {};
  for (const col of activeColumns(spec, features)) {
    const field = camel(col.column);
    const value = record[field];
    if (value === null || value === undefined) {
      const rawText = col.kind === "json" ? record[`${field}Text`] : undefined;
      out[col.column] = typeof rawText === "string" ? rawText : null;
      continue;
    }
    if (col.kind === "bool") out[col.column] = value === true ? 1 : 0;
    else if (col.kind === "json") out[col.column] = typeof record[`${field}Text`] === "string" ? record[`${field}Text`] : canonicalize(value);
    else out[col.column] = value;
  }
  return out;
}

export function compareRecords(spec: RecordSpec, a: ArchiveRecord, b: ArchiveRecord): number {
  for (const field of spec.sort) {
    const x = a[field] as string | number;
    const y = b[field] as string | number;
    if (x === y) continue;
    return x < y ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------- record schemas (generated from the registry)

const idField = z.string().regex(ID_PATTERN, "IDs are 1-128 characters of [A-Za-z0-9._:-]");

function columnSchema(col: ColumnSpec): z.ZodType {
  let base: z.ZodType;
  switch (col.kind) {
    case "id":
      base = idField;
      break;
    case "text":
      base = col.enum ? z.enum(col.enum as [string, ...string[]]) : z.string();
      break;
    case "int":
      base = z.number().int();
      break;
    case "real":
      base = z.number().finite();
      break;
    case "bool":
      base = z.boolean();
      break;
    case "json":
      base = z.unknown();
      break;
  }
  return col.nullable ? base.nullable() : base;
}

/**
 * The strict schema of one record type. At runtime it is built for the manifest's feature set (a gated field is
 * required with its feature and unknown without it). The published JSON Schema accepts both complete shapes instead
 * (`published: true`: gated fields optional), because a JSON Schema has no manifest to read; the runtime gate stays strict.
 */
export function recordSchemaFor(spec: RecordSpec, features: ActiveFeatures = ALL_FEATURES, published = false): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const col of activeColumns(spec, features)) {
    const field = camel(col.column);
    if (col.kind === "json") {
      // Required, but may be null for a nullable column or for text that is not JSON (then `<field>Text` is present).
      shape[field] = z.unknown().refine((v) => v !== undefined, "required");
      shape[`${field}Text`] = z.string().optional();
    } else {
      shape[field] = published && col.feature ? columnSchema(col).optional() : columnSchema(col);
    }
  }
  if (spec.record === "source") {
    shape.contentDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/, "sha256:<64 hex>");
  }
  return z.strictObject(shape);
}

export const contentRecordSchema = z.strictObject({
  contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/, "sha256:<64 hex>"),
  content: z.string(),
});

/**
 * The text a JSON column will hold after restore, or `null` when the record is inconsistent: the parsed value and the
 * `<field>Text` sidecar must describe the same JSON (or the text must be non-JSON with a null parsed value).
 */
export function effectiveJson(record: ArchiveRecord, field: string): { ok: true; value: unknown } | { ok: false } {
  const raw = record[`${field}Text`];
  const parsed = record[field];
  if (typeof raw !== "string") return { ok: true, value: parsed };
  try {
    const fromText = JSON.parse(raw);
    return canonicalize(fromText) === canonicalize(parsed) ? { ok: true, value: parsed } : { ok: false };
  } catch {
    return parsed === null ? { ok: true, value: null } : { ok: false };
  }
}

/** Every table column that is neither mapped, implicit, nor excluded; used by the coverage test. */
export function unmappedColumns(table: string, columns: string[]): string[] {
  const spec = RECORD_SPECS.find((s) => s.table === table);
  if (!spec) return EXCLUDED_TABLES[table] ? [] : columns;
  const mapped = new Set([WORKSPACE_COLUMN, ...spec.columns.map((c) => c.column), ...Object.keys(IMPLICIT_COLUMNS[table] ?? {})]);
  return columns.filter((c) => !mapped.has(c));
}
