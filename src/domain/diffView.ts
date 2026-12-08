import type { ComparisonView } from "./comparisonView";
import type {
  DiffEntry,
  EdgeLocator,
  ExplorationEdge,
  ExplorationNode,
  FrontierTransitionKind,
  Graph,
  Locator,
  NodeLocator,
  NodeRef,
} from "./types";

export type LayerName = "accepted" | "pending" | "original" | "segment";
export type DiffMode = "before" | "diff" | "after";
export type EntityStatus = "unchanged" | "added" | "changed" | "removed" | "merged-away" | "frontier-transition";

export interface LayeredChange {
  change: DiffEntry;
  layer: LayerName;
  /** Not accepted knowledge: pending review or the original proposal. */
  draft: boolean;
}

export const CHANGE_TYPES = [
  "node-added",
  "node-changed",
  "node-removed",
  "node-merged",
  "link-added",
  "edge-added",
  "edge-changed",
  "edge-removed",
  "frontier-opened",
  "frontier-reopened",
  "frontier-resolved",
  "frontier-changed",
  "source-added",
  "source-changed",
  "source-removed",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export const CHANGE_TYPE_META: Record<ChangeType, { glyph: string; label: string; plural: string }> = {
  "node-added": { glyph: "+", label: "Added", plural: "nodes added" },
  "node-changed": { glyph: "Δ", label: "Changed", plural: "nodes changed" },
  "node-removed": { glyph: "−", label: "Removed", plural: "nodes removed" },
  "node-merged": { glyph: "⇢", label: "Merged", plural: "nodes merged" },
  "link-added": { glyph: "+", label: "New link", plural: "new links between existing nodes" },
  "edge-added": { glyph: "+", label: "New relation", plural: "relations added" },
  "edge-changed": { glyph: "Δ", label: "Relation changed", plural: "relations changed" },
  "edge-removed": { glyph: "−", label: "Relation removed", plural: "relations removed" },
  "frontier-opened": { glyph: "◎", label: "Opened", plural: "frontiers opened" },
  "frontier-reopened": { glyph: "◎", label: "Reopened", plural: "frontiers reopened" },
  "frontier-resolved": { glyph: "◎", label: "Resolved", plural: "frontiers resolved" },
  "frontier-changed": { glyph: "◎", label: "Frontier changed", plural: "frontiers changed" },
  "source-added": { glyph: "❝", label: "Source added", plural: "sources attached" },
  "source-changed": { glyph: "❝", label: "Source moved", plural: "sources moved" },
  "source-removed": { glyph: "❝", label: "Source removed", plural: "sources removed" },
};

const SINGULAR: Record<ChangeType, string> = {
  "node-added": "node added",
  "node-changed": "node changed",
  "node-removed": "node removed",
  "node-merged": "node merged",
  "link-added": "new link between existing nodes",
  "edge-added": "relation added",
  "edge-changed": "relation changed",
  "edge-removed": "relation removed",
  "frontier-opened": "frontier opened",
  "frontier-reopened": "frontier reopened",
  "frontier-resolved": "frontier resolved",
  "frontier-changed": "frontier changed",
  "source-added": "source attached",
  "source-changed": "source moved",
  "source-removed": "source removed",
};

export function changeTypeOf(change: DiffEntry): ChangeType {
  if (change.entityType === "node") {
    return change.kind === "added" ? "node-added" : change.kind === "removed" ? "node-removed" : change.kind === "merged" ? "node-merged" : "node-changed";
  }
  if (change.entityType === "edge") {
    if (change.kind === "added") return change.facets.betweenExisting ? "link-added" : "edge-added";
    return change.kind === "removed" ? "edge-removed" : "edge-changed";
  }
  if (change.entityType === "frontier") {
    const transition: FrontierTransitionKind =
      change.facets.frontierTransition ?? (change.kind === "added" ? "opened" : change.kind === "removed" ? "resolved" : "changed");
    return `frontier-${transition}`;
  }
  return change.kind === "added" ? "source-added" : change.kind === "removed" ? "source-removed" : "source-changed";
}

/** Readable per-type counts over unique changeIds; zero-count types are omitted. */
export function summaryLines(changes: readonly LayeredChange[]): Array<{ type: ChangeType; count: number; text: string }> {
  const ids = new Map<ChangeType, Set<string>>();
  for (const { change } of changes) {
    const type = changeTypeOf(change);
    const set = ids.get(type) ?? new Set<string>();
    set.add(change.changeId);
    ids.set(type, set);
  }
  return CHANGE_TYPES.flatMap((type) => {
    const count = ids.get(type)?.size ?? 0;
    return count ? [{ type, count, text: `${count} ${count === 1 ? SINGULAR[type] : CHANGE_TYPE_META[type].plural}` }] : [];
  });
}

export function viewChanges(view: ComparisonView): LayeredChange[] {
  const tag = (layer: LayerName, entries: DiffEntry[] | undefined, draft: boolean) =>
    (entries ?? []).map((change) => ({ change, layer, draft }));
  if (view.layers.original) return tag("original", view.layers.original.entries, true);
  if (view.layers.segment) return tag("segment", view.layers.segment.entries, false);
  return [...tag("accepted", view.layers.accepted.entries, false), ...tag("pending", view.layers.pending?.entries, true)];
}

function isEdgeLocator(locator: Locator | null): locator is EdgeLocator {
  return Boolean(locator && "edgeId" in locator);
}

function isNodeLocator(locator: Locator | null): locator is NodeLocator {
  return Boolean(locator && "context" in locator);
}

/** The canvas entity a change is drawn on. Frontier and source changes belong to their node. */
export function targetOf(change: DiffEntry): { kind: "node" | "edge"; id: string } | null {
  if (change.entityType === "node" || change.entityType === "frontier") return { kind: "node", id: change.entityId };
  if (change.entityType === "edge") return { kind: "edge", id: change.entityId };
  const locator = change.after ?? change.before;
  return locator && "nodeId" in locator ? { kind: "node", id: locator.nodeId } : null;
}

export interface EntityState {
  status: EntityStatus;
  draft: boolean;
  changes: LayeredChange[];
  /** Removed or merged away: comparison-only and read-only. */
  ghost: boolean;
  /** Present before but not after, without a change of this comparison saying so. */
  historicalOnly: boolean;
  /** Rebuilt from a historical locator because neither snapshot holds it. */
  stub: boolean;
  mergedInto?: string;
  /** Revisions of other inputs or manual edits that also wrote this entity. */
  alsoChangedSeqs: number[];
}

export interface DiffViewModel {
  union: Graph;
  nodeState: Map<string, EntityState>;
  edgeState: Map<string, EntityState>;
  changes: LayeredChange[];
  /** changeId -> node ids that locate it on the map. */
  locations: Map<string, string[]>;
}

function emptyState(): EntityState {
  return { status: "unchanged", draft: false, changes: [], ghost: false, historicalOnly: false, stub: false, alsoChangedSeqs: [] };
}

function stubNode(id: string, from: NodeLocator | NodeRef | null): ExplorationNode {
  const locator = from && "context" in from ? from : null;
  return {
    id,
    proposalId: null,
    type: locator?.type ?? "question",
    title: from?.title ?? id,
    body: "",
    status: locator?.status ?? "open",
    stopNote: null,
    confidence: null,
    domain: from?.domain ?? "",
    sourceRefs: [],
    claimAttribution: locator?.claimAttribution ?? { origin: "unknown", speaker: null, evidence: null },
    x: from?.position?.x ?? null,
    y: from?.position?.y ?? null,
    pinned: false,
    createdAt: "",
    updatedAt: "",
    frontier: null,
    authorship: "human",
    provenance: locator?.provenance ?? { generationType: "human" },
    approvedByHuman: false,
    approvedAt: null,
  };
}

function stubEdge(id: string, locator: EdgeLocator): ExplorationEdge {
  return {
    id,
    proposalId: null,
    sourceId: locator.source.nodeId,
    targetId: locator.target.nodeId,
    type: locator.type,
    createdAt: "",
    authorship: locator.attribution.authorship,
    provenance: locator.attribution.provenance,
    approvedByHuman: false,
    approvedAt: null,
  };
}

/** The merge survivor, from the entry or from the change row that merged it. */
export function mergedIntoOf(change: DiffEntry): string | undefined {
  if (change.mergedInto) return change.mergedInto;
  for (const transition of [...change.transitions].reverse()) {
    const cause = transition.cause as { mergedInto?: unknown } | null;
    if (change.kind === "merged" && typeof cause?.mergedInto === "string") return cause.mergedInto;
  }
  return undefined;
}

const STATUS_RANK: Record<EntityStatus, number> = {
  unchanged: 0,
  "frontier-transition": 1,
  changed: 2,
  added: 3,
  removed: 4,
  "merged-away": 5,
};

function statusFor(change: DiffEntry): EntityStatus {
  if (change.entityType === "frontier") return "frontier-transition";
  if (change.entityType === "anchor") return "changed";
  return change.kind === "merged" ? "merged-away" : change.kind;
}

/**
 * Union of the two snapshots, annotated only by the comparison's own entries.
 * Snapshot differences without an entry stay as unannotated context.
 */
export function buildDiffView(view: ComparisonView): DiffViewModel {
  const nodes = new Map(view.before.nodes.map((n) => [n.id, n]));
  const edges = new Map(view.before.edges.map((e) => [e.id, e]));
  for (const node of view.after.nodes) nodes.set(node.id, node);
  for (const edge of view.after.edges) edges.set(edge.id, edge);
  const afterNodes = new Set(view.after.nodes.map((n) => n.id));
  const afterEdges = new Set(view.after.edges.map((e) => e.id));

  const changes = viewChanges(view);
  const stubbedNodes = new Set<string>();
  const stubbedEdges = new Set<string>();
  const ensureNode = (id: string, from: NodeLocator | NodeRef | null) => {
    if (nodes.has(id)) return;
    nodes.set(id, stubNode(id, from));
    stubbedNodes.add(id);
  };

  for (const { change } of changes) {
    const locator = change.before ?? change.after;
    if (change.entityType === "node") ensureNode(change.entityId, isNodeLocator(locator) ? locator : null);
    if (change.entityType === "edge" && isEdgeLocator(locator)) {
      ensureNode(locator.source.nodeId, locator.source);
      ensureNode(locator.target.nodeId, locator.target);
      if (!edges.has(change.entityId)) {
        edges.set(change.entityId, stubEdge(change.entityId, locator));
        stubbedEdges.add(change.entityId);
      }
    }
  }

  const nodeState = new Map<string, EntityState>([...nodes.keys()].map((id) => [id, emptyState()]));
  const edgeState = new Map<string, EntityState>([...edges.keys()].map((id) => [id, emptyState()]));
  const locations = new Map<string, string[]>();

  for (const item of changes) {
    const { change } = item;
    const target = targetOf(change);
    const state = target ? (target.kind === "node" ? nodeState : edgeState).get(target.id) : undefined;
    if (state) {
      state.changes.push(item);
      state.draft ||= item.draft;
      const status = statusFor(change);
      if (STATUS_RANK[status] > STATUS_RANK[state.status]) state.status = status;
      const survivor = mergedIntoOf(change);
      if (survivor) state.mergedInto = survivor;
      for (const write of [...(change.interleavedChanges ?? []), ...(change.supersededBy ?? [])]) {
        if (!state.alsoChangedSeqs.includes(write.seq)) state.alsoChangedSeqs.push(write.seq);
      }
    }
    if (change.entityType === "edge") {
      const edge = edges.get(change.entityId);
      locations.set(change.changeId, edge ? [edge.sourceId, edge.targetId] : []);
    } else {
      locations.set(change.changeId, target && nodes.has(target.id) ? [target.id] : []);
    }
  }

  for (const [id, state] of nodeState) {
    state.stub = stubbedNodes.has(id);
    if (afterNodes.has(id)) continue;
    const removed = state.status === "removed" || state.status === "merged-away";
    state.ghost = removed;
    state.historicalOnly = !removed;
  }
  for (const [id, state] of edgeState) {
    state.stub = stubbedEdges.has(id);
    if (afterEdges.has(id)) continue;
    state.ghost = state.status === "removed";
    state.historicalOnly = !state.ghost;
  }

  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  return {
    union: {
      nodes: [...nodes.values()].sort(byId),
      edges: [...edges.values()].filter((e) => nodes.has(e.sourceId) && nodes.has(e.targetId)).sort(byId),
    },
    nodeState,
    edgeState,
    changes,
    locations,
  };
}

/** Before and After are the real snapshots; Diff is the annotated union. */
export function modeGraph(view: ComparisonView, model: DiffViewModel, mode: DiffMode): Graph {
  if (mode === "before") return view.before;
  if (mode === "after") return view.after;
  return model.union;
}
