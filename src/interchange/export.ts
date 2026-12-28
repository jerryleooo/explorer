/** Snapshot export over the repository port (spec §5.1). Reads only; the one write is the lazily minted lineage namespace. */
import { UNMINTED_NAMESPACE } from "./importer";
import type { SqlStatement } from "../storage/sql";
import { ConflictError, UnprocessableError, ValidationError, type GraphRepository } from "../domain/repository";
import { HYBRID_MAP } from "../domain/spatial";
import { isSchemaMigrationError } from "../storage/sql";
import type { EdgeType } from "../domain/types";
import { EDGE_TYPES } from "../domain/types";
import { buildSnapshot, UnknownScopeRootError, type ScopeRequest } from "./snapshot";
import { prettyCanonical } from "./canonical";
import { boundDiagnostics } from "./diagnostics";
import { LimitExceededError } from "./errors";
import { API_LIMITS, type InterchangeLimits } from "./limits";
import type { Snapshot } from "./schema";
import { validateArtifact } from "./validate";

/** Source of the stable lineage namespace of one workspace (spec §2). */
export interface NamespaceStore {
  getOrCreateNamespace(): Promise<string>;
  /** The namespace, or the one it would get, without creating it; `insert` creates it (null when it exists). */
  planNamespace(): Promise<{ namespace: string; insert: SqlStatement | null }>;
}

export interface SnapshotExportParams {
  /** A concrete revision `seq` (fixed source details) or "head" (live). */
  revision: number | "head";
  /** Replays a live export of `revision`: source details per source at the recorded correction number (#3 §7). */
  sourceMetadataCutoff?: Record<string, number>;
  roots?: string[];
  depth?: number;
  domains?: string[];
  edgeTypes?: EdgeType[];
  layout?: boolean;
  deterministic?: boolean;
  /** Writes nothing: the namespace is only planned, and a workspace with no baseline yet is `WORKSPACE_NOT_BASELINED` instead of being baselined by the read. */
  readOnly?: boolean;
}

export const DEFAULT_SCOPE_DEPTH = 2;
export const MAX_SCOPE_DEPTH = 5;

/** Parses the query string of `GET /api/interchange/snapshot`. */
export function parseSnapshotQuery(get: (name: string) => string | undefined, getAll: (name: string) => string[]): SnapshotExportParams {
  const revisionRaw = get("revision") ?? "head";
  let revision: number | "head" = "head";
  if (revisionRaw !== "head") {
    if (!/^\d+$/.test(revisionRaw)) throw new ValidationError("revision must be a non-negative integer or head");
    revision = Number(revisionRaw);
    if (!Number.isSafeInteger(revision)) throw new ValidationError("revision must be a non-negative integer or head");
  }
  const list = (name: string) => getAll(name).flatMap((value) => value.split(",")).map((v) => v.trim()).filter(Boolean);
  const roots = list("root");
  const depthRaw = get("depth");
  let depth: number | undefined;
  if (depthRaw !== undefined) {
    if (!/^\d+$/.test(depthRaw) || Number(depthRaw) > MAX_SCOPE_DEPTH) throw new ValidationError(`depth must be an integer from 0 to ${MAX_SCOPE_DEPTH}`);
    depth = Number(depthRaw);
  }
  const edgeTypes = list("edgeType");
  for (const type of edgeTypes) if (!(EDGE_TYPES as readonly string[]).includes(type)) throw new ValidationError(`unknown edgeType ${type}`);
  let sourceMetadataCutoff: Record<string, number> | undefined;
  const cutoffRaw = get("sourceMetadataCutoff");
  if (cutoffRaw !== undefined) {
    if (revision === "head") throw new ValidationError("sourceMetadataCutoff needs an explicit revision");
    try {
      const parsed: unknown = JSON.parse(cutoffRaw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      sourceMetadataCutoff = parsed as Record<string, number>;
    } catch {
      throw new ValidationError("sourceMetadataCutoff must be a JSON object of source id to correction number");
    }
  }
  const flag = (name: string) => {
    const raw = get(name);
    if (raw === undefined) return false;
    if (raw !== "0" && raw !== "1") throw new ValidationError(`${name} must be 0 or 1`);
    return raw === "1";
  };
  const domains = list("domain");
  if ((depth !== undefined || edgeTypes.length > 0) && roots.length === 0) throw new ValidationError("depth and edgeType need at least one root");
  return {
    revision,
    sourceMetadataCutoff,
    roots: roots.length > 0 ? roots : undefined,
    depth,
    domains: domains.length > 0 ? domains : undefined,
    edgeTypes: edgeTypes.length > 0 ? (edgeTypes as EdgeType[]) : undefined,
    layout: flag("layout"),
    deterministic: flag("deterministic"),
  };
}

/**
 * Builds a Snapshot of the accepted graph at one revision. `head` is resolved once and re-checked after the reads:
 * if it moved, the export is retried so knowledge and live layout always describe the same revision.
 */
export async function exportSnapshot(
  deps: { repo: GraphRepository; namespaces: NamespaceStore; now?: () => Date },
  params: SnapshotExportParams,
): Promise<Snapshot> {
  const { repo, namespaces } = deps;
  const live = params.layout === true && params.revision === "head";
  if (params.readOnly && (await repo.peekHead()).seq === null) {
    throw new UnprocessableError("this workspace has no history yet; there is nothing to export", "WORKSPACE_NOT_BASELINED");
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await repo.getHead();
    const seq = params.revision === "head" ? head.seq : params.revision;
    if (seq > head.seq) throw new UnprocessableError(`unknown revision ${seq}`, "INVALID_REVISION");
    const [namespace, sources, at, row, livePlacements, sourceMetadata] = await Promise.all([
      params.readOnly ? namespaces.planNamespace().then((plan) => (plan.insert === null ? plan.namespace : UNMINTED_NAMESPACE)) : namespaces.getOrCreateNamespace(),
      repo.listSources(),
      repo.getGraphAt(seq),
      repo.listGraphRevisions({ beforeSeq: seq + 1, limit: 1 }),
      live ? readLivePlacements(repo) : Promise.resolve(undefined),
      // `head` is live; a named revision is fixed; a named revision with a cutoff replays a live export.
      repo.getSourceMetadataAt(params.revision === "head" ? {} : { revision: seq, sourceMetadataCutoff: params.sourceMetadataCutoff }),
    ]);
    const revision = row[0];
    if (!revision || revision.seq !== seq) throw new UnprocessableError(`unknown revision ${seq}`, "INVALID_REVISION");
    if (params.revision === "head" && ((await repo.getHead()).seq !== seq || sourceMetadata.revision !== seq)) continue;

    const scope: ScopeRequest | null = params.roots
      ? { rootNodeIds: params.roots, depth: params.depth ?? DEFAULT_SCOPE_DEPTH, domains: params.domains ?? null, edgeTypes: params.edgeTypes ?? null }
      : params.domains
        ? { rootNodeIds: [], depth: 0, domains: params.domains, edgeTypes: null }
        : null;
    try {
      return await buildSnapshot({
        namespace,
        revision: { seq, revisionId: revision.id, historyComplete: revision.historyComplete },
        graph: { nodes: at.nodes, edges: at.edges },
        anchors: at.anchors,
        sources,
        sourceMetadata,
        scope,
        layout: !params.layout ? "none" : live ? "live" : "historical-hint",
        livePlacements,
        deterministic: params.deterministic === true,
        now: deps.now?.(),
      });
    } catch (error) {
      if (error instanceof UnknownScopeRootError) throw new UnprocessableError(error.message, "UNKNOWN_ROOT");
      throw error;
    }
  }
  throw new ConflictError("the graph kept changing while exporting; retry", "HEAD_MOVED");
}

/**
 * The live Hybrid Map placements (#8): the view state a head export carries. Read page by page under #8's
 * snapshot token; a layout write in between invalidates the token, so the read restarts instead of mixing states.
 * Without the #8 tables the node columns would be stale or absent, so nodes then carry no layout.
 */
async function readLivePlacements(repo: GraphRepository): Promise<Map<string, { x: number | null; y: number | null; pinned: boolean }>> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const out = new Map<string, { x: number | null; y: number | null; pinned: boolean }>();
    let cursor: string | undefined;
    try {
      do {
        const page = await repo.getPlacements({ viewId: HYBRID_MAP, cursor, limit: 500 });
        for (const item of page.items) out.set(item.id, { x: item.x, y: item.y, pinned: item.pinned });
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return out;
    } catch (error) {
      if (isSchemaMigrationError(error)) return out;
      if (error instanceof ConflictError && error.code === ("STALE_LAYOUT" as string)) continue;
      throw error;
    }
  }
  throw new ConflictError("the map layout kept changing while exporting; retry", "HEAD_MOVED");
}

