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
import { compilePatch, compileSnapshot, type CompiledImport, type CompileContext } from "./compile";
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
  /** The artifact JSON (bytes or text). */
  body: string | Uint8Array;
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
function envelopeSummary(artifact: Snapshot | PatchArtifact, digest: string): string {
  const base = artifact.kind === "snapshot" ? { revision: artifact.revision } : { base: artifact.base };
  const counts =
    artifact.kind === "snapshot"
      ? { nodes: artifact.nodes.length, edges: artifact.edges.length, anchors: artifact.anchors.length, sources: artifact.sources.length }
      : { operations: artifact.operations.length, sources: artifact.sources.length };
  const text = canonicalize({ format: artifact.format, formatVersion: artifact.formatVersion, kind: artifact.kind, namespace: artifact.namespace, contentDigest: digest, generator: artifact.generator, features: artifact.features, ...base, counts });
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

export async function importArtifact(deps: ImportDeps, request: ImportRequest): Promise<ImportResponse & { replayed?: boolean }> {
  const validated = await validateArtifact(request.body, { limits: deps.limits });
  if (!validated.valid || !validated.artifact || !validated.kind) {
    throw new ImportRejectedError(validated.diagnostics, validated.diagnostics.every((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 422);
  }
  if (validated.kind === "legacy_v1") {
    throw new ImportRejectedError([diag("UNSUPPORTED_FORMAT", "", "importing a legacy GraphExport v1 for review is not available yet")]);
  }
  const artifact = validated.artifact as Snapshot | PatchArtifact;
  const digest = validated.contentDigest ?? artifact.contentDigest;
  const layout = request.layout ?? "keep";
  const rebase = request.rebaseToCurrentHead === true;
  // §7.3: the request hash covers what the file is and how it is read, never the IDs this attempt happens to mint.
  const identity = { endpoint: "POST /api/interchange/imports", artifactIdentity: digest, kind: artifact.kind, options: { layout, rebaseToCurrentHead: rebase } };
  const requestHash = await digestOf(identity);
  const repo = deps.repo;
  const now = deps.now ?? (() => new Date());

  return repo.withCreationKey(request.idempotencyKey, identity, async (receipt) => {
    const namespace = await deps.namespaces.getOrCreateNamespace();
    const head = await repo.getHead();
    const [atHead, sources, drafts] = await Promise.all([repo.getGraphAt(head.seq), repo.listSources(), repo.listOpenDrafts()]);
    const jobId = crypto.randomUUID();
    const used = new Set<string>([...atHead.nodes.map((n) => n.id), ...atHead.edges.map((e) => e.id), ...drafts.map((d) => d.id)]);
    const ctx: CompileContext = {
      namespace,
      headSeq: head.seq,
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
      jobId,
      artifactDigest: digest,
      options: { layout, rebaseToCurrentHead: rebase },
    };
    const compiled = artifact.kind === "snapshot" ? await compileSnapshot(artifact, ctx) : await compilePatch(artifact, ctx);
    if (compiled.diagnostics.some((d) => d.severity === "error")) throw new ImportRejectedError(compiled.diagnostics);

    const ts = now().toISOString();
    const summary = await repo.newSourceRow(
      { kind: "interchange", origin: "unknown", name: `Interchange import ${artifact.kind} ${digest.slice(7, 19)}`, content: envelopeSummary(artifact, digest) },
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
    const declaredBase = artifact.kind === "snapshot" ? artifact.revision : artifact.base;
    const body = (created: { proposal: Proposal; operations: unknown[]; preview: GraphDiff }): ImportResponse => ({
      job: { id: jobId, status: created.proposal.status === "no_change" ? "no_change" : "proposal_created", kind: "import", artifactKind: artifact.kind, artifactDigest: digest },
      proposal: created.proposal,
      preview: created.preview,
      reviewSeq: 0,
      rebasedFromUnknownBase: compiled.rebasedFromUnknownBase,
      diagnostics: bounded.diagnostics,
      lossReport: compiled.lossReport,
      sourceMapping: compiled.sourceMapping,
      counts: { operations: created.operations.length, newSources: compiled.newSources.length },
      reviewPath: `/proposals/${created.proposal.id}`,
    });
    try {
      const created = await repo.createPatchProposalCore(input, receipt, {
        source: { id: summary.id, name: `Interchange import ${artifact.kind}`, origin: "unknown", insert: summary.insert, lineStmts: summary.lineStmts },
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
              artifact.kind,
              artifact.formatVersion,
              digest,
              artifact.namespace,
              JSON.stringify(declaredBase),
              request.idempotencyKey ?? null,
              requestHash,
              created.proposal.id,
              JSON.stringify({
                counts: { operations: created.operations.length, newSources: compiled.newSources.length },
                diagnostics: bounded.diagnostics,
                lossReport: compiled.lossReport,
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
