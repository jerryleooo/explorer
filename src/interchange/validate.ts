/**
 * Pure artifact validation (spec §4.5, §6.2 steps 1-3 for documents, §7.5, §9): bounded parse, version negotiation,
 * strict schema, digests, hashes and references inside the artifact. Writes nothing and never consults a database.
 */
import type { z } from "zod";
import { artifactDigest, contentHashOf, isWellFormedString } from "./canonical";
import { boundDiagnostics, diag, excerpt, jsonPointer, type Diagnostic, type DiagnosticCode, type LossEntry } from "./diagnostics";
import { convertLegacyV1, type LegacySnapshot } from "./legacyV1";
import { API_LIMITS, type InterchangeLimits } from "./limits";
import {
  EGF_FORMAT,
  EGF_MAJOR,
  EGF_MINOR,
  SUPPORTED_FEATURES,
  patchSchema,
  snapshotSchema,
  type PatchArtifact,
  type Snapshot,
  type SourceRecord,
} from "./schema";

export type ValidatedKind = "snapshot" | "patch" | "legacy_v1";

export interface ValidationResult {
  valid: boolean;
  kind: ValidatedKind | null;
  formatVersion: string | null;
  counts: Record<string, number>;
  diagnostics: Diagnostic[];
  lossReport: LossEntry[];
  artifact?: Snapshot | PatchArtifact | LegacySnapshot;
  /** The artifact's own `contentDigest` (snapshot/patch) when it verified. */
  contentDigest?: string;
}

export interface ValidateOptions {
  limits?: InterchangeLimits;
}

/** Wire diagnostics for a failed `validate` response (bounded, spec §9.3). */
export function describeValidation(result: ValidationResult, limits: InterchangeLimits = API_LIMITS) {
  const bounded = boundDiagnostics(result.diagnostics, limits.diagnostics);
  return {
    valid: result.valid,
    kind: result.kind,
    formatVersion: result.formatVersion,
    counts: result.counts,
    diagnostics: bounded.diagnostics,
    ...(bounded.truncated ? { truncated: true, total: bounded.total } : {}),
    lossReport: result.lossReport,
    ...(result.contentDigest ? { contentDigest: result.contentDigest } : {}),
  };
}

/** Keys that would let an artifact claim a review decision (spec §4.2.2, F3). */
const FORGED_KEYS = new Set(["approvedByHuman", "approvedAt", "status", "decision", "committedRevisionId", "reviewLogId", "reviewLog", "review_log"]);

const fail = (diagnostics: Diagnostic[], extra: Partial<ValidationResult> = {}): ValidationResult => ({
  valid: false,
  kind: null,
  formatVersion: null,
  counts: {},
  diagnostics,
  lossReport: [],
  ...extra,
});

/** Parses bytes or text into JSON with the §9.1 limits applied before anything is materialized. */
export function parseArtifactJson(
  input: string | Uint8Array,
  limits: InterchangeLimits = API_LIMITS,
): { value: unknown } | { diagnostics: Diagnostic[] } {
  const byteLength = typeof input === "string" ? new TextEncoder().encode(input).length : input.byteLength;
  if (byteLength > limits.documentBytes) {
    return { diagnostics: [diag("LIMIT_EXCEEDED", "", `document is ${byteLength} bytes; the limit is ${limits.documentBytes}`)] };
  }
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return { diagnostics: [diag("INVALID_UTF8", "", "document is not valid UTF-8")] };
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { diagnostics: [diag("INVALID_JSON", "", `document is not valid JSON: ${excerpt(error instanceof Error ? error.message : "parse error")}`)] };
  }
  const problem = walkDocument(value, limits.jsonDepth);
  return problem ? { diagnostics: [problem] } : { value };
}

