/**
 * Structural validation of a Workspace Archive (spec §6.2 steps 1–2, the declared-reference part of 3, and the head and
 * revision-chain part of 4). It never reads a database. The deeper semantic checks of §6.2 (history replay, proposal
 * and summary consistency, historical references) belong to restore and are reported under `deferred`; a result here is
 * `level: "structural"`, never a claim that the archive is restorable.
 */
import { z } from "zod";
import { diag, excerpt, limitDiag, type Diagnostic } from "../diagnostics";
import { canonicalize, contentHashOf, digestOf, isWellFormedString } from "../canonical";
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { EGF_FORMAT, EGF_MAJOR, EGF_MINOR, SUPPORTED_FEATURES } from "../schema";
import {
  CONTENTS_PATH,
  MANIFEST_PATH,
  RECORD_SPECS,
  activeColumns,
  camel,
  compareRecords,
  contentRecordSchema,
  effectiveJson,
  featureOfPath,
  pathsFor,
  recordSchemaFor,
  type ArchiveFeature,
  type ArchiveRecord,
  type RecordSpec,
} from "./codec";
import { ARCHIVE_FEATURES, archiveManifestSchema, entryDigest, manifestDigestOf, recordContentDigest, type ArchiveManifest } from "./manifest";
import { deepValidate } from "./deep";
import type { ArchiveFiles } from "./zip";

export interface ArchiveValidationResult {
  valid: boolean;
  /** `full` once the deep checks of §6.2 ran (history replay, proposals, summaries, historical references). */
  level: "structural" | "full";
  /** Checks §6.2 requires before a restore that were not made (empty at level `full`). */
  deferred: string[];
  manifest?: ArchiveManifest;
  counts: Record<string, number>;
  diagnostics: Diagnostic[];
  truncated?: boolean;
  total?: number;
  /** The parsed records and source texts, only when `keepRecords` was asked for and the structure was sound (restore). */
  parsed?: { records: Map<string, ArchiveRecord[]>; contents: Map<string, string> };
}

export const DEEP_CHECKS = ["history-replay", "proposal-consistency", "summaries", "historical-references"] as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_DIAGNOSTICS = 1000;

class Collector {
  readonly list: Diagnostic[] = [];
  add(d: Diagnostic): void {
    if (this.list.length < MAX_DIAGNOSTICS) this.list.push(d);
  }
  get errors(): number {
    return this.list.filter((d) => d.severity === "error").length;
  }
}