export interface SnapshotExportDeps {
  repo: GraphRepository;
  namespaces: NamespaceStore;
  now?: () => Date;
  /** Format limits to hold the export to (API by default; the CLI passes its own). */
  limits?: InterchangeLimits;
}

/**
 * Exports a Snapshot and its serialized form, holding the result to the same validation a reader applies. A stored
 * graph that the format cannot express (for example a title longer than the format's limit, or a source reference
 * with no source) is refused here with explicit diagnostics instead of producing a file Explorer itself would reject.
 * Nothing is truncated or rewritten.
 */
export async function exportSnapshotText(deps: SnapshotExportDeps, params: SnapshotExportParams): Promise<{ snapshot: Snapshot; text: string }> {
  const limits = deps.limits ?? API_LIMITS;
  const snapshot = await exportSnapshot(deps, params);
  const text = prettyCanonical(snapshot);
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > limits.documentBytes) throw new LimitExceededError("documentBytes", limits.documentBytes, `the snapshot is ${bytes} bytes; use the CLI for exports above ${limits.documentBytes}`);
  const check = await validateArtifact(text, { limits });
  const errors = check.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 && errors.every((d) => d.code === "LIMIT_EXCEEDED")) {
    // The diagnostic path names the dimension ("/nodes", "/edges", "" for bytes/depth); report that dimension's own bound.
    const first = errors[0]!;
    const dimension = first.path.replace(/^\//, "").split("/")[0] ?? "";
    const counted = (["nodes", "edges", "anchors", "sources", "operations"] as const).find((name) => name === dimension);
    if (counted) throw new LimitExceededError(counted, limits[counted], `${first.message}; use the CLI for larger exports`);
    throw new LimitExceededError("documentBytes", limits.documentBytes, `${first.message}; use the CLI for larger exports`);
  }
  if (!check.valid) {
    const bounded = boundDiagnostics(check.diagnostics, limits.diagnostics);
    throw new UnprocessableError("the stored graph cannot be expressed in this format version; nothing was exported", "SNAPSHOT_NOT_REPRESENTABLE", {
      diagnostics: bounded.diagnostics,
      ...(bounded.truncated ? { truncated: true, total: bounded.total } : {}),
    });
  }
  return { snapshot, text };
}
