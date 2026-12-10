/** Pure Snapshot construction from an accepted graph at one revision (spec §4.2.1). No I/O, no clock unless `now` is passed. */
import type { Authorship, EdgeType, ExplorationEdge, ExplorationNode, Graph, GenerationType, NodeSourceAnchor, Source, SourceMetadataSnapshot } from "../domain/types";
import { artifactDigest, contentHashOf } from "./canonical";
import {
  EGF_FORMAT,
  EGF_VERSION,
  type AnchorRecord,
  type BoundaryRef,
  type EdgeRecord,
  type FrontierRecord,
  type NodeRecord,
  type Scope,
  type Snapshot,
  type SourceRecord,
} from "./schema";

export const GENERATOR = { name: "explorer", version: "0.1.0", schemaLevel: "0007" } as const;

export type LayoutMode = "none" | "live" | "historical-hint";

export interface ScopeRequest {
  rootNodeIds: string[];
  depth: number;
  domains?: string[] | null;
  edgeTypes?: EdgeType[] | null;
}

export class UnknownScopeRootError extends Error {
  constructor(readonly nodeId: string) {
    super(`root node ${nodeId} is not part of the accepted graph at this revision`);
  }
}

export interface SnapshotInput {
  namespace: string;
  revision: { seq: number; revisionId: string; historyComplete: boolean };
  graph: Graph;
  anchors: NodeSourceAnchor[];
  sources: Source[];
  /** Source details as of the revision (#3 §7); overrides the live columns of `sources`. */
  sourceMetadata: SourceMetadataSnapshot;
  scope?: ScopeRequest | null;
  layout?: LayoutMode;
  /** Placement per node id for `layout: "live"` (the live node columns); `graph` supplies hints otherwise. */
  livePlacements?: ReadonlyMap<string, { x: number | null; y: number | null; pinned: boolean }>;
  /** Omit `generatedAt` so repeated exports are byte-identical (F7). */
  deterministic?: boolean;
  now?: Date;
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function attribution(entity: ExplorationNode | ExplorationEdge) {
  return {
    authorship: entity.authorship,
    generationType: entity.provenance.generationType,
    provenance: entity.provenance,
    approvedByHuman: entity.approvedByHuman,
    approvedAt: entity.approvedAt,
  };
}

export function edgeRecord(edge: ExplorationEdge): EdgeRecord {
  return {
    id: edge.id,
    sourceId: edge.sourceId,
    targetId: edge.targetId,
    type: edge.type,
    metadata: {},
    attribution: attribution(edge),
    createdAt: edge.createdAt,
  };
}

function nodeRecord(node: ExplorationNode, layout: LayoutMode, live: SnapshotInput["livePlacements"]): NodeRecord {
  const record: NodeRecord = {
    id: node.id,
    type: node.type,
    title: node.title,
    body: node.body,
    status: node.status,
    stopNote: node.stopNote,
    confidence: node.confidence,
    domain: node.domain,
    sourceRefs: node.sourceRefs,
    claimAttribution: node.claimAttribution,
    attribution: attribution(node),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
  if (layout === "live") {
    const placement = live?.get(node.id);
    if (placement) record.layout = { x: placement.x, y: placement.y, pinned: placement.pinned };
  } else if (layout === "historical-hint" && node.x !== null && node.y !== null) {
    // Hints only: nodes the history never placed carry no layout (the §4.3 fallback is not on main yet).
    record.layout = { x: node.x, y: node.y, pinned: node.pinned };
  }
  return record;
}

/** Nodes within `depth` undirected hops of the roots, intersected with the domain filter (spec §5.1 step 3). */
export function scopeNodeIds(graph: Graph, scope: ScopeRequest): Set<string> {
  const known = new Set(graph.nodes.map((n) => n.id));
  for (const root of scope.rootNodeIds) if (!known.has(root)) throw new UnknownScopeRootError(root);
  const allowed = scope.edgeTypes ? new Set<EdgeType>(scope.edgeTypes) : null;
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (allowed && !allowed.has(edge.type)) continue;
    (adjacency.get(edge.sourceId) ?? adjacency.set(edge.sourceId, []).get(edge.sourceId)!).push(edge.targetId);
    (adjacency.get(edge.targetId) ?? adjacency.set(edge.targetId, []).get(edge.targetId)!).push(edge.sourceId);
  }
  // No roots: every node is a candidate and only the domain filter narrows it.
  const reached = new Set(scope.rootNodeIds.length === 0 ? graph.nodes.map((n) => n.id) : scope.rootNodeIds);
  let frontier = scope.rootNodeIds.length === 0 ? [] : [...reached];
  for (let hop = 0; hop < scope.depth && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbour of adjacency.get(id) ?? []) {
        if (!reached.has(neighbour)) {
          reached.add(neighbour);
          next.push(neighbour);
        }
      }
    }
    frontier = next;
  }
  if (scope.domains && scope.domains.length > 0) {
    const domains = new Set(scope.domains);
    const byIdMap = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const id of [...reached]) if (!domains.has(byIdMap.get(id)!.domain)) reached.delete(id);
  }
  return reached;
}

