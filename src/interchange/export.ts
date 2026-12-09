/** Snapshot export over the repository port (spec §5.1). Reads only; the one write is the lazily minted lineage namespace. */
import { ConflictError, UnprocessableError, ValidationError, type GraphRepository } from "../domain/repository";
import type { EdgeType } from "../domain/types";
import { EDGE_TYPES } from "../domain/types";
import { buildSnapshot, UnknownScopeRootError, type ScopeRequest } from "./snapshot";
import type { Snapshot } from "./schema";

/** Source of the stable lineage namespace of one workspace (spec §2). */
export interface NamespaceStore {
  getOrCreateNamespace(): Promise<string>;
}

export interface SnapshotExportParams {
  /** A concrete revision `seq`, or "head". */
  revision: number | "head";
  roots?: string[];
  depth?: number;
  domains?: string[];
  edgeTypes?: EdgeType[];
  layout?: boolean;
  deterministic?: boolean;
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
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await repo.getHead();
    const seq = params.revision === "head" ? head.seq : params.revision;
    if (seq > head.seq) throw new UnprocessableError(`unknown revision ${seq}`, "INVALID_REVISION");
    const [namespace, sources, at, row, livePlacements] = await Promise.all([
      namespaces.getOrCreateNamespace(),
      repo.listSources(),
      repo.getGraphAt(seq),
      repo.listGraphRevisions({ beforeSeq: seq + 1, limit: 1 }),
      live ? repo.getGraph().then((g) => new Map(g.nodes.map((n) => [n.id, { x: n.x, y: n.y, pinned: n.pinned }]))) : Promise.resolve(undefined),
    ]);
    const revision = row[0];
    if (!revision || revision.seq !== seq) throw new UnprocessableError(`unknown revision ${seq}`, "INVALID_REVISION");
    if (params.revision === "head" && (await repo.getHead()).seq !== seq) continue;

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