/** Iterative walk: nesting depth and lone surrogates (strings and keys), without recursion on hostile depth. */
function walkDocument(root: unknown, maxDepth: number): Diagnostic | null {
  const stack: Array<{ value: unknown; depth: number; path: Array<string | number> }> = [{ value: root, depth: 1, path: [] }];
  while (stack.length > 0) {
    const { value, depth, path } = stack.pop()!;
    if (typeof value === "string") {
      if (!isWellFormedString(value)) return diag("INVALID_UTF8", jsonPointer(path), "string contains a lone surrogate");
    } else if (typeof value === "object" && value !== null) {
      if (depth > maxDepth) return diag("LIMIT_EXCEEDED", jsonPointer(path), `JSON nesting deeper than ${maxDepth}`);
      if (Array.isArray(value)) {
        value.forEach((item, i) => stack.push({ value: item, depth: depth + 1, path: [...path, i] }));
      } else {
        for (const [key, item] of Object.entries(value)) {
          if (!isWellFormedString(key)) return diag("INVALID_UTF8", jsonPointer(path), "object key contains a lone surrogate");
          stack.push({ value: item, depth: depth + 1, path: [...path, key] });
        }
      }
    }
  }
  return null;
}

/** Validates a JSON document (Snapshot, Patch or legacy `GraphExport v1`). */
export async function validateArtifact(input: string | Uint8Array | unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  const limits = options.limits ?? API_LIMITS;
  let value: unknown = input;
  if (typeof input === "string" || input instanceof Uint8Array) {
    const parsed = parseArtifactJson(input, limits);
    if ("diagnostics" in parsed) return fail(parsed.diagnostics);
    value = parsed.value;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail([diag("SCHEMA_INVALID", "", "an artifact must be a JSON object")]);
  }
  const doc = value as Record<string, unknown>;

  if (doc.format === undefined && doc.version === 1) return validateLegacy(doc, limits);

  const negotiated = negotiate(doc);
  if ("diagnostics" in negotiated) return fail(negotiated.diagnostics, { formatVersion: typeof doc.formatVersion === "string" ? doc.formatVersion : null });
  const { kind, formatVersion, dropKeys } = negotiated;

  const limitProblems = checkCounts(doc, kind, limits);
  if (limitProblems.length > 0) return fail(limitProblems, { kind, formatVersion });

  const schema: z.ZodType = kind === "snapshot" ? snapshotSchema : patchSchema;
  const diagnostics: Diagnostic[] = [];
  const lossReport: LossEntry[] = [];
  let data: unknown = doc;
  let parsed = schema.safeParse(data);
  // Minor-version tolerance (§4.5 rule 4): only fields that belong to a declared optional feature this reader does not
  // know are dropped, each with a loss entry. Anything else unknown stays an error. A field belongs to a feature when
  // its key equals the feature's base name (`annotations` for `annotations` or `annotations:v2`).
  for (let round = 0; !parsed.success && dropKeys.size > 0 && round < 4; round++) {
    const issues: UnrecognizedIssue[] = [];
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") issues.push({ code: "unrecognized_keys", keys: issue.keys, path: issue.path.filter((p): p is string | number => typeof p !== "symbol") });
    }
    const stripped = stripAttributable(data, issues, dropKeys, lossReport);
    if (!stripped) break;
    data = stripped;
    parsed = schema.safeParse(data);
  }
  if (!parsed.success) {
    for (const issue of parsed.error.issues) diagnostics.push(...issueDiagnostics(issue, kind));
    return fail(dedupe(diagnostics), { kind, formatVersion, lossReport });
  }

  // The digest covers the document as received, including fields a reader drops.
  const digest = await artifactDigest(doc);
  if (digest !== doc.contentDigest) {
    diagnostics.push(diag("DIGEST_MISMATCH", "/contentDigest", "contentDigest does not match the canonical content of the artifact"));
  }

  if (kind === "snapshot") diagnostics.push(...(await checkSnapshot(parsed.data as Snapshot)));
  else diagnostics.push(...(await checkPatch(parsed.data as PatchArtifact)));

  const valid = !diagnostics.some((d) => d.severity === "error");
  return {
    valid,
    kind,
    formatVersion,
    counts: countsOf(kind, parsed.data as Snapshot | PatchArtifact),
    diagnostics,
    lossReport,
    ...(valid ? { artifact: parsed.data as Snapshot | PatchArtifact, contentDigest: digest } : {}),
  };
}

