/**
 * Reviewed import (spec §7): validate an artifact, compile it into typed ops against the accepted head, and create ONE draft
 * proposal through #6 (`input_kind = 'interchange'`) together with its own source rows and the `interchange_jobs` row, in the
 * single creation batch. Nothing here accepts, rejects or decides; no accepted row, revision or cursor is written (F1).
 */
import { UnprocessableError, type NewPatchProposal } from "../domain/repository";
import type { GraphDiff, Proposal } from "../domain/types";
import type { SqlDatabase, SqlStatement } from "../storage/sql";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { canonicalize, digestOf } from "./canonical";
import { compilePatch, compileSnapshot, type CompiledImport, type CompileContext, type ImportableSnapshot } from "./compile";
import { archiveHeadSnapshot } from "./archive/head";
import { validateArchiveFiles } from "./archive/validate";
import type { ArchiveFiles } from "./archive/zip";
import { boundDiagnostics, diag, type Diagnostic, type LossEntry } from "./diagnostics";
import type { NamespaceStore } from "./export";
import type { InterchangeLimits } from "./limits";
import type { PatchArtifact, Snapshot } from "./schema";
import { validateArtifact } from "./validate";

export interface ImportDeps {
  db: SqlDatabase;
  workspaceId: string;
  repo: SqlGraphRepository;
  namespaces: NamespaceStore;
  limits: InterchangeLimits;
  now?: () => Date;
}

export interface ImportRequest {
  /** The artifact JSON (bytes or text). Absent when `archive` is given. */
  body?: string | Uint8Array;
  /** The files of a `.egf.zip` archive: only its accepted head is compiled (spec §7.4). */
  archive?: ArchiveFiles;
  idempotencyKey?: string;
  layout?: "keep" | "ignore";
  rebaseToCurrentHead?: boolean;
}

export class ImportRejectedError extends Error {
  constructor(
    readonly diagnostics: Diagnostic[],
    readonly status: 422 | 413 = 422,
    message = "the artifact was rejected; nothing was written",
  ) {
    super(message);
  }
}

export interface ImportResponse {
  job: { id: string; status: "proposal_created" | "no_change"; kind: "import"; artifactKind: string; artifactDigest: string };
  proposal: Proposal;
  preview: GraphDiff;
  /** The proposal's review position (0 before any decision): send it as `expectedReviewSeq` when deciding. */
  reviewSeq: number;
  rebasedFromUnknownBase: boolean;
  diagnostics: Diagnostic[];
  lossReport: LossEntry[];
  sourceMapping: CompiledImport["sourceMapping"];
  counts: { operations: number; newSources: number };
  /** Where the review happens until the Diff Workspace takes inputs (#7). */
  reviewPath: string;
}

const MAX_SUMMARY_CHARS = 4000;

/** The bounded text of the proposal's own source: what the file was, never the file (spec §7.1). */
function envelopeSummary(prepared: Prepared, digest: string): string {
  const artifact = prepared.artifact;
  const base = artifact.kind === "snapshot" ? { revision: artifact.revision } : { base: artifact.base };
  const counts =
    artifact.kind === "snapshot"
      ? { nodes: artifact.nodes.length, edges: artifact.edges.length, anchors: artifact.anchors.length, sources: artifact.sources.length }
      : { operations: artifact.operations.length, sources: artifact.sources.length };
  const text = canonicalize({ artifactKind: prepared.label, formatVersion: prepared.formatVersion, namespace: prepared.namespace, contentDigest: digest, ...(prepared.generator ? { generator: prepared.generator } : {}), ...base, counts });
  return text.length > MAX_SUMMARY_CHARS ? text.slice(0, MAX_SUMMARY_CHARS) : text;
}

const PATCH_ERROR_CODES: Record<string, Diagnostic["code"]> = {
  PRECONDITION_FAILED: "EXPECT_MISMATCH",
  DANGLING_REFERENCE: "UNKNOWN_REFERENCE",
  DANGLING_DEPENDENCY: "DEPENDENCY_REQUIRED",
  MISSING_DEPENDENCY: "DEPENDENCY_REQUIRED",
  INVALID_DEPENDENCY: "DEPENDENCY_REQUIRED",
  DEPENDENCY_CYCLE: "DEPENDENCY_CYCLE",
  ATTRIBUTION_NOT_ALLOWED: "ATTRIBUTION_NOT_ALLOWED",
  CONFLICTING_CLAIM_ORIGIN: "CONFLICTING_CLAIM_ORIGIN",
};