function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export async function validateArchiveFiles(files: ArchiveFiles, options: { limits?: InterchangeLimits; keepRecords?: boolean } = {}): Promise<ArchiveValidationResult> {
  const limits = options.limits ?? API_LIMITS;
  const out = new Collector();
  let deep = false;
  let unrun: string[] = [];
  let kept: ArchiveValidationResult["parsed"];
  const finish = (manifest?: ArchiveManifest, counts: Record<string, number> = {}): ArchiveValidationResult => {
    const valid = out.errors === 0;
    const bounded = out.list.slice(0, limits.diagnostics);
    return {
      valid,
      level: deep && unrun.length === 0 ? "full" : "structural",
      deferred: deep ? unrun : [...DEEP_CHECKS],
      ...(manifest ? { manifest } : {}),
      ...(valid && kept ? { parsed: kept } : {}),
      counts,
      diagnostics: bounded,
      ...(out.list.length > bounded.length ? { truncated: true, total: out.list.length } : {}),
    };
  };

  // ---- 1. manifest
  const manifestBytes = files.get(MANIFEST_PATH);
  if (!manifestBytes) {
    out.add(diag("SCHEMA_INVALID", MANIFEST_PATH, "the archive has no manifest.json"));
    return finish();
  }
  const manifestText = decode(manifestBytes);
  if (manifestText === null) {
    out.add(diag("INVALID_UTF8", MANIFEST_PATH, "manifest.json is not valid UTF-8"));
    return finish();
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestText);
  } catch {
    out.add(diag("INVALID_JSON", MANIFEST_PATH, "manifest.json is not valid JSON"));
    return finish();
  }
  if (typeof rawManifest !== "object" || rawManifest === null || Array.isArray(rawManifest)) {
    out.add(diag("SCHEMA_INVALID", MANIFEST_PATH, "manifest.json must be a JSON object"));
    return finish();
  }
  const rawDoc = rawManifest as Record<string, unknown>;
  const negotiation = negotiate(rawDoc);
  if (negotiation) {
    negotiation.forEach((d) => out.add(d));
    return finish();
  }
  const parsed = archiveManifestSchema.safeParse(rawDoc);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 50)) out.add(issueToDiagnostic(MANIFEST_PATH, issue));
    return finish();
  }
  const manifest = parsed.data;
  const declared = new Set(manifest.features);
  const active = [...ARCHIVE_FEATURES].filter((f) => declared.has(f)) as ArchiveFeature[];
  const featureSet = new Set<ArchiveFeature>(["core", ...active]);

  // ---- 2. entries: the exact allowed set
  const allowed = new Set(pathsFor(active));
  for (const path of files.keys()) {
    if (path === MANIFEST_PATH) continue;
    if (!allowed.has(path)) {
      const feature = featureOfPath(path);
      out.add(
        diag(
          "UNEXPECTED_ENTRY",
          path,
          feature && feature !== "core" ? `entry belongs to the ${feature} feature, which the manifest does not declare` : "entry is not part of the archive layout",
        ),
      );
    }
  }
  for (const path of allowed) if (!files.has(path)) out.add(diag("SCHEMA_INVALID", path, "a required entry of the declared feature set is missing"));
  if (out.errors > 0) return finish(manifest);

  // ---- 3. per-entry digests and the two manifest digests
  const listed = new Map(manifest.entries.map((e) => [e.path, e]));
  if (listed.size !== manifest.entries.length) out.add(diag("DUPLICATE_ID", "/entries", "the manifest lists a path twice"));
  for (const path of allowed) {
    if (path === MANIFEST_PATH) continue;
    const entry = listed.get(path);
    if (!entry) {
      out.add(diag("UNEXPECTED_ENTRY", path, "entry is present but not listed in the manifest"));
      continue;
    }
    const bytes = files.get(path)!;
    if (bytes.byteLength > limits.archiveEntryBytes) out.add(limitDiag(path, `entry is ${bytes.byteLength} bytes; the limit is ${limits.archiveEntryBytes}`, "archiveEntryBytes", limits.archiveEntryBytes));
    if (entry.bytes !== bytes.byteLength) out.add(diag("DIGEST_MISMATCH", path, `manifest says ${entry.bytes} bytes, the entry has ${bytes.byteLength}`));
    if ((await entryDigest(bytes)) !== entry.sha256) out.add(diag("DIGEST_MISMATCH", path, "sha256 of the entry does not match the manifest"));
  }
  for (const path of listed.keys()) if (!allowed.has(path) || path === MANIFEST_PATH) out.add(diag("UNEXPECTED_ENTRY", "/entries", `the manifest lists ${excerpt(path)}, which is not part of this archive`));
  if (out.errors > 0) return finish(manifest);
  if ((await recordContentDigest(manifest.entries)) !== manifest.contentDigest) out.add(diag("DIGEST_MISMATCH", "/contentDigest", "contentDigest does not match the record files"));
  if ((await manifestDigestOf(rawDoc)) !== manifest.manifestDigest) out.add(diag("DIGEST_MISMATCH", "/manifestDigest", "manifestDigest does not match the manifest"));
  if (manifest.head.namespace !== manifest.namespace) out.add(diag("SCHEMA_INVALID", "/head/namespace", "head.namespace must equal the manifest namespace"));
  const declaredRequires = new Set<string>(manifest.requires);
  for (const feature of declaredRequires) if (!(SUPPORTED_FEATURES as readonly string[]).includes(feature)) out.add(diag("UNSUPPORTED_REQUIRED_FEATURE", "/requires", `required feature ${excerpt(feature)} is not implemented by this reader`));
  if (out.errors > 0) return finish(manifest);

  // ---- 4. records: parse, schema, order, duplicates
  const parsedRecords = new Map<string, ArchiveRecord[]>();
  const keysByRecord = new Map<string, Set<string>>();
  for (const spec of RECORD_SPECS) {
    if (!allowed.has(spec.path)) continue;
    const lines = readLines(files.get(spec.path)!, spec.path, limits, out);
    if (!lines) continue; // a limit failure ends the reading of this entry; it is reported once
    const schema = recordSchemaFor(spec, featureSet);
    const list: ArchiveRecord[] = [];
    const keys = new Set<string>();
    let previous: ArchiveRecord | null = null;
    for (const [index, line] of lines.entries()) {
      const record = parseLine(line, spec.path, index + 1, out);
      if (!record) continue;
      const result = schema.safeParse(record);
      if (!result.success) {
        for (const issue of result.error.issues.slice(0, 5)) out.add(issueToDiagnostic(`${spec.path}#${index + 1}`, issue));
        continue;
      }
      let consistent = true;
      for (const col of activeColumns(spec, featureSet)) {
        if (col.kind !== "json") continue;
        const field = camel(col.column);
        if (!col.nullable && record[field] === null && typeof record[`${field}Text`] !== "string") {
          consistent = false;
          out.add({ ...diag("SCHEMA_INVALID", `${spec.path}#${index + 1}/${field}`, `${field} is required and cannot be null`), ...(entityOf(spec, record) ? { entity: entityOf(spec, record) } : {}) });
          continue;
        }
        if (!effectiveJson(record, field).ok) {
          consistent = false;
          out.add({ ...diag("SCHEMA_INVALID", `${spec.path}#${index + 1}/${field}`, `${field} and ${field}Text describe different values`), ...(entityOf(spec, record) ? { entity: entityOf(spec, record) } : {}) });
        }
      }
      if (!consistent) continue;
      if (canonicalize(record) !== line) out.add(diag("SCHEMA_INVALID", `${spec.path}#${index + 1}`, "record is not in canonical JSON form"));
      const key = JSON.stringify(spec.key.map((field) => record[field]));
      if (keys.has(key)) out.add({ ...diag("DUPLICATE_ID", `${spec.path}#${index + 1}`, `duplicate ${spec.record} ${excerpt(key)}`), entity: entityOf(spec, record) });
      keys.add(key);
      if (previous && compareRecords(spec, previous, record) > 0) out.add(diag("SCHEMA_INVALID", `${spec.path}#${index + 1}`, "records are not in the canonical sort order"));
      previous = record;
      list.push(record);
    }
    const entry = listed.get(spec.path)!;
    if (entry.count !== lines.length) out.add(diag("DIGEST_MISMATCH", spec.path, `manifest says ${entry.count} records, the entry has ${lines.length}`));
    if (entry.record !== spec.record) out.add(diag("SCHEMA_INVALID", spec.path, `manifest names the record type ${excerpt(entry.record)}; expected ${spec.record}`));
    parsedRecords.set(spec.record, list);
    keysByRecord.set(spec.record, keys);
  }

  // contents.jsonl
  const contentLines = readLines(files.get(CONTENTS_PATH)!, CONTENTS_PATH, limits, out) ?? [];
  const contents = new Map<string, string>();
  let previousDigest: string | null = null;
  for (const [index, line] of contentLines.entries()) {
    const record = parseLine(line, CONTENTS_PATH, index + 1, out);
    if (!record) continue;
    const result = contentRecordSchema.safeParse(record);
    if (!result.success) {
      for (const issue of result.error.issues.slice(0, 5)) out.add(issueToDiagnostic(`${CONTENTS_PATH}#${index + 1}`, issue));
      continue;
    }
    const { contentDigest, content } = result.data;
    if (canonicalize(record) !== line) out.add(diag("SCHEMA_INVALID", `${CONTENTS_PATH}#${index + 1}`, "record is not in canonical JSON form"));
    if (contents.has(contentDigest)) out.add(diag("DUPLICATE_ID", `${CONTENTS_PATH}#${index + 1}`, "duplicate content record"));
    if (previousDigest !== null && previousDigest > contentDigest) out.add(diag("SCHEMA_INVALID", `${CONTENTS_PATH}#${index + 1}`, "content records are not sorted by digest"));
    previousDigest = contentDigest;
    if ((await contentHashOf(content)) !== contentDigest) out.add(diag("HASH_MISMATCH", `${CONTENTS_PATH}#${index + 1}`, "the text does not hash to its contentDigest"));
    contents.set(contentDigest, content);
  }
  if (out.errors > 0) return finish(manifest, countsOf(manifest, parsedRecords));

  // ---- 5. closure: every declared reference resolves inside the archive
  checkClosure(parsedRecords, keysByRecord, contents, out);

  // ---- 6. head and revision chain
  checkHeadAndChain(manifest, parsedRecords.get("revision") ?? [], out);

  // ---- 7. counts in the manifest are recomputed, never trusted
  const counts = countsOf(manifest, parsedRecords);
  const expected = derivedCounts(parsedRecords);
  for (const [name, value] of Object.entries(expected)) {
    if (manifest.counts[name] !== value) out.add(diag("DIGEST_MISMATCH", `/counts/${name}`, `manifest says ${manifest.counts[name] ?? "nothing"}, the records have ${value}`));
  }

  // ---- 8. deep checks (spec §6.2): only on an archive whose structure is sound, so they never chase a broken reference
  if (out.errors === 0) {
    const result = await deepValidate(parsedRecords, (d) => out.add(d), limits);
    deep = true;
    unrun = result.unrun;
    if (options.keepRecords) kept = { records: parsedRecords, contents };
  }
  return finish(manifest, counts);
}