async function validateLegacy(doc: Record<string, unknown>, limits: InterchangeLimits): Promise<ValidationResult> {
  const converted = await convertLegacyV1(doc, limits);
  const valid = !converted.diagnostics.some((d) => d.severity === "error");
  return {
    valid,
    kind: "legacy_v1",
    formatVersion: "legacy-1",
    counts: converted.snapshot
      ? { nodes: converted.snapshot.nodes.length, edges: converted.snapshot.edges.length, frontiers: converted.snapshot.frontiers.length, sources: converted.snapshot.sources.length }
      : {},
    diagnostics: converted.diagnostics,
    lossReport: converted.lossReport,
    ...(valid && converted.snapshot ? { artifact: converted.snapshot } : {}),
  };
}

type Negotiated = { kind: "snapshot" | "patch"; formatVersion: string; dropKeys: Set<string> } | { diagnostics: Diagnostic[] };

/** Version and feature negotiation on the raw envelope (spec §4.5 rules 1-4). */
function negotiate(doc: Record<string, unknown>): Negotiated {
  if (doc.format !== EGF_FORMAT) {
    return { diagnostics: [diag("UNSUPPORTED_FORMAT", "/format", `format must be "${EGF_FORMAT}"`)] };
  }
  const version = typeof doc.formatVersion === "string" ? /^(\d+)\.(\d+)$/.exec(doc.formatVersion) : null;
  if (!version) return { diagnostics: [diag("SCHEMA_INVALID", "/formatVersion", "formatVersion must be MAJOR.MINOR")] };
  const major = Number(version[1]);
  const minor = Number(version[2]);
  if (major !== EGF_MAJOR) {
    return { diagnostics: [diag("UNSUPPORTED_VERSION", "/formatVersion", `format version ${excerpt(doc.formatVersion)} is not supported (this reader supports ${EGF_MAJOR}.x)`)] };
  }
  const supported = new Set<string>(SUPPORTED_FEATURES);
  const requires = Array.isArray(doc.requires) ? doc.requires : [];
  const missing = requires.filter((feature) => typeof feature !== "string" || !supported.has(feature));
  if (missing.length > 0) {
    return {
      diagnostics: missing.map((feature) =>
        diag("UNSUPPORTED_REQUIRED_FEATURE", "/requires", `required feature ${excerpt(feature)} is not implemented by this reader`),
      ),
    };
  }
  if (doc.kind === "archive-manifest") {
    return { diagnostics: [diag("SCHEMA_INVALID", "/kind", "archives are validated as a .egf.zip file or an archive directory, not as a JSON document")] };
  }
  if (doc.kind !== "snapshot" && doc.kind !== "patch") {
    return { diagnostics: [diag("SCHEMA_INVALID", "/kind", 'kind must be "snapshot" or "patch"')] };
  }
  const features = Array.isArray(doc.features) ? doc.features : [];
  const dropKeys = new Set<string>();
  if (minor > EGF_MINOR) {
    for (const feature of features) {
      if (typeof feature === "string" && !supported.has(feature)) dropKeys.add(feature.split(":")[0]!);
    }
  }
  return { kind: doc.kind, formatVersion: doc.formatVersion as string, dropKeys };
}

function checkCounts(doc: Record<string, unknown>, kind: "snapshot" | "patch", limits: InterchangeLimits): Diagnostic[] {
  const out: Diagnostic[] = [];
  const check = (field: string, max: number) => {
    const list = doc[field];
    if (Array.isArray(list) && list.length > max) {
      out.push(diag("LIMIT_EXCEEDED", `/${field}`, `${field} has ${list.length} entries; the limit is ${max}`));
    }
  };
  check("sources", limits.sources);
  if (kind === "snapshot") {
    check("nodes", limits.nodes);
    check("edges", limits.edges);
    check("boundary", limits.edges);
    check("frontiers", limits.nodes);
    check("anchors", limits.anchors);
  } else {
    check("operations", limits.operations);
  }
  const extensions = doc.extensions;
  if (extensions !== undefined && JSON.stringify(extensions).length > limits.extensionsBytes) {
    out.push(diag("LIMIT_EXCEEDED", "/extensions", `extensions exceed ${limits.extensionsBytes} bytes`));
  }
  return out;
}