export async function buildSnapshot(input: SnapshotInput): Promise<Snapshot> {
  const layout = input.layout ?? "none";
  const scoped = input.scope ?? null;
  const inScope = scoped ? scopeNodeIds(input.graph, scoped) : null;
  const nodes = input.graph.nodes.filter((n) => !inScope || inScope.has(n.id));
  const nodeIds = new Set(nodes.map((n) => n.id));
  const nodeById = new Map(input.graph.nodes.map((n) => [n.id, n]));

  const edges: EdgeRecord[] = [];
  const boundary: BoundaryRef[] = [];
  for (const edge of input.graph.edges) {
    const sourceIn = nodeIds.has(edge.sourceId);
    const targetIn = nodeIds.has(edge.targetId);
    if (sourceIn && targetIn) edges.push(edgeRecord(edge));
    else if (sourceIn !== targetIn) {
      const outside = nodeById.get(sourceIn ? edge.targetId : edge.sourceId);
      if (!outside) continue;
      boundary.push({
        edge: edgeRecord(edge),
        outside: { nodeId: outside.id, type: outside.type, title: outside.title, domain: outside.domain, side: sourceIn ? "target" : "source" },
      });
    }
  }

  const frontiers: FrontierRecord[] = nodes
    .filter((n) => n.frontier !== null)
    .map((n) => {
      const f = n.frontier!;
      return {
        nodeId: n.id,
        potential: f.potential,
        uncertainty: f.uncertainty,
        nextAction: f.nextAction,
        blockedBy: f.blockedBy,
        reopenCondition: f.reopenCondition,
        lastExploredAt: f.lastExploredAt,
        authorship: f.authorship as Authorship,
        generationType: f.generationType as GenerationType,
        approvedByHuman: f.approvedByHuman,
      };
    });

  const anchors: AnchorRecord[] = input.anchors
    .filter((a) => nodeIds.has(a.nodeId))
    .map((a) => ({
      id: a.id,
      nodeId: a.nodeId,
      sourceId: a.sourceId,
      lineStart: a.anchor?.lineStart ?? null,
      lineEnd: a.anchor?.lineEnd ?? null,
      quote: a.anchor?.quote ?? null,
      claimAttribution: a.claimAttribution,
      createdAt: a.createdAt,
    }));

  const referenced = new Set<string>();
  for (const node of nodes) {
    node.sourceRefs.forEach((id) => referenced.add(id));
    if (node.provenance.sourceId) referenced.add(node.provenance.sourceId);
  }
  anchors.forEach((a) => referenced.add(a.sourceId));
  const metadata = new Map(input.sourceMetadata.sources.map((m) => [m.id, m]));
  const sources: SourceRecord[] = [];
  for (const source of input.sources) {
    if (!referenced.has(source.id)) continue;
    const details = metadata.get(source.id);
    const record: SourceRecord = {
      id: source.id,
      kind: source.kind,
      origin: details?.origin ?? source.origin,
      name: source.name,
      content: source.content,
      contentHash: await contentHashOf(source.content),
      createdAt: source.createdAt,
    };
    // Details as of the revision win outright (a correction to null is a value); the live columns are only a fallback.
    const pick = <K extends "author" | "publisher" | "originalUrl" | "publishedAt">(key: K): string | null => (details ? details[key] : (source[key] ?? null));
    Object.assign(record, { author: pick("author"), publisher: pick("publisher"), originalUrl: pick("originalUrl"), publishedAt: pick("publishedAt") });
    sources.push(record);
  }
  const cutoff: Record<string, number> = {};
  for (const source of sources) cutoff[source.id] = input.sourceMetadata.sourceMetadataCutoff[source.id] ?? 0;

  const scope: Scope | null = scoped
    ? {
        rootNodeIds: [...scoped.rootNodeIds].sort(),
        depth: scoped.depth,
        domains: scoped.domains && scoped.domains.length > 0 ? [...scoped.domains].sort() : null,
        edgeTypes: scoped.edgeTypes && scoped.edgeTypes.length > 0 ? [...scoped.edgeTypes].sort() : null,
      }
    : null;

  const body = {
    format: EGF_FORMAT,
    formatVersion: EGF_VERSION,
    kind: "snapshot" as const,
    profile: "knowledge" as const,
    namespace: input.namespace,
    features: layout === "none" ? [] : [layout === "live" ? "layout:live" : "layout:historical-hint"],
    requires: [] as string[],
    generator: { ...GENERATOR },
    ...(input.deterministic ? {} : { generatedAt: (input.now ?? new Date()).toISOString() }),
    revision: { namespace: input.namespace, ...input.revision },
    scope,
    sourceMetadata: { mode: input.sourceMetadata.mode, cutoff, history: "from-baseline" as const, replayable: layout !== "live" },
    nodes: nodes.map((n) => nodeRecord(n, layout, input.livePlacements)).sort(byId),
    edges: edges.sort(byId),
    boundary: boundary.sort((a, b) => byId(a.edge, b.edge)),
    frontiers: frontiers.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)),
    anchors: anchors.sort(byId),
    sources: sources.sort(byId),
  };
  return { ...body, contentDigest: await artifactDigest(body) } as Snapshot;
}