// ---------------------------------------------------------------- helpers

function negotiate(doc: Record<string, unknown>): Diagnostic[] | null {
  if (doc.format !== EGF_FORMAT) return [diag("UNSUPPORTED_FORMAT", `${MANIFEST_PATH}#/format`, `format must be "${EGF_FORMAT}"`)];
  const version = typeof doc.formatVersion === "string" ? /^(\d+)\.(\d+)$/.exec(doc.formatVersion) : null;
  if (!version) return [diag("SCHEMA_INVALID", `${MANIFEST_PATH}#/formatVersion`, "formatVersion must be MAJOR.MINOR")];
  if (Number(version[1]) !== EGF_MAJOR) return [diag("UNSUPPORTED_VERSION", `${MANIFEST_PATH}#/formatVersion`, `format version ${doc.formatVersion} is not supported (this reader supports ${EGF_MAJOR}.x)`)];
  if (Number(version[2]) > EGF_MINOR) return [diag("UNSUPPORTED_VERSION", `${MANIFEST_PATH}#/formatVersion`, `format version ${doc.formatVersion} is newer than this reader's ${EGF_MAJOR}.${EGF_MINOR}; an archive cannot be partially read`)];
  const requires = Array.isArray(doc.requires) ? doc.requires : [];
  const missing = requires.filter((f) => typeof f !== "string" || !(SUPPORTED_FEATURES as readonly string[]).includes(f));
  if (missing.length > 0) return missing.map((f) => diag("UNSUPPORTED_REQUIRED_FEATURE", `${MANIFEST_PATH}#/requires`, `required feature ${excerpt(f)} is not implemented by this reader`));
  if (doc.kind !== "archive-manifest") return [diag("SCHEMA_INVALID", `${MANIFEST_PATH}#/kind`, 'kind must be "archive-manifest"')];
  return null;
}