interface UnrecognizedIssue {
  code: "unrecognized_keys";
  keys: string[];
  path: Array<string | number>;
}

/** Removes only the attributable unknown keys; returns null when nothing could be dropped. */
function stripAttributable(data: unknown, issues: UnrecognizedIssue[], dropKeys: ReadonlySet<string>, loss: LossEntry[]): unknown {
  const copy = structuredClone(data) as Record<string, unknown>;
  let dropped = 0;
  for (const issue of issues) {
    let target: unknown = copy;
    for (const segment of issue.path) target = (target as Record<string | number, unknown>)[segment];
    if (typeof target !== "object" || target === null) continue;
    for (const key of issue.keys) {
      if (!dropKeys.has(key)) continue;
      delete (target as Record<string, unknown>)[key];
      loss.push({ code: "unknown_optional_field", message: `dropped ${jsonPointer([...issue.path, key])}` });
      dropped++;
    }
  }
  return dropped > 0 ? copy : null;
}

function issueDiagnostics(issue: z.core.$ZodIssue, kind: "snapshot" | "patch"): Diagnostic[] {
  const path = jsonPointer(issue.path);
  switch (issue.code) {
    case "unrecognized_keys":
      return issue.keys.map((key) => {
        const keyPath = jsonPointer([...issue.path, key]);
        return kind === "patch" && FORGED_KEYS.has(key)
          ? diag("FORGED_APPROVAL", keyPath, `"${key}" cannot be set by a patch: review decisions are made in Explorer`)
          : diag("UNKNOWN_FIELD", keyPath, `unknown field "${excerpt(key)}"`);
      });
    case "invalid_value":
      return [diag("INVALID_ENUM", path, `value must be one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")}`)];
    case "invalid_format":
      if (/^(temp )?IDs /.test(issue.message)) return [diag("INVALID_ID", path, issue.message)];
      return [diag("SCHEMA_INVALID", path, issue.message)];
    case "invalid_union":
      return [diag("SCHEMA_INVALID", path, "no operation kind matches (check `op.kind` and its fields)")];
    default:
      return [diag("SCHEMA_INVALID", path, excerpt(issue.message))];
  }
}

