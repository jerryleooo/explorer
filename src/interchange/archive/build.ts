/**
 * Archive export (spec §5.2): every table of §5.4 is read in ONE read transaction (`SqlDatabase.readSnapshot`), mapped
 * through the codec registry, serialized as canonical JSONL, hashed, and sealed by a manifest. Nothing here reads the
 * database twice: a second read could pair rows of two different states.
 */
import { ConflictError, UnprocessableError, ValidationError, type GraphRepository } from "../../domain/repository";
import type { SqlDatabase, SqlStatement } from "../../storage/sql";
import { canonicalize, contentHashOf } from "../canonical";
import { boundDiagnostics, pureLimitFailure, type Diagnostic } from "../diagnostics";
import { LimitExceededError } from "../errors";
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { EGF_VERSION, type SUPPORTED_FEATURES } from "../schema";
import type { NamespaceStore } from "../export";
import { GENERATOR } from "../snapshot";
import {
  CONTENTS_PATH,
  EXCLUDED_TABLES,
  MANIFEST_PATH,
  RECORD_SPECS,
  compareRecords,
  rowToRecord,
  selectColumns,
  type ArchiveFeature,
  type ArchiveRecord,
  type RecordSpec,
} from "./codec";
import { ARCHIVE_FEATURES, entryDigest, manifestDigestOf, recordContentDigest, type ArchiveEntry, type ArchiveManifest } from "./manifest";
import { validateArchiveFiles } from "./validate";
import type { ArchiveFiles } from "./zip";


export interface ArchiveExportDeps {
  db: SqlDatabase;
  workspaceId: string;
  repo: GraphRepository;
  namespaces: NamespaceStore;
  now?: () => Date;
  limits?: InterchangeLimits;
}

export interface ArchiveExportParams {
  deterministic?: boolean;
  /**
   * Only these optional features (default: every one this database has tables for). An archive restored from an older
   * schema re-exports to its own digest with the feature set recorded in `restored_from.features`; the default export of
   * a newer schema also carries the (empty) sets its tables allow, which is a different archive of the same data.
   */
  features?: readonly string[];
  /**
   * Read-only re-export of a restore's staged copy (spec §6.5): writes nothing (no baseline, no namespace), carries only
   * the given features, and skips the self-validation (the archive being restored was validated; the digest comparison is
   * the check on the copy).
   */
  staged?: { namespace: string; features: readonly string[] };
}

const encoder = new TextEncoder();

/** The optional archive features whose owning tables exist in this database, and the ones that do not. */
function detectFeatures(tables: Set<string>): { features: Array<(typeof ARCHIVE_FEATURES)[number]>; unavailable: Array<{ feature: string; reason: string }> } {
  const features: Array<(typeof ARCHIVE_FEATURES)[number]> = [];
  const unavailable: Array<{ feature: string; reason: string }> = [{ feature: "binary-attachments", reason: "not implemented" }];
  // Alphabetical, so the manifest does not depend on detection order.
  if (tables.has("conversation_threads")) features.push("conversations");
  else unavailable.push({ feature: "conversations", reason: "the conversation migration is not applied to this database" });
  if (tables.has("map_placements") && tables.has("map_layout_versions")) features.push("map-placements");
  else unavailable.push({ feature: "map-placements", reason: "the map presentation migration is not applied to this database" });
  return { features, unavailable };
}

const TOO_LARGE = /too (large|big)|exceed|timed? ?out|result.*size|limit/i;