function issueToDiagnostic(location: string, issue: z.core.$ZodIssue): Diagnostic {
  const pointer = issue.path.map((p) => `/${String(p).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
  const path = location === MANIFEST_PATH ? `${location}#${pointer || "/"}` : `${location}${pointer ? `#${pointer}` : ""}`.replace(/(#\d+)#/, "$1");
  if (issue.code === "unrecognized_keys") return diag("UNKNOWN_FIELD", path, `unknown field ${excerpt(issue.keys.join(", "))}`);
  if (issue.code === "invalid_value") return diag("INVALID_ENUM", path, `value is not one of the allowed values`);
  return diag("SCHEMA_INVALID", path, excerpt(issue.message));
}

function readLines(bytes: Uint8Array, path: string, limits: InterchangeLimits, out: Collector): string[] | null {
  const text = decode(bytes);
  if (text === null) {
    out.add(diag("INVALID_UTF8", path, "entry is not valid UTF-8"));
    return [];
  }
  if (text.length === 0) return [];
  if (!text.endsWith("\n")) out.add(diag("SCHEMA_INVALID", path, "the last line does not end with a newline"));
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const [i, line] of lines.entries()) {
    if (line.length === 0) out.add(diag("SCHEMA_INVALID", `${path}#${i + 1}`, "blank line"));
    // Wire bytes, not UTF-16 units: only measure when the cheap bounds cannot decide (3 bytes per unit at most).
    if (line.length > limits.jsonlLineBytes || (line.length * 3 > limits.jsonlLineBytes && encoder.encode(line).byteLength > limits.jsonlLineBytes)) {
      out.add(limitDiag(`${path}#${i + 1}`, `line is longer than ${limits.jsonlLineBytes}`, "jsonlLineBytes", limits.jsonlLineBytes));
      return null;
    }
  }
  return lines;
}

