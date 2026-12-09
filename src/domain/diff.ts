import type {
  ClaimAttribution,
  DiffEntryAttribution,
  DiffSummary,
  ExplorationEdge,
  ExplorationNode,
  FieldDiff,
  FrontierKnowledge,
  FrontierState,
  Graph,
  GraphRevisionChange,
  NodeKnowledge,
  NodeSourceAnchor,
} from "./types";

export interface EdgeKnowledge {
  sourceId: string;
  targetId: string;
  type: ExplorationEdge["type"];
}

export function emptyDiffSummary(): DiffSummary {
  return {
    nodesAdded: 0,
    nodesChanged: 0,
    nodesRemoved: 0,
    nodesMerged: 0,
    nodesMovedDomain: 0,
    edgesAdded: 0,
    linksBetweenExisting: 0,
    edgesChanged: 0,
    edgesRemoved: 0,
    frontierOpened: 0,
    frontierReopened: 0,
    frontierResolved: 0,
    frontierChanged: 0,
    anchorsAdded: 0,
    anchorsRemoved: 0,
    sourcesAttached: 0,
  };
}

export function normalizeSourceRefs(refs: readonly string[]): string[] {
  return [...new Set(refs)].sort();
}

export function normalizeClaimAttr(attr: ClaimAttribution): ClaimAttribution {
  return {
    origin: attr.origin,
    speaker: attr.speaker ?? null,
    evidence: attr.evidence ?? null,
  };
}

/** Projects a node onto its knowledge fields (excluding layout x/y/pinned and approval/timestamps). */
export function nodeKnowledge(node: ExplorationNode): NodeKnowledge {
  return {
    type: node.type,
    title: node.title,
    body: node.body,
    status: node.status,
    stopNote: node.stopNote ?? null,
    confidence: node.confidence ?? null,
    domain: node.domain,
    claimAttribution: normalizeClaimAttr(node.claimAttribution),
    sourceRefs: normalizeSourceRefs(node.sourceRefs),
  };
}

/** Projects an edge onto its knowledge fields. */
export function edgeKnowledge(edge: ExplorationEdge): EdgeKnowledge {
  return {
    sourceId: edge.sourceId,
    targetId: edge.targetId,
    type: edge.type,
  };
}

/** Projects a frontier onto its knowledge fields (excluding lastExploredAt and approval). */
export function frontierKnowledge(frontier: FrontierState | null | undefined): FrontierKnowledge | null {
  if (!frontier) return null;
  return {
    potential: frontier.potential ?? null,
    uncertainty: frontier.uncertainty ?? null,
    nextAction: frontier.nextAction ?? null,
    blockedBy: frontier.blockedBy ?? null,
    reopenCondition: frontier.reopenCondition ?? null,
  };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
    const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]));
  }
  return false;
}

export function nodeKnowledgeEqual(a: ExplorationNode, b: ExplorationNode): boolean {
  return deepEqual(nodeKnowledge(a), nodeKnowledge(b));
}

export function edgeKnowledgeEqual(a: ExplorationEdge, b: ExplorationEdge): boolean {
  return deepEqual(edgeKnowledge(a), edgeKnowledge(b));
}

export function frontierKnowledgeEqual(a: FrontierState | null | undefined, b: FrontierState | null | undefined): boolean {
  return deepEqual(frontierKnowledge(a), frontierKnowledge(b));
}

const NODE_KNOWLEDGE_FIELDS: ReadonlyArray<keyof NodeKnowledge> = [
  "type",
  "title",
  "body",
  "status",
  "stopNote",
  "confidence",
  "domain",
  "claimAttribution",
  "sourceRefs",
];

export function diffNodeKnowledge(before: ExplorationNode, after: ExplorationNode): FieldDiff[] {
  const bk = nodeKnowledge(before);
  const ak = nodeKnowledge(after);
  const diffs: FieldDiff[] = [];
  for (const field of NODE_KNOWLEDGE_FIELDS) {
    if (!deepEqual(bk[field], ak[field])) {
      diffs.push({ field, before: bk[field], after: ak[field] });
    }
  }
  return diffs;
}

export function diffEdgeKnowledge(before: ExplorationEdge, after: ExplorationEdge): FieldDiff[] {
  const bk = edgeKnowledge(before);
  const ak = edgeKnowledge(after);
  const diffs: FieldDiff[] = [];
  for (const field of ["sourceId", "targetId", "type"] as const) {
    if (bk[field] !== ak[field]) {
      diffs.push({ field, before: bk[field], after: ak[field] });
    }
  }
  return diffs;
}