/** #6 refused the compiled ops: report each in the artifact's own terms. */
function patchErrors(error: UnprocessableError, artifactOpIds: Record<string, string>): Diagnostic[] | null {
  if (error.code === "ATTRIBUTION_NOT_ALLOWED") {
    return [diag("ATTRIBUTION_NOT_ALLOWED", "", error.message.slice(0, 200))];
  }
  if (error.code !== "INVALID_PATCH") return null;
  const errors = (error.details as { errors?: Array<{ opId: string; code?: string; message: string }> } | undefined)?.errors;
  if (!errors) return [diag("INVALID_PATCH", "", error.message.slice(0, 200))];
  return errors.map((e) => diag(PATCH_ERROR_CODES[e.code ?? ""] ?? "INVALID_PATCH", "", e.message.slice(0, 200), { ...(artifactOpIds[e.opId] ? { opId: artifactOpIds[e.opId]! } : {}) }));
}

/** What is compiled, whichever file it came from: a Snapshot, a Patch, an archive's head or a legacy v1 export. */
interface Prepared {
  /** `namespace: null` marks a lineage-less legacy export; the importing workspace's own namespace is used. */
  artifact: (Omit<ImportableSnapshot, "namespace"> & { namespace: string | null }) | PatchArtifact;
  label: "snapshot" | "patch" | "archive" | "legacy_v1";
  formatVersion: string;
  namespace: string | null;
  digest: string;
  generator?: unknown;
  loss: LossEntry[];
}