function parseLine(line: string, path: string, lineNo: number, out: Collector): ArchiveRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    out.add(diag("INVALID_JSON", `${path}#${lineNo}`, "line is not valid JSON"));
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    out.add(diag("SCHEMA_INVALID", `${path}#${lineNo}`, "a record must be a JSON object"));
    return null;
  }
  if (!wellFormed(value)) {
    out.add(diag("INVALID_UTF8", `${path}#${lineNo}`, "record contains a lone surrogate"));
    return null;
  }
  return value as ArchiveRecord;
}

function wellFormed(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (!isWellFormedString(v)) return false;
    } else if (typeof v === "object" && v !== null) {
      for (const [k, item] of Array.isArray(v) ? v.entries() : Object.entries(v)) {
        if (typeof k === "string" && !isWellFormedString(k)) return false;
        stack.push(item);
      }
    }
  }
  return true;
}

function entityOf(spec: RecordSpec, record: ArchiveRecord): Diagnostic["entity"] {
  const types: Record<string, NonNullable<Diagnostic["entity"]>["type"]> = { node: "node", edge: "edge", frontier: "frontier", anchor: "anchor", source: "source", revision: "revision", proposal: "proposal", operation: "operation" };
  const type = types[spec.record];
  const idValue = record.id ?? record.nodeId;
  return type && typeof idValue === "string" ? { type, id: idValue } : undefined;
}

/** Declared references (real foreign keys and logical ones) against the archive's own records (spec §6.2 step 3). */
function checkClosure(records: Map<string, ArchiveRecord[]>, keys: Map<string, Set<string>>, contents: Map<string, string>, out: Collector): void {
  const idsOf = (record: string): Set<string> => {
    const spec = RECORD_SPECS.find((s) => s.record === record)!;
    const set = new Set<string>();
    for (const r of records.get(record) ?? []) set.add(String(r[spec.key[0]!]));
    return set;
  };
  const targets = new Map<string, Set<string>>();
  const target = (record: string) => {
    let set = targets.get(record);
    if (!set) {
      set = idsOf(record);
      targets.set(record, set);
    }
    return set;
  };
  const refKey: Record<string, string> = { node: "node", proposal: "proposal", source: "source", revision: "revision", session: "session", "review-log": "review-log" };
  for (const spec of RECORD_SPECS) {
    const list = records.get(spec.record);
    if (!list) continue;
    for (const col of spec.columns) {
      if (!col.ref) continue;
      const ids = target(refKey[col.ref] ?? col.ref);
      const field = col.column.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
      list.forEach((record, index) => {
        const value = record[field];
        if (value === null || value === undefined) return;
        if (!ids.has(String(value))) {
          out.add({
            ...diag("UNKNOWN_REFERENCE", `${spec.path}#${index + 1}/${field}`, `${field} refers to a ${col.ref} that is not in the archive`),
            ...(entityOf(spec, record) ? { entity: entityOf(spec, record) } : {}),
          });
        }
      });
    }
  }
  // sourceRefs of nodes: a logical reference without a column of its own.
  const sourceIds = target("source");
  (records.get("node") ?? []).forEach((node, index) => {
    const refs = node.sourceRefs;
    if (!Array.isArray(refs)) return;
    for (const ref of refs) {
      if (typeof ref !== "string" || !sourceIds.has(ref)) out.add({ ...diag("UNKNOWN_REFERENCE", `graph/nodes.jsonl#${index + 1}/sourceRefs`, "sourceRefs names a source that is not in the archive"), entity: { type: "node", id: String(node.id) } });
    }
  });
  // A message belongs to the thread of its turn (spec §6.2 step 3).
  const turnThread = new Map((records.get("turn") ?? []).map((t) => [String(t.id), String(t.threadId)]));
  (records.get("message") ?? []).forEach((message, index) => {
    const thread = turnThread.get(String(message.turnId));
    if (thread !== undefined && thread !== message.threadId) {
      out.add({ ...diag("PROPOSAL_INCONSISTENT", `conversations/messages.jsonl#${index + 1}/threadId`, "message.threadId differs from the thread of its turn"), entity: undefined });
    }
  });
  // provenance.sourceId of current nodes and edges: what a restore will actually write (parsed value == sidecar).
  for (const record of ["node", "edge"] as const) {
    const spec = RECORD_SPECS.find((s) => s.record === record)!;
    (records.get(record) ?? []).forEach((row, index) => {
      const provenance = row.provenance;
      const sourceId = typeof provenance === "object" && provenance !== null ? (provenance as Record<string, unknown>).sourceId : undefined;
      if (typeof sourceId === "string" && !sourceIds.has(sourceId)) {
        out.add({ ...diag("UNKNOWN_REFERENCE", `${spec.path}#${index + 1}/provenance/sourceId`, "provenance.sourceId names a source that is not in the archive"), ...(entityOf(spec, row) ? { entity: entityOf(spec, row) } : {}) });
      }
    });
  }
  // Source text: every record has its content, every content is used.
  const used = new Set<string>();
  (records.get("source") ?? []).forEach((source, index) => {
    const digest = String(source.contentDigest);
    used.add(digest);
    if (!contents.has(digest)) out.add({ ...diag("UNKNOWN_REFERENCE", `sources/sources.jsonl#${index + 1}/contentDigest`, "the source text is not in contents.jsonl"), entity: { type: "source", id: String(source.id) } });
  });
  for (const digest of contents.keys()) if (!used.has(digest)) out.add(diag("SCHEMA_INVALID", CONTENTS_PATH, `content ${excerpt(digest)} is not used by any source`));
  void keys;
}