export function nodeAttributionMeta(node: ExplorationNode): DiffEntryAttribution {
  return {
    authorship: node.authorship,
    generationType: node.provenance.generationType,
    provenance: node.provenance,
    claimAttribution: node.claimAttribution,
  };
}

export function edgeAttributionMeta(edge: ExplorationEdge): DiffEntryAttribution {
  return {
    authorship: edge.authorship,
    generationType: edge.provenance.generationType,
    provenance: edge.provenance,
  };
}

/** Rebuilds the accepted graph state at the end of the given ordered change stream (starting from baseline). */
/** One net row per entity per revision: first `before`, last `after`. */
/** Every operation that wrote a change row; a row combining several lists them in its `cause`. */
export function contributingOpIds(change: GraphRevisionChange): string[] {
  const combined = (change.cause as { opIds?: string[] } | null | undefined)?.opIds;
  return combined ?? (change.opId ? [change.opId] : []);
}

/** The operations behind a row's `status` / `stopNote` change, which a frontier entry shows. */
export function statusOpIds(change: GraphRevisionChange): string[] {
  const combined = (change.cause as { statusOpIds?: string[] } | null | undefined)?.statusOpIds;
  if (combined) return combined;
  const before = change.before as Partial<ExplorationNode> | null;
  const after = change.after as Partial<ExplorationNode> | null;
  const wrote = before && after && (before.status !== after.status || before.stopNote !== after.stopNote);
  return wrote ? contributingOpIds(change) : [];
}

export function coalesceChanges(changes: readonly GraphRevisionChange[]): GraphRevisionChange[] {
  const byEntity = new Map<string, GraphRevisionChange>();
  for (const change of changes) {
    const key = `${change.entityType}:${change.entityId}`;
    const first = byEntity.get(key);
    if (!first) {
      byEntity.set(key, change);
      continue;
    }
    const gone = change.changeKind === "deleted" || change.changeKind === "merged";
    const opIds = [...new Set([...contributingOpIds(first), ...contributingOpIds(change)])];
    const byStatus = change.entityType === "node" ? [...new Set([...statusOpIds(first), ...statusOpIds(change)])] : [];
    const own = change.cause ?? first.cause;
    const cause = opIds.length > 1
      ? { ...(own as object | undefined), opIds, ...(byStatus.length ? { statusOpIds: byStatus } : {}) }
      : own;
    byEntity.set(key, {
      ...change,
      id: first.id,
      before: first.before,
      changeKind: gone ? change.changeKind : first.before == null ? "created" : "updated",
      ...(cause === undefined ? {} : { cause }),
    });
  }
  return [...byEntity.values()]
    .filter((c) => !(c.before == null && (c.after == null || c.changeKind === "merged")))
    .map((c, ord) => ({ ...c, ord }));
}

export function reconstructAnchorsFromChanges(changes: readonly GraphRevisionChange[]): NodeSourceAnchor[] {
  const anchors = new Map<string, NodeSourceAnchor>();
  for (const c of changes) {
    if (c.entityType !== "anchor") continue;
    if (c.changeKind === "deleted" || c.after == null) anchors.delete(c.entityId);
    else anchors.set(c.entityId, c.after as NodeSourceAnchor);
  }
  return [...anchors.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Frontiers come only from `frontier` rows, so replay does not depend on row order within a revision. */
export function reconstructGraphFromChanges(changes: readonly GraphRevisionChange[]): Graph {
  const nodes = new Map<string, ExplorationNode>();
  const edges = new Map<string, ExplorationEdge>();
  const frontiers = new Map<string, FrontierState>();

  for (const c of changes) {
    if (c.entityType === "node") {
      if (c.changeKind === "deleted" || c.changeKind === "merged" || c.after == null) {
        nodes.delete(c.entityId);
      } else {
        nodes.set(c.entityId, c.after as ExplorationNode);
      }
    } else if (c.entityType === "edge") {
      if (c.changeKind === "deleted" || c.after == null) {
        edges.delete(c.entityId);
      } else {
        edges.set(c.entityId, c.after as ExplorationEdge);
      }
    } else if (c.entityType === "frontier") {
      if (c.changeKind === "deleted" || c.after == null) {
        frontiers.delete(c.entityId);
      } else {
        frontiers.set(c.entityId, c.after as FrontierState);
      }
    }
  }

  const nodeList = [...nodes.values()]
    .map((n) => ({ ...n, frontier: frontiers.get(n.id) ?? null }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const edgeList = [...edges.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return { nodes: nodeList, edges: edgeList };
}

export type { ComputeDiffOptions } from "./canonicalDiff";
export { computeGraphDiff, summarizeEntries, projectDiff, resolveRevisionAt, resolveTimeRange, changeIdFor, monotonicTimestamp, composeCommitted } from "./canonicalDiff";