const limitStatus = (diagnostics: Diagnostic[]): 422 | 413 => (diagnostics.length > 0 && diagnostics.every((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 422);

async function prepare(deps: ImportDeps, request: ImportRequest): Promise<Prepared> {
  if (request.archive) {
    const result = await validateArchiveFiles(request.archive, { limits: deps.limits, keepRecords: true });
    if (!result.valid || !result.parsed || !result.manifest) throw new ImportRejectedError(result.diagnostics, limitStatus(result.diagnostics));
    const { snapshot, lossReport } = await archiveHeadSnapshot(result.parsed, result.manifest);
    return { artifact: snapshot, label: "archive", formatVersion: result.manifest.formatVersion, namespace: snapshot.namespace, digest: result.manifest.manifestDigest, generator: result.manifest.generator, loss: lossReport };
  }
  const validated = await validateArtifact(request.body ?? "", { limits: deps.limits });
  if (!validated.valid || !validated.artifact || !validated.kind) throw new ImportRejectedError(validated.diagnostics, limitStatus(validated.diagnostics));
  if (validated.kind === "legacy_v1") {
    const legacy = validated.artifact as unknown as Omit<ImportableSnapshot, "namespace">;
    const digest = await digestOf(JSON.parse(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body)));
    const artifact = { ...legacy, namespace: null };
    return { artifact, label: "legacy_v1", formatVersion: "legacy-1", namespace: null, digest, loss: validated.lossReport };
  }
  const artifact = validated.artifact as Snapshot | PatchArtifact;
  return { artifact, label: artifact.kind, formatVersion: artifact.formatVersion, namespace: artifact.namespace, digest: validated.contentDigest ?? artifact.contentDigest, generator: artifact.generator, loss: [] };
}

/** Compiles an artifact against the accepted head. Reads only; the caller decides whether anything is written. */
async function compileArtifact(
  deps: ImportDeps,
  artifact: ImportableSnapshot | PatchArtifact,
  o: { namespace: string; headSeq: number; jobId: string; digest: string; layout: "keep" | "ignore"; rebase: boolean },
): Promise<CompiledImport> {
  const repo = deps.repo;
  const [atHead, sources, drafts] = await Promise.all([repo.getGraphAt(o.headSeq), repo.listSources(), repo.listOpenDrafts()]);
  const used = new Set<string>([...atHead.nodes.map((n) => n.id), ...atHead.edges.map((e) => e.id), ...drafts.map((d) => d.id)]);
  const ctx: CompileContext = {
    namespace: o.namespace,
    headSeq: o.headSeq,
    revisionIdAt: (seq) => repo.revisionIdAt(seq),
    graphAt: async (seq) => {
      const at = await repo.getGraphAt(seq);
      return { graph: { nodes: at.nodes, edges: at.edges }, anchors: at.anchors };
    },
    headGraph: { nodes: atHead.nodes, edges: atHead.edges },
    headAnchors: atHead.anchors,
    localSources: sources,
    openDrafts: drafts,
    usedIds: used,
    mint: () => crypto.randomUUID(),
    jobId: o.jobId,
    artifactDigest: o.digest,
    options: { layout: o.layout, rebaseToCurrentHead: o.rebase },
  };
  return artifact.kind === "snapshot" ? compileSnapshot(artifact, ctx) : compilePatch(artifact, ctx);
}

export interface ImportPreview {
  valid: boolean;
  kind: Prepared["label"] | null;
  formatVersion: string | null;
  counts: Record<string, number>;
  diagnostics: Diagnostic[];
  lossReport: LossEntry[];
  /** What the import would propose. Absent when the artifact is invalid or the workspace has no history to compare with. */
  /** Why `preview` is absent although the artifact is valid. */
  previewNote?: string;
  preview?: { level: "compiled"; operations: Record<string, number>; newSources: number; rebasedFromUnknownBase: boolean; base: number | null };
}

/**
 * Dry run of a reviewed import (spec §7.5): the same validation and compile as `importArtifact`, writing NOTHING: no job, no
 * proposal, no source, no cursor, no baseline and no namespace. A workspace that was never baselined has no revision to compile
 * against, so its preview is left out rather than creating one.
 */
export async function previewImport(deps: ImportDeps, request: ImportRequest & { digestOnly?: never }): Promise<ImportPreview> {
  let prepared: Prepared;
  try {
    prepared = await prepare(deps, request);
  } catch (error) {
    if (error instanceof ImportRejectedError) return { valid: false, kind: null, formatVersion: null, counts: {}, diagnostics: error.diagnostics, lossReport: [] };
    throw error;
  }
  const a = prepared.artifact;
  const counts: Record<string, number> = a.kind === "snapshot" ? { nodes: a.nodes.length, edges: a.edges.length, anchors: a.anchors.length, sources: a.sources.length } : { operations: a.operations.length, sources: a.sources.length };
  const base = { valid: true, kind: prepared.label, formatVersion: prepared.formatVersion, counts, diagnostics: [] as Diagnostic[], lossReport: prepared.loss };
  const history = await deps.repo.peekHistory();
  if (!history.baselined) return { ...base, previewNote: "this workspace has no revision history yet; the import preview needs one to compare with" };
  const stored = await deps.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [deps.workspaceId]);
  const namespace = stored?.namespace ?? crypto.randomUUID();
  const head = await deps.repo.getHead();
  const layout = request.layout ?? "keep";
  const rebase = request.rebaseToCurrentHead === true;
  const artifact = { ...a, namespace: a.namespace ?? namespace } as ImportableSnapshot | PatchArtifact;
  const compiled = await compileArtifact(deps, artifact, { namespace, headSeq: head.seq, jobId: "dry-run", digest: prepared.digest, layout, rebase });
  const bounded = boundDiagnostics(compiled.diagnostics, deps.limits.diagnostics);
  const byKind: Record<string, number> = {};
  for (const op of compiled.operations) byKind[op.kind] = (byKind[op.kind] ?? 0) + 1;
  const valid = !compiled.diagnostics.some((d) => d.severity === "error");
  return {
    ...base,
    valid,
    diagnostics: bounded.diagnostics,
    lossReport: [...prepared.loss, ...compiled.lossReport],
    ...(valid ? { preview: { level: "compiled" as const, operations: byKind, newSources: compiled.newSources.length, rebasedFromUnknownBase: compiled.rebasedFromUnknownBase, base: compiled.base ?? null } } : {}),
  };
}

