/**
 * Reviewed import (spec §7): validate an artifact, compile it into typed ops against the accepted head, and create ONE draft
 * proposal through #6 (`input_kind = 'interchange'`) together with its own source rows and the `interchange_jobs` row, in the
 * single creation batch. Nothing here accepts, rejects or decides; no accepted row, revision or cursor is written (F1).
 */
import { findRemovedReferences } from "../domain/removedReferences";
import { ConflictError, UnprocessableError, type NewPatchProposal } from "../domain/repository";
import type { GraphDiff, GraphRevision, Proposal } from "../domain/types";
import type { SqlDatabase, SqlStatement } from "../storage/sql";
import { STAND_IN_BASELINE_ID, type SqlGraphRepository } from "../storage/sqlGraphRepository";
import { artifactDigest, canonicalize, contentHashOf, digestOf } from "./canonical";
import { compilePatch, compileSnapshot, type CompiledImport, type CompileContext, type ImportableSnapshot } from "./compile";
import { candidateDigestOf, opPreviews, previewDigestOf, type OpPreview } from "./preview";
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
  /**
   * Text (EGDL) imports: report a creating op whose reference was removed since the base as located diagnostics on the
   * statement (spec-graph-dsl §5.3). JSON requests keep #6's own `422 REFERENCE_REMOVED_SINCE_BASE` body.
   */
  explainRemovedReferences?: boolean;
  /** Text imports: the submitted text, kept as the proposal's interchange source when it fits `MAX_SOURCE_CHARS` (spec-graph-dsl §9). */
  sourceText?: string;
  /**
   * The artifact the author reviewed (what a read-only preview compiled): its digest is what the job reports as `artifactDigest`,
   * so what was previewed and what was created are one thing for the user even though the created artifact carries the namespace
   * and baseline the first import mints. The idempotency and pending-entity identity stay the stored artifact's digest.
   */
  reviewedBody?: string | Uint8Array;
  /**
   * Text imports: the identity of the submission itself (exact text hash and normalized options), stored with the job so a retry
   * under the same key is recognized without recompiling against a head that may have moved (spec-graph-dsl §5.5).
   */
  textIdentity?: { textHash: string; options: { layout: "keep" | "ignore"; rebaseToCurrentHead: boolean } };
  /** The initialization a text compile already planned (`planInitialization`); the import writes exactly that, in its own batch. */
  initialization?: InitPlan;
  /** Preview only: also build the #6 pending preview of the would-be proposal, per-op state and digests (spec-graph-dsl §5.5). */
  detail?: boolean;
}

/** Longest text kept as an import's source; a longer document keeps the manifest summary only (#16 §7.1). */
export const MAX_IMPORT_SOURCE_CHARS = 400_000;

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