function dedupe(diagnostics: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter((d) => {
    const key = `${d.code}\u0000${d.path}\u0000${d.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function countsOf(kind: "snapshot" | "patch", artifact: Snapshot | PatchArtifact): Record<string, number> {
  if (kind === "patch") {
    const patch = artifact as PatchArtifact;
    return { operations: patch.operations.length, sources: patch.sources.length };
  }
  const snapshot = artifact as Snapshot;
  return {
    nodes: snapshot.nodes.length,
    edges: snapshot.edges.length,
    boundary: snapshot.boundary.length,
    frontiers: snapshot.frontiers.length,
    anchors: snapshot.anchors.length,
    sources: snapshot.sources.length,
  };
}

/** Records every duplicate of `ids` as a DUPLICATE_ID diagnostic and returns the set of IDs seen. */
function uniqueIds<T>(items: readonly T[], idOf: (item: T) => string, pointer: string, type: NonNullable<Diagnostic["entity"]>["type"], out: Diagnostic[]): Set<string> {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const id = idOf(item);
    if (seen.has(id)) out.push(diag("DUPLICATE_ID", `${pointer}/${index}`, `duplicate ${type} id`, { entity: { type, id } }));
    seen.add(id);
  });
  return seen;
}

async function checkSources(sources: readonly SourceRecord[], out: Diagnostic[]): Promise<Set<string>> {
  const ids = uniqueIds(sources, (s) => s.id, "/sources", "source", out);
  for (const [index, source] of sources.entries()) {
    if ((await contentHashOf(source.content)) !== source.contentHash) {
      out.push(diag("HASH_MISMATCH", `/sources/${index}/contentHash`, "contentHash does not match the source content", { entity: { type: "source", id: source.id } }));
    }
  }
  return ids;
}

async function checkSnapshot(snapshot: Snapshot): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  if (snapshot.revision.namespace !== snapshot.namespace) {
    out.push(diag("SCHEMA_INVALID", "/revision/namespace", "revision.namespace must equal the artifact namespace"));
  }
  const nodeIds = uniqueIds(snapshot.nodes, (n) => n.id, "/nodes", "node", out);
  const edgeIds = uniqueIds(snapshot.edges, (e) => e.id, "/edges", "edge", out);
  const sourceIds = await checkSources(snapshot.sources, out);
  uniqueIds(snapshot.anchors, (a) => a.id, "/anchors", "anchor", out);
  uniqueIds(snapshot.frontiers, (f) => f.nodeId, "/frontiers", "frontier", out);

  const unknown = (path: string, what: string, entity?: Diagnostic["entity"]) =>
    out.push(diag("UNKNOWN_REFERENCE", path, `${what} does not resolve inside the artifact`, entity ? { entity } : {}));

  snapshot.nodes.forEach((node, i) => {
    node.sourceRefs.forEach((ref, j) => {
      if (!sourceIds.has(ref)) unknown(`/nodes/${i}/sourceRefs/${j}`, "source reference", { type: "node", id: node.id });
    });
    const provenanceSource = node.attribution.provenance.sourceId;
    if (provenanceSource !== undefined && !sourceIds.has(provenanceSource)) {
      unknown(`/nodes/${i}/attribution/provenance/sourceId`, "provenance source", { type: "node", id: node.id });
    }
    if (node.attribution.generationType !== node.attribution.provenance.generationType) {
      out.push(diag("SCHEMA_INVALID", `/nodes/${i}/attribution/generationType`, "generationType must equal provenance.generationType"));
    }
  });
  snapshot.edges.forEach((edge, i) => {
    if (!nodeIds.has(edge.sourceId)) unknown(`/edges/${i}/sourceId`, "edge source", { type: "edge", id: edge.id });
    if (!nodeIds.has(edge.targetId)) unknown(`/edges/${i}/targetId`, "edge target", { type: "edge", id: edge.id });
    if (edge.attribution.generationType !== edge.attribution.provenance.generationType) {
      out.push(diag("SCHEMA_INVALID", `/edges/${i}/attribution/generationType`, "generationType must equal provenance.generationType"));
    }
  });
  snapshot.frontiers.forEach((frontier, i) => {
    if (!nodeIds.has(frontier.nodeId)) unknown(`/frontiers/${i}/nodeId`, "frontier node", { type: "frontier", id: frontier.nodeId });
  });
  snapshot.anchors.forEach((anchor, i) => {
    if (!nodeIds.has(anchor.nodeId)) unknown(`/anchors/${i}/nodeId`, "anchor node", { type: "anchor", id: anchor.id });
    if (!sourceIds.has(anchor.sourceId)) unknown(`/anchors/${i}/sourceId`, "anchor source", { type: "anchor", id: anchor.id });
  });
  snapshot.boundary.forEach((ref, i) => {
    const { edge, outside } = ref;
    if (edgeIds.has(edge.id)) out.push(diag("DUPLICATE_ID", `/boundary/${i}/edge/id`, "boundary edge repeats an in-scope edge", { entity: { type: "edge", id: edge.id } }));
    const sourceIn = nodeIds.has(edge.sourceId);
    const targetIn = nodeIds.has(edge.targetId);
    if (sourceIn === targetIn) {
      out.push(diag("UNKNOWN_REFERENCE", `/boundary/${i}/edge`, "a boundary edge must have exactly one endpoint inside the artifact", { entity: { type: "edge", id: edge.id } }));
      return;
    }
    const expectedOutside = sourceIn ? edge.targetId : edge.sourceId;
    if (outside.nodeId !== expectedOutside || outside.side !== (sourceIn ? "target" : "source")) {
      out.push(diag("SCHEMA_INVALID", `/boundary/${i}/outside`, "outside stub does not describe the edge's outside endpoint", { entity: { type: "edge", id: edge.id } }));
    }
  });
  return out;
}

const PATCH_REFS: Record<string, string[]> = {
  add_edge: ["sourceId", "targetId"],
  update_node: ["nodeId"],
  merge_nodes: ["fromId", "intoId"],
  attach_source: ["nodeId"],
  set_frontier: ["nodeId"],
  clear_frontier: ["nodeId"],
  set_status: ["nodeId"],
};

async function checkPatch(patch: PatchArtifact): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  if (patch.base.namespace !== patch.namespace) {
    out.push(diag("SCHEMA_INVALID", "/base/namespace", "base.namespace must equal the artifact namespace"));
  }
  await checkSources(patch.sources, out);

  const opIndex = new Map<string, number>();
  patch.operations.forEach((operation, i) => {
    if (opIndex.has(operation.opId)) {
      out.push(diag("DUPLICATE_OP_ID", `/operations/${i}/opId`, "duplicate opId", { opId: operation.opId }));
    } else {
      opIndex.set(operation.opId, i);
    }
  });

  // Temp IDs are introduced by add_* ops and must be unique.
  const introducedBy = new Map<string, string>();
  patch.operations.forEach((operation, i) => {
    const { op } = operation;
    const temp = op.kind === "add_node" ? op.nodeId : op.kind === "add_edge" ? op.edgeId : null;
    if (temp === null) return;
    if (introducedBy.has(temp)) out.push(diag("DUPLICATE_ID", `/operations/${i}/op`, "temp ID introduced twice", { opId: operation.opId }));
    else introducedBy.set(temp, operation.opId);
  });

  // dependsOn must resolve; the graph must be acyclic.
  const dependencies = new Map<string, string[]>();
  patch.operations.forEach((operation, i) => {
    const known: string[] = [];
    operation.dependsOn.forEach((dep, j) => {
      if (!opIndex.has(dep)) {
        out.push(diag("DEPENDENCY_REQUIRED", `/operations/${i}/dependsOn/${j}`, "dependsOn names an operation that is not in the patch", { opId: operation.opId }));
      } else {
        known.push(dep);
      }
    });
    dependencies.set(operation.opId, known);
  });
  const cyclic = findCycle(dependencies);
  if (cyclic) out.push(diag("DEPENDENCY_CYCLE", `/operations/${opIndex.get(cyclic) ?? 0}/dependsOn`, "operations depend on each other in a cycle", { opId: cyclic }));

  const closure = (opId: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [...(dependencies.get(opId) ?? [])];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(dependencies.get(next) ?? []));
    }
    return seen;
  };

  patch.operations.forEach((operation, i) => {
    const op = operation.op as Record<string, unknown> & { kind: string };
    const fields = [...(PATCH_REFS[op.kind] ?? [])];
    const refs: Array<{ field: string; value: string }> = [];
    for (const field of fields) if (typeof op[field] === "string") refs.push({ field, value: op[field] as string });
    for (const { field, value } of refs) {
      if (!value.startsWith("$")) continue;
      const introducer = introducedBy.get(value);
      if (introducer === undefined) {
        out.push(diag("UNKNOWN_REFERENCE", `/operations/${i}/op/${field}`, "temp ID is not introduced by any add_* operation", { opId: operation.opId }));
      } else if (introducer !== operation.opId && !closure(operation.opId).has(introducer)) {
        out.push(diag("DEPENDENCY_REQUIRED", `/operations/${i}/dependsOn`, `operation uses ${excerpt(value)} but does not depend on the operation that introduces it`, { opId: operation.opId }));
      }
    }
  });
  return out;
}

function findCycle(dependencies: Map<string, string[]>): string | null {
  const state = new Map<string, 1 | 2>();
  for (const start of dependencies.keys()) {
    if (state.get(start) === 2) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const deps = dependencies.get(frame.id) ?? [];
      if (frame.next >= deps.length) {
        state.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const dep = deps[frame.next++]!;
      if (state.get(dep) === 1) return dep;
      if (state.get(dep) !== 2) {
        state.set(dep, 1);
        stack.push({ id: dep, next: 0 });
      }
    }
  }
  return null;
}

export type { DiagnosticCode };