export async function importArtifact(deps: ImportDeps, request: ImportRequest): Promise<ImportResponse & { replayed?: boolean }> {
  const prepared = await prepare(deps, request);
  const digest = prepared.digest;
  const layout = request.layout ?? "keep";
  const rebase = request.rebaseToCurrentHead === true;
  // §7.3: the request hash covers what the file is and how it is read, never the IDs this attempt happens to mint.
  const identity = { endpoint: "POST /api/interchange/imports", artifactIdentity: digest, kind: prepared.label, options: { layout, rebaseToCurrentHead: rebase } };
  const requestHash = await digestOf(identity);
  const repo = deps.repo;
  const now = deps.now ?? (() => new Date());

  return repo.withCreationKey(request.idempotencyKey, identity, async (receipt) => {
    const namespace = await deps.namespaces.getOrCreateNamespace();
    const artifact = { ...prepared.artifact, namespace: prepared.artifact.namespace ?? namespace } as ImportableSnapshot | PatchArtifact;
    const head = await repo.getHead();
    const jobId = crypto.randomUUID();
    const compiled = await compileArtifact(deps, artifact, { namespace, headSeq: head.seq, jobId, digest, layout, rebase });
    if (compiled.diagnostics.some((d) => d.severity === "error")) throw new ImportRejectedError(compiled.diagnostics);

    const ts = now().toISOString();
    const summary = await repo.newSourceRow(
      { kind: "interchange", origin: "unknown", name: `Interchange import ${prepared.label} ${digest.slice(7, 19)}`, content: envelopeSummary(prepared, digest) },
      ts,
    );
    const extraSources = await Promise.all(compiled.newSources.map((s) => repo.newSourceRow(s, ts)));
    const input: NewPatchProposal = {
      inputKind: "interchange",
      extractor: { capabilityId: "interchange-import", capabilityVersion: "1" },
      operations: compiled.operations,
      ...(compiled.base !== undefined ? { base: compiled.base } : {}),
    };
    const bounded = boundDiagnostics(compiled.diagnostics, deps.limits.diagnostics);
    const lossReport = [...prepared.loss, ...compiled.lossReport];
    const declaredBase = artifact.kind === "snapshot" ? artifact.revision : artifact.base;
    const body = (created: { proposal: Proposal; operations: unknown[]; preview: GraphDiff }): ImportResponse => ({
      job: { id: jobId, status: created.proposal.status === "no_change" ? "no_change" : "proposal_created", kind: "import", artifactKind: prepared.label, artifactDigest: digest },
      proposal: created.proposal,
      preview: created.preview,
      reviewSeq: 0,
      rebasedFromUnknownBase: compiled.rebasedFromUnknownBase,
      diagnostics: bounded.diagnostics,
      lossReport,
      sourceMapping: compiled.sourceMapping,
      counts: { operations: created.operations.length, newSources: compiled.newSources.length },
      reviewPath: `/proposals/${created.proposal.id}`,
    });
    try {
      const created = await repo.createPatchProposalCore(input, receipt, {
        source: { id: summary.id, name: `Interchange import ${prepared.label}`, origin: "unknown", insert: summary.insert, lineStmts: summary.lineStmts },
        extraSources: extraSources.map((s) => ({ id: s.id, insert: s.insert, lineStmts: s.lineStmts })),
        receiptBody: (created) => body(created),
        withProposal: (created): SqlStatement[] => [
          {
            sql: `INSERT INTO interchange_jobs (id, workspace_id, kind, status, artifact_kind, format_version, artifact_digest, artifact_namespace, declared_base, idempotency_key, request_hash, proposal_id, report, created_at, finished_at)
                  VALUES (?, ?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [
              jobId,
              deps.workspaceId,
              created.proposal.status === "no_change" ? "no_change" : "proposal_created",
              prepared.label,
              prepared.formatVersion,
              digest,
              prepared.namespace ?? namespace,
              JSON.stringify(declaredBase),
              request.idempotencyKey ?? null,
              requestHash,
              created.proposal.id,
              JSON.stringify({
                counts: { operations: created.operations.length, newSources: compiled.newSources.length },
                diagnostics: bounded.diagnostics,
                lossReport,
                sourceMapping: compiled.sourceMapping,
                rebasedFromUnknownBase: compiled.rebasedFromUnknownBase,
                options: { layout, rebaseToCurrentHead: rebase },
              }),
              ts,
              ts,
            ],
          },
        ],
      });
      return body(created);
    } catch (error) {
      if (error instanceof UnprocessableError) {
        const mapped = patchErrors(error, compiled.artifactOpIds);
        if (mapped) throw new ImportRejectedError([...compiled.diagnostics, ...mapped]);
      }
      throw error;
    }
  });
}