/** Exports the workspace as an in-memory file set (the ZIP and directory encodings are written from it). */
export async function exportArchiveFiles(deps: ArchiveExportDeps, params: ArchiveExportParams = {}): Promise<{ files: ArchiveFiles; manifest: ArchiveManifest }> {
  const limits = deps.limits ?? API_LIMITS;
  // The first export of a workspace writes what a read cannot find: the #6 baseline revision and the lineage namespace.
  if (!params.staged) {
    await deps.repo.getHead();
    await deps.namespaces.getOrCreateNamespace();
  }

  const tableRows = await deps.db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`);
  const tables = new Set(tableRows.map((r) => r.name));
  const detected = detectFeatures(tables);
  const wanted = params.features ?? params.staged?.features;
  if (params.features) {
    const missing = params.features.filter((f) => !(detected.features as readonly string[]).includes(f));
    if (missing.length > 0) throw new ValidationError(`feature ${missing.join(", ")} is not available in this database`);
  }
  const features = wanted ? detected.features.filter((f) => wanted.includes(f)) : detected.features;
  const unavailable = detected.unavailable;
  const active = RECORD_SPECS.filter((s) => s.feature === "core" || features.includes(s.feature as (typeof ARCHIVE_FEATURES)[number]));
  const featureSet = new Set<ArchiveFeature>(["core", ...features]);

  const statements: SqlStatement[] = [];
  const mark = { namespace: 0, locks: -1, first: 0 };
  statements.push({ sql: `SELECT namespace FROM workspaces WHERE workspace_id = ?`, params: [deps.workspaceId] });
  if (tables.has("conversation_thread_locks")) {
    mark.locks = statements.length;
    statements.push({ sql: `SELECT 1 AS locked FROM conversation_thread_locks WHERE thread_id IN (SELECT id FROM conversation_threads WHERE workspace_id = ?) LIMIT 1`, params: [deps.workspaceId] });
  }
  mark.first = statements.length;
  for (const spec of active) {
    const columns = [...selectColumns(spec, featureSet), ...(spec.record === "source" ? ["content"] : [])];
    statements.push({ sql: `SELECT ${columns.join(", ")} FROM ${spec.table} WHERE ${spec.scope ?? "workspace_id = ?"}`, params: [deps.workspaceId] });
  }

  // A feature left out of the archive must be empty in this very snapshot, including the feature-gated columns of core
  // tables: an archive that leaves data out must never be sealed as lossless.
  const omittedChecks: Array<{ what: string; index: number }> = [];
  const omitted = detected.features.filter((f) => !features.includes(f));
  for (const spec of RECORD_SPECS) {
    if (spec.feature !== "core" && omitted.includes(spec.feature as (typeof ARCHIVE_FEATURES)[number])) {
      omittedChecks.push({ what: `${spec.feature} (${spec.table})`, index: statements.length });
      statements.push({ sql: `SELECT 1 AS present FROM ${spec.table} WHERE ${spec.scope ?? "workspace_id = ?"} LIMIT 1`, params: [deps.workspaceId] });
    } else if (spec.feature === "core") {
      for (const col of spec.columns) {
        if (!col.feature || !omitted.includes(col.feature as (typeof ARCHIVE_FEATURES)[number])) continue;
        omittedChecks.push({ what: `${col.feature} (${spec.table}.${col.column})`, index: statements.length });
        statements.push({ sql: `SELECT 1 AS present FROM ${spec.table} WHERE workspace_id = ? AND ${col.column} IS NOT NULL LIMIT 1`, params: [deps.workspaceId] });
      }
    }
  }

  let results: Array<Array<Record<string, unknown>>>;
  try {
    results = await deps.db.readSnapshot(statements);
  } catch (error) {
    if (error instanceof Error && TOO_LARGE.test(error.message)) {
      throw new LimitExceededError("archive", limits.archiveUncompressedBytes, "the workspace is too large to export in one read; use the CLI against a local database", "ARCHIVE_TOO_LARGE_FOR_API");
    }
    throw error;
  }
  if (mark.locks >= 0 && results[mark.locks]!.length > 0) {
    throw new ConflictError("a conversation turn is still processing; an export now could not be restored. Retry when it has finished.", "TURN_IN_PROGRESS");
  }
  const lost = omittedChecks.filter((c) => results[c.index]!.length > 0).map((c) => c.what);
  if (lost.length > 0) {
    throw new UnprocessableError(`the requested feature selection would leave data out of the archive (${lost.join(", ")}); nothing was exported`, "FEATURE_NOT_EMPTY", { omitted: lost });
  }
  const namespace = params.staged ? params.staged.namespace : results[mark.namespace]![0]?.namespace;
  if (typeof namespace !== "string") throw new Error("workspace namespace is missing");

  const records = new Map<string, ArchiveRecord[]>();
  const sourceTexts = new Map<string, string>();
  active.forEach((spec, index) => {
    const rows = results[mark.first + index]!;
    const list: ArchiveRecord[] = [];
    for (const row of rows) {
      try {
        const record = rowToRecord(spec, row, featureSet);
        if (spec.record === "source") {
          const content = row.content;
          if (typeof content !== "string") throw new Error("sources.content is not text");
          record.contentDigest = ""; // set below (async hash)
          sourceTexts.set(String(record.id), content);
        }
        list.push(record);
      } catch (error) {
        throw new UnprocessableError(`the stored data cannot be archived: ${error instanceof Error ? error.message : "invalid row"}`, "ARCHIVE_NOT_REPRESENTABLE");
      }
    }
    records.set(spec.record, list);
  });
  checkCounts(records, limits);

  // Sources: one content record per distinct exact text; identity stays per source row (spec §4.2.3).
  const contents = new Map<string, string>();
  for (const record of records.get("source") ?? []) {
    const text = sourceTexts.get(String(record.id))!;
    const digest = await contentHashOf(text);
    record.contentDigest = digest;
    contents.set(digest, text);
  }

  const files: ArchiveFiles = new Map();
  const entries: ArchiveEntry[] = [];
  const addEntry = async (path: string, record: string, lines: string[]) => {
    const bytes = encoder.encode(lines.map((line) => `${line}\n`).join(""));
    files.set(path, bytes);
    entries.push({ path, record, count: lines.length, bytes: bytes.byteLength, sha256: await entryDigest(bytes) });
  };
  for (const spec of active) {
    const list = records.get(spec.record)!;
    list.sort((a, b) => compareRecords(spec, a, b));
    await addEntry(spec.path, spec.record, list.map((r) => canonicalize(r)));
  }
  const contentLines = [...contents.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([contentDigest, content]) => canonicalize({ contentDigest, content }));
  await addEntry(CONTENTS_PATH, "content", contentLines);
  entries.sort((a, b) => (a.path < b.path ? -1 : 1));

  const revisions = [...(records.get("revision") ?? [])];
  const headRevision = revisions[revisions.length - 1];
  const baselineRevision = revisions[0];
  if (!headRevision || !baselineRevision || baselineRevision.seq !== 0) {
    throw new UnprocessableError("the workspace has no baseline revision; nothing was exported", "ARCHIVE_NOT_REPRESENTABLE");
  }
  const nodes = records.get("node") ?? [];
  const edges = records.get("edge") ?? [];
  const body = {
    format: "explorer-graph" as const,
    formatVersion: EGF_VERSION,
    kind: "archive-manifest" as const,
    profile: "lossless" as const,
    namespace,
    features: [...features] as string[],
    requires: [...features] as string[],
    generator: GENERATOR,
    ...(params.deterministic ? {} : { generatedAt: (deps.now?.() ?? new Date()).toISOString() }),
    head: { namespace, seq: headRevision.seq as number, revisionId: headRevision.id as string },
    baseline: { seq: 0, historyComplete: baselineRevision.historyComplete as boolean, createdAt: baselineRevision.createdAt as string },
    entries,
    counts: {
      nodes: nodes.filter((n) => n.proposalId === null).length,
      draftNodes: nodes.filter((n) => n.proposalId !== null).length,
      edges: edges.filter((e) => e.proposalId === null).length,
      draftEdges: edges.filter((e) => e.proposalId !== null).length,
      revisions: revisions.length,
      proposals: records.get("proposal")?.length ?? 0,
      sources: records.get("source")?.length ?? 0,
    },
    exclusions: Object.entries(EXCLUDED_TABLES)
      .filter(([table]) => table !== "workspaces")
      .map(([data, reason]) => ({ data, reason }))
      .sort((a, b) => (a.data < b.data ? -1 : 1)),
    unavailable,
    contentDigest: await recordContentDigest(entries),
  };
  const manifest = { ...body, manifestDigest: await manifestDigestOf(body) } as ArchiveManifest;
  const manifestBytes = encoder.encode(`${JSON.stringify(sortedManifest(manifest), null, 2)}\n`);
  files.set(MANIFEST_PATH, manifestBytes);

  // Held to the same validation a reader applies: an archive that Explorer itself would reject is never produced.
  const check = params.staged ? { valid: true, diagnostics: [] as Diagnostic[] } : await validateArchiveFiles(files, { limits });
  if (!check.valid) {
    const limit = pureLimitFailure(check.diagnostics);
    if (limit) throw new LimitExceededError(limit.limit?.name ?? "archive", limit.limit?.max ?? limits.archiveUncompressedBytes, `${limit.message}; use the CLI for larger exports`);
    const bounded = boundDiagnostics(check.diagnostics.filter((d: Diagnostic) => d.severity === "error"), limits.diagnostics);
    throw new UnprocessableError("the stored data cannot be expressed in this archive format version; nothing was exported", "ARCHIVE_NOT_REPRESENTABLE", {
      diagnostics: bounded.diagnostics,
      ...(bounded.truncated ? { truncated: true, total: bounded.total } : {}),
    });
  }
  return { files, manifest };
}

/** Manifest key order for human readers; the bytes are never digested (the manifest digest covers values). */
function sortedManifest(manifest: ArchiveManifest): Record<string, unknown> {
  const order = ["format", "formatVersion", "kind", "profile", "namespace", "features", "requires", "generator", "generatedAt", "head", "baseline", "entries", "counts", "exclusions", "unavailable", "contentDigest", "manifestDigest", "extensions"];
  const out: Record<string, unknown> = {};
  for (const key of order) if ((manifest as Record<string, unknown>)[key] !== undefined) out[key] = (manifest as Record<string, unknown>)[key];
  return out;
}

function checkCounts(records: Map<string, ArchiveRecord[]>, limits: InterchangeLimits): void {
  const caps: Array<[string, keyof InterchangeLimits]> = [
    ["node", "nodes"],
    ["edge", "edges"],
    ["anchor", "anchors"],
    ["revision", "revisions"],
    ["revision-change", "revisionChanges"],
    ["source", "sources"],
  ];
  for (const [record, limit] of caps) {
    const count = records.get(record)?.length ?? 0;
    if (count > (limits[limit] as number)) throw new LimitExceededError(limit, limits[limit] as number, `${count} ${record} records; the limit is ${limits[limit]}. Use the CLI for larger workspaces.`);
  }
}

export type { RecordSpec, ArchiveFeature };
export type { SUPPORTED_FEATURES };