const limitStatus = (diagnostics: Diagnostic[]): 422 | 413 => (diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 422);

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
  o: { namespace: string; headSeq: number; jobId: string; digest: string; layout: "keep" | "ignore"; rebase: boolean; standIn?: boolean },
): Promise<CompiledImport> {
  const repo = deps.repo;
  // `standIn`: the workspace has no revision history yet and a check must not create one; its live graph is read as it is
  const [atHead, sources, drafts] = await Promise.all([o.standIn ? repo.getLiveSnapshot() : repo.getGraphAt(o.headSeq), repo.listSources(), repo.listOpenDrafts()]);
  const used = new Set<string>([...atHead.nodes.map((n) => n.id), ...atHead.edges.map((e) => e.id), ...drafts.map((d) => d.id)]);
  const ctx: CompileContext = {
    namespace: o.namespace,
    headSeq: o.headSeq,
    revisionIdAt: (seq) => (o.standIn ? Promise.resolve(null) : repo.revisionIdAt(seq)),
    graphAt: async (seq) => {
      if (o.standIn) return { graph: { nodes: [], edges: [] }, anchors: [] };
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

/**
 * Creating ops whose canonical node reference was removed (or merged away) since the patch's base cannot be stored as
 * conflict drafts (real foreign keys): the whole request is refused with zero writes (spec-graph-dsl §5.3), in Preview and
 * Create review alike. Ops that only modify existing entities keep #6's `conflict` behaviour.
 */
async function removedReferenceDiagnostics(deps: ImportDeps, compiled: CompiledImport, headSeq: number): Promise<Diagnostic[]> {
  if (compiled.base === undefined || compiled.base >= headSeq) return [];
  const [atBase, atHead, changes] = await Promise.all([deps.repo.getGraphAt(compiled.base), deps.repo.getGraphAt(headSeq), deps.repo.changesBetween(compiled.base, headSeq)]);
  return findRemovedReferences(compiled.operations, atBase, atHead, changes).map((r) => ({
    ...diag(
      "REFERENCE_REMOVED_SINCE_BASE",
      "",
      `${r.id.slice(0, 60)} was ${r.mergedInto ? `merged into ${r.mergedInto.slice(0, 60)}` : "removed"} in revision ${r.changedInSeq}; re-export, or ${r.mergedInto ? "point the reference at the node it was merged into" : "drop the reference"}`,
      { severity: "error", ...(r.opId && compiled.artifactOpIds[r.opId] ? { opId: compiled.artifactOpIds[r.opId]! } : {}) },
    ),
    details: { id: r.id, role: r.role, changedInSeq: r.changedInSeq, ...(r.mergedInto ? { mergedInto: r.mergedInto } : {}) },
  }));
}

export interface ImportPreview {
  valid: boolean;
  kind: Prepared["label"] | null;
  formatVersion: string | null;
  counts: Record<string, number>;
  diagnostics: Diagnostic[];
  lossReport: LossEntry[];
  /** Why `preview` is absent although the artifact is valid (the workspace has no history to compare with). */
  previewNote?: string;
  /** What the import would propose; absent when the artifact is invalid or `previewNote` is set. */
  preview?: { level: "compiled"; operations: Record<string, number>; newSources: number; rebasedFromUnknownBase: boolean; base: number | null };
  /** Only with `detail`: the would-be proposal's own preview (spec-graph-dsl §5.5). */
  detail?: PreviewDetail;
}

export interface PreviewDetail {
  status: "valid" | "invalid";
  /** The #6 summary of what the proposal would change, as its review page shows it. */
  diff?: GraphDiff["summary"];
  ops: OpPreview[];
  compiledAgainst: { seq: number; revisionId: string };
  head: { seq: number; revisionId: string };
  artifactDigest: string;
  candidateDigest?: string;
  previewDigest?: string;
}

/**
 * Dry run of a reviewed import (spec §7.5): the same validation and compile as `importArtifact`, writing NOTHING: no job, no
 * proposal, no source, no cursor, no baseline and no namespace. A workspace that was never baselined has no revision to compile
 * against, so its preview is left out rather than creating one.
 */
export async function previewImport(deps: ImportDeps, request: ImportRequest): Promise<ImportPreview> {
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
  const standIn = !(await deps.repo.peekHistory()).baselined;
  // #16 contract: a JSON preview of a workspace without history only says so. A detailed (text) preview is previewed against what
  // the first import would create, so it can be confirmed: a stand-in head over the live graph and a fixed placeholder namespace
  // (stable between two previews), writing nothing.
  if (standIn && !request.detail) return { ...base, previewNote: "this workspace has no revision history yet; the import preview needs one to compare with" };
  const stored = await deps.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [deps.workspaceId]);
  const namespace = stored?.namespace ?? UNMINTED_NAMESPACE;
  const head = standIn ? { seq: 0, revision: { id: STAND_IN_BASELINE_ID } } : await deps.repo.getHead();
  const layout = request.layout ?? "keep";
  const rebase = request.rebaseToCurrentHead === true;
  const artifact = { ...a, namespace: a.namespace ?? namespace } as ImportableSnapshot | PatchArtifact;
  const compiled = await compileArtifact(deps, artifact, { namespace, headSeq: head.seq, jobId: "dry-run", digest: prepared.digest, layout, rebase, standIn });
  if (request.explainRemovedReferences) compiled.diagnostics.push(...(await removedReferenceDiagnostics(deps, compiled, head.seq)));
  let valid = !compiled.diagnostics.some((d) => d.severity === "error");
  let detail: PreviewDetail | undefined;
  if (request.detail) {
    const built = await previewDetail(deps, prepared, compiled, head, { layout, rebase, ...(request.sourceText !== undefined ? { sourceText: request.sourceText } : {}) }, valid);
    detail = built.detail;
    compiled.diagnostics.push(...built.diagnostics);
    if (built.diagnostics.some((d) => d.severity === "error")) valid = false;
    if (!valid) detail = { ...detail, status: "invalid" };
  }
  const bounded = boundDiagnostics(compiled.diagnostics, deps.limits.diagnostics);
  const byKind: Record<string, number> = {};
  for (const op of compiled.operations) byKind[op.kind] = (byKind[op.kind] ?? 0) + 1;
  return {
    ...base,
    valid,
    diagnostics: bounded.diagnostics,
    lossReport: [...prepared.loss, ...compiled.lossReport],
    ...(valid ? { preview: { level: "compiled" as const, operations: byKind, newSources: compiled.newSources.length, rebasedFromUnknownBase: compiled.rebasedFromUnknownBase, base: compiled.base ?? null } } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** A deterministic stand-in for the namespace a read-only check compiles against before one is minted. */
export const UNMINTED_NAMESPACE = "00000000-0000-4000-8000-000000000000";

/** Binds an artifact that carries the placeholder namespace to the workspace's real one and re-seals its digest. */
export async function rebindUnminted(artifact: Record<string, unknown>, namespace: string): Promise<Record<string, unknown>> {
  const swap = (ref: unknown) => (typeof ref === "object" && ref !== null && (ref as { namespace?: unknown }).namespace === UNMINTED_NAMESPACE ? { ...(ref as object), namespace } : ref);
  const body: Record<string, unknown> = { ...artifact, namespace, revision: swap(artifact.revision), base: swap(artifact.base) };
  if (body.revision === undefined) delete body.revision;
  if (body.base === undefined) delete body.base;
  return { ...body, contentDigest: await artifactDigest(body) };
}

/**
 * What a first import has to create besides its proposal: the workspace namespace and the baseline revision. Planned without
 * writing anything and written in the proposal's own batch, so an import that fails (a refusal, a lost race, a storage error)
 * leaves the workspace exactly as it was.
 */
export interface InitPlan {
  namespace: string;
  /** Creates the namespace; null when the workspace has one. */
  namespaceInsert: SqlStatement | null;
  /** The head the import builds on; `statements` is empty when the baseline exists. */
  baseline: { revision: GraphRevision; statements: SqlStatement[] };
}

export async function planInitialization(deps: ImportDeps): Promise<InitPlan> {
  const [ns, baseline] = await Promise.all([deps.namespaces.planNamespace(), deps.repo.planBaseline()]);
  return { namespace: ns.namespace, namespaceInsert: ns.insert, baseline };
}

/**
 * The #6 pending preview of the proposal the compile would create, and the digests of what the user is shown. Runs the same
 * validation `createPatchProposalCore` runs, so a patch #6 would refuse is `invalid` here as well, with the same diagnostics.
 */
async function previewDetail(
  deps: ImportDeps,
  prepared: Prepared,
  compiled: CompiledImport,
  head: { seq: number; revision: { id: string } },
  options: { layout: "keep" | "ignore"; rebase: boolean; sourceText?: string },
  compiledOk: boolean,
): Promise<{ detail: PreviewDetail; diagnostics: Diagnostic[] }> {
  const compiledSeq = compiled.base ?? head.seq;
  const compiledAgainst = { seq: compiledSeq, revisionId: compiledSeq === head.seq ? head.revision.id : ((await deps.repo.revisionIdAt(compiledSeq)) ?? "") };
  const headRef = { seq: head.seq, revisionId: head.revision.id };
  const invalidOps = (): OpPreview[] => {
    const artifactOps = prepared.artifact.kind === "patch" ? new Map(prepared.artifact.operations.map((o) => [o.opId, o.op.kind])) : new Map<string, string>();
    const ids = [...new Set(compiled.diagnostics.filter((d) => d.severity === "error" && d.opId).map((d) => d.opId!))];
    return ids.map((id) => ({ opId: id, kind: artifactOps.get(id) ?? "unknown", state: "invalid" as const, diagnostics: compiled.diagnostics.filter((d) => d.opId === id) }));
  };
  const base: PreviewDetail = { status: compiledOk ? "valid" : "invalid", ops: compiledOk ? [] : invalidOps(), compiledAgainst, head: headRef, artifactDigest: prepared.digest };
  if (!compiledOk) return { detail: base, diagnostics: [] };
  try {
    const would = await deps.repo.previewPatchProposal(
      { inputKind: "interchange", extractor: { capabilityId: "interchange-import", capabilityVersion: "1" }, operations: compiled.operations, ...(compiled.base !== undefined ? { base: compiled.base } : {}) },
      { extraSourceIds: compiled.newSources.map((s) => s.id) },
    );
    const candidateDigest = await candidateDigestOf(compiled.operations, compiled.base ?? null, compiled.newSources.map((s) => s.id));
    const previewDigest = await previewDigestOf({ artifactDigest: prepared.digest, options: { layout: options.layout, rebaseToCurrentHead: options.rebase }, compiledAgainst, head: headRef, candidateDigest, sourceText: options.sourceText !== undefined ? await contentHashOf(options.sourceText) : null });
    return {
      detail: { ...base, diff: would.preview.summary, ops: opPreviews(would.operations, would.preview, compiled.artifactOpIds, compiled.diagnostics), candidateDigest, previewDigest },
      diagnostics: [],
    };
  } catch (error) {
    if (error instanceof UnprocessableError) {
      const mapped = patchErrors(error, compiled.artifactOpIds);
      if (mapped) {
        // each op #6 refused is reported as an op, in the artifact's own terms, with the diagnostic that names it (§5.5)
        const kindOf = new Map(compiled.operations.map((o) => [compiled.artifactOpIds[o.opId ?? ""] ?? o.opId ?? "", o.kind]));
        const ids = [...new Set(mapped.filter((d) => d.opId).map((d) => d.opId!))];
        const ops = ids.map((id): OpPreview => ({ opId: id, kind: kindOf.get(id) ?? "unknown", state: "invalid", diagnostics: mapped.filter((d) => d.opId === id) }));
        return { detail: { ...base, status: "invalid", ops }, diagnostics: mapped };
      }
    }
    throw error;
  }
}

export async function importArtifact(deps: ImportDeps, request: ImportRequest): Promise<ImportResponse & { replayed?: boolean }> {
  const prepared = await prepare(deps, request);
  // Identity (the creation receipt, the key of every pending entity) is the digest of the artifact as stored: after the first
  // import the workspace's own namespace and baseline are in it, so a retry of that very import compiles to the same digest and
  // replays or deduplicates. What the author reviewed (the stand-in artifact of a first import) is only what the job reports.
  const digest = prepared.digest;
  const reviewedDigest = request.reviewedBody !== undefined ? (await prepare(deps, { body: request.reviewedBody })).digest : digest;
  const layout = request.layout ?? "keep";
  const rebase = request.rebaseToCurrentHead === true;
  // §7.3: the request hash covers what the file is and how it is read, never the IDs this attempt happens to mint.
  const identity = request.textIdentity
    ? // a text submission is identified by what the author submitted (exact text and options), not by the artifact compiled from it:
      // that one carries IDs and a namespace each concurrent attempt plans for itself
      { endpoint: "POST /api/interchange/imports", egdl: request.textIdentity }
    : {
        endpoint: "POST /api/interchange/imports",
        artifactIdentity: digest,
        kind: prepared.label,
        // the submitted text is part of what a reviewer will read, so a text that differs is a different request
        options: { layout, rebaseToCurrentHead: rebase, ...(request.sourceText !== undefined ? { sourceText: await contentHashOf(request.sourceText) } : {}) },
      };
  const requestHash = await digestOf(identity);
  const repo = deps.repo;
  const now = deps.now ?? (() => new Date());

  return repo.withCreationKey(request.idempotencyKey, identity, async (receipt) => {
    // A workspace with no namespace or baseline gets them in this import's own batch, never before it: a refused or failed
    // import leaves nothing behind. Everything below only reads.
    const init = request.initialization ?? (await planInitialization(deps));
    const namespace = init.namespace;
    const creates = { namespace: init.namespaceInsert !== null, baseline: init.baseline.statements.length > 0 };
    const artifact = { ...prepared.artifact, namespace: prepared.artifact.namespace ?? namespace } as ImportableSnapshot | PatchArtifact;
    const head = { seq: init.baseline.revision.seq };
    const jobId = crypto.randomUUID();
    const compiled = await compileArtifact(deps, artifact, { namespace, headSeq: head.seq, jobId, digest, layout, rebase, standIn: creates.baseline });
    if (request.explainRemovedReferences) compiled.diagnostics.push(...(await removedReferenceDiagnostics(deps, compiled, head.seq)));
    if (compiled.diagnostics.some((d) => d.severity === "error")) throw new ImportRejectedError(compiled.diagnostics);

    const ts = now().toISOString();
    const summary = await repo.newSourceRow(
      {
        kind: "interchange",
        origin: "unknown",
        name: `Interchange import ${prepared.label} ${digest.slice(7, 19)}`,
        // the text the author submitted, so a reviewer sees it; a document over the bound keeps the manifest summary only
        content: request.sourceText !== undefined && request.sourceText.length > 0 && request.sourceText.length <= MAX_IMPORT_SOURCE_CHARS ? request.sourceText : envelopeSummary(prepared, digest),
      },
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
      job: { id: jobId, status: created.proposal.status === "no_change" ? "no_change" : "proposal_created", kind: "import", artifactKind: prepared.label, artifactDigest: reviewedDigest },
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
        ...(creates.namespace || creates.baseline
          ? {
              initialization: {
                statements: [...(init.namespaceInsert ? [init.namespaceInsert] : []), ...init.baseline.statements],
                creates,
                ...(creates.baseline ? { baseline: init.baseline.revision } : {}),
              },
            }
          : {}),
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
              reviewedDigest,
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
                ...(request.textIdentity ? { egdl: request.textIdentity } : {}),
              }),
              ts,
              ts,
            ],
          },
        ],
      });
      return body(created);
    } catch (error) {
      if (request.explainRemovedReferences && error instanceof UnprocessableError && error.code === "REFERENCE_REMOVED_SINCE_BASE") {
        // lost the race against a removal between the check above and the creation: zero writes, and a 409 so the caller
        // re-previews (the same answer as when the foreign-key batch loses it, spec-graph-dsl §5.3)
        throw new ConflictError(error.message, "REFERENCE_REMOVED_SINCE_BASE", error.details);
      }
      if (error instanceof UnprocessableError) {
        const mapped = patchErrors(error, compiled.artifactOpIds);
        if (mapped) throw new ImportRejectedError([...compiled.diagnostics, ...mapped]);
      }
      throw error;
    }
  });
}