function checkHeadAndChain(manifest: ArchiveManifest, revisions: ArchiveRecord[], out: Collector): void {
  if (revisions.length === 0) {
    out.add(diag("REVISION_CHAIN_BROKEN", "history/revisions.jsonl", "the archive has no revisions (a baseline revision at seq 0 is required)"));
    return;
  }
  let previousCreated = "";
  revisions.forEach((revision, index) => {
    const path = `history/revisions.jsonl#${index + 1}`;
    if (revision.seq !== index) out.add(diag("REVISION_CHAIN_BROKEN", path, `revision seq must be dense from 0; found ${String(revision.seq)} at position ${index}`));
    if (index === 0 ? revision.parentSeq !== null : revision.parentSeq !== index - 1) out.add(diag("REVISION_CHAIN_BROKEN", path, "parentSeq must be null for the baseline and seq - 1 otherwise"));
    if (index === 0 && revision.kind !== "baseline") out.add(diag("REVISION_CHAIN_BROKEN", path, "seq 0 must be the baseline revision"));
    if (index > 0 && revision.kind === "baseline") out.add(diag("REVISION_CHAIN_BROKEN", path, "only seq 0 may be a baseline revision"));
    const created = String(revision.createdAt);
    if (created < previousCreated) out.add(diag("REVISION_CHAIN_BROKEN", path, "createdAt must not decrease"));
    previousCreated = created;
  });
  const head = revisions[revisions.length - 1]!;
  const baseline = revisions[0]!;
  if (manifest.head.seq !== head.seq || manifest.head.revisionId !== head.id) out.add(diag("REVISION_CHAIN_BROKEN", "/head", "the manifest head is not the last revision of the archive"));
  if (manifest.baseline.seq !== 0 || manifest.baseline.historyComplete !== baseline.historyComplete || manifest.baseline.createdAt !== baseline.createdAt) {
    out.add(diag("REVISION_CHAIN_BROKEN", "/baseline", "the manifest baseline does not describe the baseline revision"));
  }
}

function derivedCounts(records: Map<string, ArchiveRecord[]>): Record<string, number> {
  const nodes = records.get("node") ?? [];
  const edges = records.get("edge") ?? [];
  return {
    nodes: nodes.filter((n) => n.proposalId === null).length,
    draftNodes: nodes.filter((n) => n.proposalId !== null).length,
    edges: edges.filter((e) => e.proposalId === null).length,
    draftEdges: edges.filter((e) => e.proposalId !== null).length,
    revisions: records.get("revision")?.length ?? 0,
    proposals: records.get("proposal")?.length ?? 0,
    sources: records.get("source")?.length ?? 0,
  };
}

function countsOf(_manifest: ArchiveManifest, records: Map<string, ArchiveRecord[]>): Record<string, number> {
  return derivedCounts(records);
}

export { digestOf };
