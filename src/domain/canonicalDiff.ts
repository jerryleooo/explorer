import {
  deepEqual,
  edgeKnowledge,
  emptyDiffSummary,
  frontierKnowledge,
  nodeAttributionMeta,
  nodeKnowledge,
  edgeAttributionMeta, contributingOpIds, statusOpIds } from "./diff";
import type {
  AnchorLocator,
  AnchorRef,
  BlockedOp,
  ClaimAttribution,
  CommittedDiff,
  CommittedField,
  DiffEntry,
  DiffFacets,
  DiffKind,
  DiffPage,
  DiffSummary,
  DiffTransition,
  DraftRef,
  EdgeLocator,
  ExplorationEdge,
  ExplorationNode,
  FieldDiff,
  FrontierLocator,
  FrontierState,
  FrontierTransitionKind,
  Graph,
  GraphDiff,
  GraphRevisionChange,
  LocatorContext,
  MergeHop,
  MergeTerminal,
  NodeLocator,
  NodeRef,
  NodeSourceAnchor,
  NodeStatus,
  PositionHint,
  RevisionRef,
} from "./types";

export interface ComputeDiffOptions {
  from: RevisionRef;
  to: RevisionRef | DraftRef;
  label: string;
  stateAtFrom: Graph;
  changes: readonly GraphRevisionChange[];
  anchorsAtFrom?: readonly NodeSourceAnchor[];
  fromRef?: string;
  toRef?: string;
  omitLiveFields?: boolean;
  headNodeIds?: ReadonlySet<string>;
  history?: SnapshotHistory;
  blocked?: BlockedOp[];
}

/** Facts about the rows at or before `from` that the reconstructed state cannot carry. */
export interface SnapshotHistory {
  /** Revision of the latest node row, i.e. when its position was captured. */
  nodeSeqs: ReadonlyMap<string, number>;
  /** Nodes whose latest frontier row cleared it. */
  clearedFrontiers: ReadonlySet<string>;
}

export function snapshotHistory(changes: readonly GraphRevisionChange[]): SnapshotHistory {
  const nodeSeqs = new Map<string, number>();
  const clearedFrontiers = new Set<string>();
  for (const change of changes) {
    if (change.entityType === "node") nodeSeqs.set(change.entityId, seqOf(change));
    if (change.entityType !== "frontier") continue;
    if (change.changeKind === "deleted" || change.after == null) clearedFrontiers.add(change.entityId);
    else clearedFrontiers.delete(change.entityId);
  }
  return { nodeSeqs, clearedFrontiers };
}

function splitKey(key: string): [GraphRevisionChange["entityType"], string] {
  const at = key.indexOf(":");
  return [key.slice(0, at) as GraphRevisionChange["entityType"], key.slice(at + 1)];
}

const CONTEXT_LIMIT = 20;

export function changeRef(side: RevisionRef | DraftRef, role: "from" | "to"): string {
  if (side.kind === "revision") return `r${side.seq}`;
  if (role === "from") return `r${side.headSeq}`;
  if (side.part === "proposed") return `d${side.proposalId}.original`;
  return `d${side.proposalId}.${side.reviewLogSeq ?? 0}`;
}

export function changeIdFor(entityType: string, entityId: string, fromRef: string, toRef: string): string {
  return `${entityType}:${entityId}@${fromRef}..${toRef}`;
}

function seqOf(change: GraphRevisionChange): number {
  return change.revisionSeq ?? 0;
}

function isNode(value: unknown): value is ExplorationNode {
  return Boolean(value && typeof value === "object" && "title" in value && "type" in value && "domain" in value);
}

function isEdge(value: unknown): value is ExplorationEdge {
  return Boolean(value && typeof value === "object" && "sourceId" in value && "targetId" in value && "type" in value);
}

function isFrontier(value: unknown): value is FrontierState {
  return Boolean(value && typeof value === "object" && ("potential" in value || "nextAction" in value || "uncertainty" in value));
}

function isAnchor(value: unknown): value is NodeSourceAnchor {
  return Boolean(value && typeof value === "object" && "nodeId" in value && "sourceId" in value && "claimAttribution" in value);
}

function mergedIntoOf(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("mergedInto" in value)) return null;
  const id = (value as { mergedInto?: unknown }).mergedInto;
  return typeof id === "string" && id ? id : null;
}

function causeOf(change: GraphRevisionChange): unknown {
  if (change.cause != null) return change.cause;
  const mergedInto = mergedIntoOf(change.after);
  return mergedInto ? { mergedInto } : null;
}

function positionOf(node: { x?: number | null; y?: number | null } | null | undefined, capturedAtSeq: number): PositionHint | null {
  if (!node || typeof node.x !== "number" || typeof node.y !== "number") return null;
  return { x: node.x, y: node.y, capturedAtSeq };
}

function contextFor(nodeId: string, edges: readonly ExplorationEdge[]): LocatorContext {
  // Sorted: the edge list comes in storage order, which a restored workspace does not share with its source, and a
  // locator must not depend on it.
  const sorted = (ids: string[]) => ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parents = sorted(edges.filter((e) => e.targetId === nodeId).map((e) => e.sourceId));
  const children = sorted(edges.filter((e) => e.sourceId === nodeId).map((e) => e.targetId));
  const incident = sorted(edges.filter((e) => e.sourceId === nodeId || e.targetId === nodeId).map((e) => e.id));
  return {
    parentIds: parents.slice(0, CONTEXT_LIMIT),
    childIds: children.slice(0, CONTEXT_LIMIT),
    incidentEdgeIds: incident.slice(0, CONTEXT_LIMIT),
    parentCount: parents.length,
    childCount: children.length,
    incidentEdgeCount: incident.length,
  };
}

function anchorRefs(nodeId: string, anchors: readonly NodeSourceAnchor[], provenance: ExplorationNode["provenance"], claim: ClaimAttribution): AnchorRef[] {
  const primary = provenance.anchor;
  const refs: AnchorRef[] = anchors
    .filter((a) => a.nodeId === nodeId)
    .map((a) => ({
      anchorId: a.id,
      sourceId: a.sourceId,
      lineStart: a.anchor?.lineStart ?? null,
      lineEnd: a.anchor?.lineEnd ?? null,
      quote: a.anchor?.quote ?? null,
      claimAttribution: a.claimAttribution,
    }));
  if (primary && !refs.some((r) => r.quote === primary.quote && r.lineStart === primary.lineStart)) {
    refs.unshift({
      anchorId: `primary:${nodeId}`,
      sourceId: provenance.sourceId ?? "",
      lineStart: primary.lineStart,
      lineEnd: primary.lineEnd,
      quote: primary.quote,
      claimAttribution: claim,
    });
  }
  return refs;
}

interface SideState {
  nodes: Map<string, ExplorationNode>;
  edges: Map<string, ExplorationEdge>;
  anchors: NodeSourceAnchor[];
  seqs: Map<string, number>;
}

function cloneSide(graph: Graph, anchors: readonly NodeSourceAnchor[], history?: SnapshotHistory): SideState {
  return {
    nodes: new Map(graph.nodes.map((n) => [n.id, n])),
    edges: new Map(graph.edges.map((e) => [e.id, e])),
    anchors: anchors.map((a) => ({ ...a })),
    seqs: new Map(history?.nodeSeqs),
  };
}

function advance(side: SideState, changes: readonly GraphRevisionChange[], capSeq: number): SideState {
  for (const change of changes) {
    applyChange(side, change);
    if (change.entityType === "node") side.seqs.set(change.entityId, Math.min(seqOf(change), capSeq));
  }
  return side;
}

function applyChange(side: SideState, change: GraphRevisionChange): void {
  if (change.entityType === "node") {
    if (change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null || mergedIntoOf(change.after)) {
      side.nodes.delete(change.entityId);
      return;
    }
    if (isNode(change.after)) side.nodes.set(change.entityId, change.after);
    return;
  }
  if (change.entityType === "edge") {
    if (change.changeKind === "deleted" || change.after == null) {
      side.edges.delete(change.entityId);
      return;
    }
    if (isEdge(change.after)) side.edges.set(change.entityId, change.after);
    return;
  }
  if (change.entityType === "frontier") {
    const node = side.nodes.get(change.entityId);
    if (!node) return;
    side.nodes.set(change.entityId, {
      ...node,
      frontier: change.changeKind === "deleted" || change.after == null ? null : isFrontier(change.after) ? change.after : node.frontier,
    });
    return;
  }
  if (change.changeKind === "deleted" || change.after == null) {
    side.anchors = side.anchors.filter((a) => a.id !== change.entityId);
    return;
  }
  if (isAnchor(change.after)) {
    side.anchors = side.anchors.filter((a) => a.id !== change.entityId);
    side.anchors.push(change.after);
  }
}

type ExistsAtHead = (nodeId: string) => boolean | undefined;

function liveness(exists: boolean | undefined): { existsAtHead?: boolean } {
  return exists === undefined ? {} : { existsAtHead: exists };
}

function nodeRef(nodeId: string, side: SideState, seq: number, existsAtHead: ExistsAtHead): NodeRef {
  const node = side.nodes.get(nodeId);
  return {
    nodeId,
    title: node?.title ?? nodeId,
    domain: node?.domain ?? "",
    position: positionOf(node, side.seqs.get(nodeId) ?? seq),
    ...liveness(existsAtHead(nodeId)),
  };
}

function nodeLocator(node: ExplorationNode, side: SideState, seq: number, existsAtHead: ExistsAtHead): NodeLocator {
  return {
    nodeId: node.id,
    type: node.type,
    title: node.title,
    domain: node.domain,
    status: node.status,
    hasFrontier: node.frontier != null,
    claimAttribution: node.claimAttribution,
    provenance: node.provenance,
    anchors: anchorRefs(node.id, side.anchors, node.provenance, node.claimAttribution),
    context: contextFor(node.id, [...side.edges.values()]),
    position: positionOf(node, side.seqs.get(node.id) ?? seq),
    ...liveness(existsAtHead(node.id)),
  };
}

function edgeLocator(edge: ExplorationEdge, side: SideState, seq: number, existsAtHead: ExistsAtHead): EdgeLocator {
  return {
    edgeId: edge.id,
    type: edge.type,
    attribution: edgeAttributionMeta(edge),
    source: nodeRef(edge.sourceId, side, seq, existsAtHead),
    target: nodeRef(edge.targetId, side, seq, existsAtHead),
  };
}

function anchorLocator(anchor: NodeSourceAnchor, side: SideState): AnchorLocator {
  return {
    anchorId: anchor.id,
    nodeId: anchor.nodeId,
    domain: side.nodes.get(anchor.nodeId)?.domain ?? "",
    sourceId: anchor.sourceId,
    lineStart: anchor.anchor?.lineStart ?? null,
    lineEnd: anchor.anchor?.lineEnd ?? null,
    quote: anchor.anchor?.quote ?? null,
    claimAttribution: anchor.claimAttribution,
  };
}

function frontierLocator(node: ExplorationNode, frontier: FrontierState | null): FrontierLocator {
  return { nodeId: node.id, domain: node.domain, frontier: frontierKnowledge(frontier), status: node.status };
}

function anchorKnowledge(anchor: NodeSourceAnchor) {
  return {
    nodeId: anchor.nodeId,
    sourceId: anchor.sourceId,
    lineStart: anchor.anchor?.lineStart ?? null,
    lineEnd: anchor.anchor?.lineEnd ?? null,
    quote: anchor.anchor?.quote ?? null,
    claimAttribution: anchor.claimAttribution,
  };
}

function differingKeys<T extends object>(a: T, b: T): FieldDiff[] {
  return (Object.keys(a) as (keyof T & string)[])
    .filter((k) => !deepEqual(a[k], b[k]))
    .map((k) => ({ field: k, before: a[k], after: b[k] }));
}

function fieldsFrom(before: unknown, after: unknown): FieldDiff[] {
  if (isNode(before) && isNode(after)) {
    const fields = differingKeys(nodeKnowledge(before), nodeKnowledge(after));
    const anchorBefore = before.provenance.anchor ?? null;
    const anchorAfter = after.provenance.anchor ?? null;
    if (!deepEqual(anchorBefore, anchorAfter)) fields.push({ field: "primaryAnchor", before: anchorBefore, after: anchorAfter });
    return fields;
  }
  if (isEdge(before) && isEdge(after)) return differingKeys(edgeKnowledge(before), edgeKnowledge(after));
  if (isAnchor(before) && isAnchor(after)) return differingKeys(anchorKnowledge(before), anchorKnowledge(after));
  if ((before == null || isFrontier(before)) && (after == null || isFrontier(after))) {
    const a = frontierKnowledge(isFrontier(before) ? before : null);
    const b = frontierKnowledge(isFrontier(after) ? after : null);
    if (deepEqual(a, b)) return [];
    return [{ field: "frontier", before: a, after: b }];
  }
  return [];
}

function classifyFrontier(
  statusBefore: NodeStatus | null,
  statusAfter: NodeStatus | null,
  before: FrontierState | null,
  after: FrontierState | null,
  wasCleared: boolean,
): FrontierTransitionKind | null {
  if (statusBefore && statusBefore !== "open" && statusAfter === "open") return "reopened";
  if (statusBefore === "open" && statusAfter && statusAfter !== "open") return "resolved";
  if (before && !after) return "resolved";
  // A frontier on a node that did not exist at `from` is part of adding the node.
  if (!before && after) return statusBefore === null ? null : wasCleared ? "reopened" : "opened";
  if (before && after && !deepEqual(frontierKnowledge(before), frontierKnowledge(after))) return "changed";
  return null;
}

function transitionsOf(list: readonly GraphRevisionChange[]): DiffTransition[] {
  return list.map((c) => ({
    seq: seqOf(c),
    revisionChangeId: c.id,
    changeKind: c.changeKind,
    cause: causeOf(c),
  }));
}

function opIdsOf(list: readonly GraphRevisionChange[]): string[] {
  return [...new Set(list.flatMap(contributingOpIds))];
}

function groupChanges(changes: readonly GraphRevisionChange[]): Map<string, GraphRevisionChange[]> {
  const groups = new Map<string, GraphRevisionChange[]>();
  for (const change of changes) {
    const key = `${change.entityType}:${change.entityId}`;
    const list = groups.get(key);
    if (list) list.push(change);
    else groups.set(key, [change]);
  }
  return groups;
}

interface Built {
  entry: DiffEntry;
  nodeBefore: ExplorationNode | null;
  nodeAfter: ExplorationNode | null;
}

function finishDiff(diff: Omit<GraphDiff, "summary" | "totalSummary" | "page"> & { page?: DiffPage; summary?: DiffSummary }): GraphDiff {
  const totalSummary = diff.summary ?? summarizeEntries(diff.entries);
  const page = diff.page ?? { limit: diff.entries.length, nextCursor: null, total: diff.entries.length };
  return { ...diff, summary: totalSummary, totalSummary, page };
}

export function summarizeEntries(entries: readonly DiffEntry[]): DiffSummary {
  const summary = emptyDiffSummary();
  for (const entry of entries) {
    if (entry.entityType === "node" && entry.kind === "added") summary.nodesAdded++;
    if (entry.entityType === "node" && entry.kind === "changed") summary.nodesChanged++;
    if (entry.entityType === "node" && entry.kind === "removed") summary.nodesRemoved++;
    if (entry.entityType === "node" && entry.kind === "merged") summary.nodesMerged++;
    if (entry.facets.movedDomain) summary.nodesMovedDomain++;
    if (entry.entityType === "edge" && entry.kind === "added") {
      summary.edgesAdded++;
      if (entry.facets.betweenExisting) summary.linksBetweenExisting++;
    }
    if (entry.entityType === "edge" && entry.kind === "changed") summary.edgesChanged++;
    if (entry.entityType === "edge" && entry.kind === "removed") summary.edgesRemoved++;
    if (entry.entityType === "anchor" && entry.kind === "added") summary.anchorsAdded++;
    if (entry.entityType === "anchor" && entry.kind === "removed") summary.anchorsRemoved++;
    const transition = entry.facets.frontierTransition;
    if (transition === "opened") summary.frontierOpened++;
    if (transition === "reopened") summary.frontierReopened++;
    if (transition === "resolved") summary.frontierResolved++;
    if (transition === "changed") summary.frontierChanged++;
  }
  summary.sourcesAttached = summary.anchorsAdded;
  return summary;
}

export function computeGraphDiff(opts: ComputeDiffOptions): GraphDiff {
  const fromRef = opts.fromRef ?? changeRef(opts.from, "from");
  const toRef = opts.toRef ?? changeRef(opts.to, "to");
  const toSeq = opts.to.kind === "revision" ? opts.to.seq : opts.to.headSeq;
  const fromSide = cloneSide(opts.stateAtFrom, opts.anchorsAtFrom ?? [], opts.history);
  const ordered = [...opts.changes].sort((a, b) => seqOf(a) - seqOf(b) || a.ord - b.ord);
  const toSide = advance(cloneSide(opts.stateAtFrom, opts.anchorsAtFrom ?? [], opts.history), ordered, toSeq);
  const groups = groupChanges(ordered);
  const nodeExists: ExistsAtHead = (id) => (opts.omitLiveFields || !opts.headNodeIds ? undefined : opts.headNodeIds.has(id));
  const built: Built[] = [];
  const frontierNodeIds = new Set<string>();

  for (const [key, list] of groups) {
    const [entityType, entityId] = splitKey(key);
    if (entityType !== "frontier") continue;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const beforeF = isFrontier(first.before) ? first.before : null;
    const afterF = last.changeKind === "deleted" || last.after == null ? null : isFrontier(last.after) ? last.after : null;
    const nodeBefore = fromSide.nodes.get(entityId) ?? null;
    const nodeAfter = toSide.nodes.get(entityId) ?? null;
    const statusBefore = nodeBefore?.status ?? null;
    const statusAfter = nodeAfter?.status ?? statusBefore;
    const wasCleared = opts.history?.clearedFrontiers.has(entityId) === true || list.some((c) => c.changeKind === "deleted");
    const transition = classifyFrontier(statusBefore, statusAfter, beforeF, afterF, wasCleared);
    if (!beforeF && !afterF && !transition) continue;
    const absentFrom = !beforeF && !nodeBefore?.frontier;
    const absentTo = !afterF && !nodeAfter?.frontier;
    if (absentFrom && absentTo) continue;
    const kind: DiffKind = absentFrom ? "added" : absentTo ? "removed" : "changed";
    if (kind === "changed" && !transition && fieldsFrom(beforeF, afterF).length === 0) continue;
    frontierNodeIds.add(entityId);
    const facets: DiffFacets = transition ? { frontierTransition: transition } : {};
    built.push({
      nodeBefore,
      nodeAfter,
      entry: {
        changeId: changeIdFor("frontier", entityId, fromRef, toRef),
        entityKey: `frontier:${entityId}`,
        entityType: "frontier",
        entityId,
        kind,
        facets,
        fields: fieldsFrom(beforeF, afterF),
        before: nodeBefore ? frontierLocator(nodeBefore, beforeF ?? nodeBefore.frontier) : null,
        after: nodeAfter ? frontierLocator(nodeAfter, afterF ?? nodeAfter.frontier) : null,
        revisionChangeIds: list.map((c) => c.id),
        transitions: transitionsOf(list),
        opIds: [...new Set([...opIdsOf(list), ...(groups.get(`node:${entityId}`) ?? []).flatMap(statusOpIds)])],
        attribution: (nodeAfter ?? nodeBefore) ? nodeAttributionMeta((nodeAfter ?? nodeBefore)!) : null,
      },
    });
  }

  for (const [key, list] of groups) {
    const [entityType, entityId] = splitKey(key);
    if (entityType === "frontier") continue;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const presentFrom = entityType === "node"
      ? fromSide.nodes.has(entityId)
      : entityType === "edge"
        ? fromSide.edges.has(entityId)
        : fromSide.anchors.some((a) => a.id === entityId);
    const presentTo = entityType === "node"
      ? toSide.nodes.has(entityId)
      : entityType === "edge"
        ? toSide.edges.has(entityId)
        : toSide.anchors.some((a) => a.id === entityId);
    if (!presentFrom && !presentTo) continue;

    let kind: DiffKind;
    if (!presentFrom && presentTo) kind = "added";
    else if (presentFrom && !presentTo && last.changeKind === "merged") kind = "merged";
    else if (presentFrom && !presentTo) kind = "removed";
    else kind = "changed";

    const beforeNode = entityType === "node" ? (isNode(first.before) ? first.before : fromSide.nodes.get(entityId) ?? null) : null;
    const afterNode = entityType === "node" ? toSide.nodes.get(entityId) ?? null : null;
    let fields = entityType === "node"
      ? fieldsFrom(beforeNode, afterNode ?? (isNode(last.after) ? last.after : null))
      : entityType === "edge"
        ? fieldsFrom(isEdge(first.before) ? first.before : fromSide.edges.get(entityId), isEdge(last.after) ? last.after : toSide.edges.get(entityId))
        : fieldsFrom(fromSide.anchors.find((a) => a.id === entityId), toSide.anchors.find((a) => a.id === entityId));

    if (entityType === "node" && frontierNodeIds.has(entityId)) {
      fields = fields.filter((f) => f.field !== "status" && f.field !== "stopNote");
    }
    if (entityType === "node" && fields.length === 1 && fields[0]?.field === "sourceRefs") {
      const anchorAdded = [...groups.keys()].some((k) => k.startsWith("anchor:") && groups.get(k)!.some((c) => isAnchor(c.after) && c.after.nodeId === entityId && c.changeKind === "created"));
      if (anchorAdded) fields = [];
    }
    if (kind === "changed" && fields.length === 0) continue;

    const facets: DiffFacets = {};
    if (beforeNode && afterNode && beforeNode.domain !== afterNode.domain) {
      facets.movedDomain = { from: beforeNode.domain, to: afterNode.domain };
    }
    const beforeEdge = entityType === "edge" ? (isEdge(first.before) ? first.before : fromSide.edges.get(entityId) ?? null) : null;
    const afterEdge = entityType === "edge" ? toSide.edges.get(entityId) ?? (isEdge(last.after) ? last.after : null) : null;
    if (beforeEdge && afterEdge && (beforeEdge.sourceId !== afterEdge.sourceId || beforeEdge.targetId !== afterEdge.targetId)) {
      facets.endpointsChanged = true;
    }
    if (kind === "added" && afterEdge && fromSide.nodes.has(afterEdge.sourceId) && fromSide.nodes.has(afterEdge.targetId)) {
      facets.betweenExisting = true;
    }
    const edgeForDomain = afterEdge ?? beforeEdge;
    if (edgeForDomain) {
      const sourceDomain = (toSide.nodes.get(edgeForDomain.sourceId) ?? fromSide.nodes.get(edgeForDomain.sourceId))?.domain;
      const targetDomain = (toSide.nodes.get(edgeForDomain.targetId) ?? fromSide.nodes.get(edgeForDomain.targetId))?.domain;
      if (sourceDomain && targetDomain && sourceDomain !== targetDomain) facets.crossDomain = true;
    }

    let before: DiffEntry["before"] = null;
    let after: DiffEntry["after"] = null;
    if (entityType === "node" && beforeNode) before = nodeLocator(beforeNode, fromSide, opts.from.seq, nodeExists);
    if (entityType === "node" && afterNode) after = nodeLocator(afterNode, toSide, toSeq, nodeExists);
    if (entityType === "edge" && beforeEdge) before = edgeLocator(beforeEdge, fromSide, opts.from.seq, nodeExists);
    if (entityType === "edge" && afterEdge) after = edgeLocator(afterEdge, toSide, toSeq, nodeExists);
    if (entityType === "anchor") {
      const beforeA = fromSide.anchors.find((a) => a.id === entityId);
      const afterA = toSide.anchors.find((a) => a.id === entityId);
      if (beforeA) before = anchorLocator(beforeA, fromSide);
      if (afterA) after = anchorLocator(afterA, toSide);
    }

    built.push({
      nodeBefore: beforeNode,
      nodeAfter: afterNode,
      entry: {
        changeId: changeIdFor(entityType, entityId, fromRef, toRef),
        entityKey: `${entityType}:${entityId}`,
        entityType,
        entityId,
        kind,
        facets,
        fields,
        before,
        after,
        revisionChangeIds: list.map((c) => c.id),
        transitions: transitionsOf(list),
        opIds: opIdsOf(list),
        attribution: entityType === "node"
          ? (afterNode ?? beforeNode) ? nodeAttributionMeta((afterNode ?? beforeNode)!) : null
          : entityType === "edge"
            ? (afterEdge ?? beforeEdge) ? edgeAttributionMeta((afterEdge ?? beforeEdge)!) : null
            : null,
      },
    });
  }

  const byKey = new Map(built.map((b) => [b.entry.entityKey, b.entry]));
  for (const item of built) {
    if (item.entry.kind !== "merged" || item.entry.entityType !== "node") continue;
    // Rows of a draft are numbered as the revision they would create, one past its base.
    const chain = mergeChain(item.entry.entityId, groups, opts.to.kind === "draft" ? toSeq + 1 : toSeq);
    if (chain.length === 0) continue;
    const terminalId = chain[chain.length - 1]!.intoId;
    const terminalKey = `node:${terminalId}`;
    const terminalEntry = byKey.get(terminalKey);
    const terminalPresent = toSide.nodes.has(terminalId);
    const terminalRows = groups.get(terminalKey) ?? [];
    const removal = [...terminalRows].reverse().find((c) => c.changeKind === "deleted" || c.changeKind === "merged");
    // A removed terminal is shown as it was right before its removal.
    const terminalSide = terminalPresent || !removal
      ? toSide
      : advance(cloneSide(opts.stateAtFrom, opts.anchorsAtFrom ?? [], opts.history), ordered.filter((c) => seqOf(c) < seqOf(removal)), toSeq);
    const terminalNode = terminalSide.nodes.get(terminalId) ?? (isNode(removal?.before) ? removal.before : item.nodeBefore);
    item.entry.mergeChain = chain;
    item.entry.mergedInto = terminalId;
    if (terminalNode) {
      const terminal: MergeTerminal = {
        entityKey: terminalKey,
        presentAtTo: terminalPresent,
        removedAtSeq: terminalPresent ? null : removal ? seqOf(removal) : null,
        removedRevisionChangeId: terminalPresent ? null : removal?.id ?? null,
        entryChangeId: terminalEntry?.changeId ?? null,
        locator: nodeLocator(terminalNode, terminalSide, terminalPresent || !removal ? toSeq : seqOf(removal) - 1, nodeExists),
      };
      item.entry.mergeTerminal = terminal;
    }
    item.entry.repointedEdgeChangeIds = built
      .filter((b) => b.entry.entityType === "edge" && edgeRepointedBy(b.entry, item.entry.entityId, groups))
      .map((b) => b.entry.changeId);
    item.entry.movedAnchorChangeIds = built
      .filter((b) => b.entry.entityType === "anchor" && anchorMovedBy(b.entry, item.entry.entityId, groups))
      .map((b) => b.entry.changeId);
  }

  const entries = built.map((b) => b.entry).sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entityId.localeCompare(b.entityId));
  return finishDiff({
    from: opts.from,
    to: opts.to,
    historyComplete: opts.from.historyComplete,
    label: opts.label,
    entries,
    ...(opts.blocked ? { blocked: opts.blocked } : {}),
  });
}

function mergeChain(entityId: string, groups: Map<string, GraphRevisionChange[]>, toSeq: number): MergeHop[] {
  const chain: MergeHop[] = [];
  const seen = new Set<string>();
  let current = entityId;
  while (!seen.has(current)) {
    seen.add(current);
    const row = [...(groups.get(`node:${current}`) ?? [])].reverse().find((c) => c.changeKind === "merged" && seqOf(c) <= toSeq);
    const intoId = row ? mergedIntoOf(row.after) : null;
    if (!row || !intoId) break;
    chain.push({ fromId: current, intoId, seq: seqOf(row), revisionChangeId: row.id });
    const later = (groups.get(`node:${intoId}`) ?? []).some((c) => c.changeKind === "merged" && seqOf(c) <= toSeq && seqOf(c) >= seqOf(row));
    if (!later) break;
    current = intoId;
  }
  return chain;
}

function mergeCause(change: GraphRevisionChange): { mergedFrom?: string; mergedInto?: string } | null {
  const cause = causeOf(change);
  return cause && typeof cause === "object" ? (cause as { mergedFrom?: string; mergedInto?: string }) : null;
}

function edgeRepointedBy(entry: DiffEntry, fromId: string, groups: Map<string, GraphRevisionChange[]>): boolean {
  return (groups.get(entry.entityKey) ?? []).some((c) => {
    const cause = mergeCause(c);
    if (cause?.mergedFrom === fromId) return true;
    if (!isEdge(c.before) || (c.before.sourceId !== fromId && c.before.targetId !== fromId)) return false;
    // A row with no `after` is an edge the merge dropped as a duplicate or self-loop.
    if (!isEdge(c.after)) return Boolean(cause?.mergedInto);
    return c.after.sourceId !== c.before.sourceId || c.after.targetId !== c.before.targetId;
  });
}

function anchorMovedBy(entry: DiffEntry, fromId: string, groups: Map<string, GraphRevisionChange[]>): boolean {
  return (groups.get(entry.entityKey) ?? []).some((c) => {
    if (mergeCause(c)?.mergedFrom === fromId) return true;
    return isAnchor(c.before) && c.before.nodeId === fromId && isAnchor(c.after) && c.after.nodeId !== fromId;
  });
}

export interface DiffProjection {
  domain?: string;
  kinds?: readonly string[];
  entityTypes?: readonly string[];
  limit?: number;
  cursor?: string;
}

function domainOf(entry: DiffEntry): string[] {
  const domains: string[] = [];
  const pull = (locator: DiffEntry["before"]) => {
    if (!locator) return;
    if ("domain" in locator && typeof locator.domain === "string") domains.push(locator.domain);
    if ("source" in locator) {
      domains.push(locator.source.domain, locator.target.domain);
    }
  };
  pull(entry.before);
  pull(entry.after);
  if (entry.facets.movedDomain) domains.push(entry.facets.movedDomain.from, entry.facets.movedDomain.to);
  return domains.filter(Boolean);
}

export function projectDiff(diff: GraphDiff, query: DiffProjection = {}): GraphDiff {
  const totalSummary = diff.totalSummary ?? summarizeEntries(diff.entries);
  let matched = diff.entries;
  if (query.domain) matched = matched.filter((e) => domainOf(e).includes(query.domain!));
  if (query.kinds && query.kinds.length > 0) {
    const kinds = new Set(query.kinds);
    matched = matched.filter((e) => kinds.has(e.kind));
  }
  if (query.entityTypes && query.entityTypes.length > 0) {
    const types = new Set(query.entityTypes);
    matched = matched.filter((e) => types.has(e.entityType));
  }
  const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
  const start = query.cursor ? matched.findIndex((e) => e.entityKey === query.cursor) + 1 : 0;
  const pageStart = Math.max(start, 0);
  const pageEntries = matched.slice(pageStart, pageStart + limit);
  const last = pageEntries[pageEntries.length - 1];
  const filtered = query.domain || query.kinds?.length || query.entityTypes?.length;
  return {
    ...diff,
    summary: totalSummary,
    totalSummary,
    ...(filtered ? { filteredSummary: summarizeEntries(matched) } : {}),
    entries: pageEntries,
    page: {
      limit,
      nextCursor: last && pageStart + pageEntries.length < matched.length ? last.entityKey : null,
      total: matched.length,
    },
  };
}

export interface RevisionStamp {
  seq: number;
  createdAt: string;
  historyComplete: boolean;
}

export type TimeResolution =
  | { available: true; seq: number; createdAt: string; historyComplete: boolean }
  | { available: false; reason: "pre_migration_history"; earliestAvailable: { seq: number; createdAt: string } };

function baselineOf(revisions: readonly RevisionStamp[]): RevisionStamp | null {
  return revisions.find((r) => r.seq === 0) ?? revisions[0] ?? null;
}

function lastMatching(revisions: readonly RevisionStamp[], pred: (r: RevisionStamp) => boolean): RevisionStamp | null {
  let found: RevisionStamp | null = null;
  for (const rev of revisions) {
    if (!pred(rev)) continue;
    if (!found || rev.seq > found.seq) found = rev;
  }
  return found;
}

export function resolveRevisionAt(revisions: readonly RevisionStamp[], time: string): TimeResolution {
  const baseline = baselineOf(revisions);
  if (!baseline) return { available: false, reason: "pre_migration_history", earliestAvailable: { seq: 0, createdAt: time } };
  if (time < baseline.createdAt) {
    if (!baseline.historyComplete) {
      return { available: false, reason: "pre_migration_history", earliestAvailable: { seq: baseline.seq, createdAt: baseline.createdAt } };
    }
    return { available: true, seq: baseline.seq, createdAt: baseline.createdAt, historyComplete: true };
  }
  const hit = lastMatching(revisions, (r) => r.createdAt <= time) ?? baseline;
  return { available: true, seq: hit.seq, createdAt: hit.createdAt, historyComplete: hit.historyComplete };
}

export function resolveTimeRange(
  revisions: readonly RevisionStamp[],
  fromTime: string,
  toTime: string,
): TimeResolution & { fromSeq?: number; toSeq?: number; fromTime: string; toTime: string; rule: "half-open"; empty?: boolean } {
  const baseline = baselineOf(revisions);
  if (!baseline) {
    return { available: false, reason: "pre_migration_history", earliestAvailable: { seq: 0, createdAt: fromTime }, fromTime, toTime, rule: "half-open" };
  }
  if (fromTime < baseline.createdAt && !baseline.historyComplete) {
    return {
      available: false,
      reason: "pre_migration_history",
      earliestAvailable: { seq: baseline.seq, createdAt: baseline.createdAt },
      fromTime,
      toTime,
      rule: "half-open",
    };
  }
  const fromHit = lastMatching(revisions, (r) => r.createdAt < fromTime);
  const toHit = lastMatching(revisions, (r) => r.createdAt < toTime);
  const fromSeq = fromHit?.seq ?? baseline.seq;
  const toSeq = toHit?.seq ?? baseline.seq;
  return {
    available: true,
    seq: toSeq,
    createdAt: (toHit ?? baseline).createdAt,
    historyComplete: (fromHit ?? baseline).historyComplete,
    fromSeq,
    toSeq,
    fromTime,
    toTime,
    rule: "half-open",
    empty: fromSeq === toSeq,
  };
}

export interface CommittedSegmentInput {
  revision: RevisionRef;
  changes: GraphRevisionChange[];
  stateAtFrom: Graph;
  anchorsAtFrom?: NodeSourceAnchor[];
  history?: SnapshotHistory;
}

/** This input's own changes only; writes by other revisions are referenced, never attributed (§6.1, I11). */
export function composeCommitted(input: {
  from: RevisionRef;
  to: RevisionRef;
  label: string;
  segments: CommittedSegmentInput[];
  foreignChanges: GraphRevisionChange[];
  headNodeIds?: ReadonlySet<string>;
}): CommittedDiff {
  const segmentDiffs = input.segments.map((segment) => ({
    seq: segment.revision.seq,
    revisionId: segment.revision.revisionId,
    entries: computeGraphDiff({
      from: { ...input.from, seq: segment.revision.seq - 1 },
      to: segment.revision,
      label: `Rev ${segment.revision.seq - 1} → ${segment.revision.seq}`,
      stateAtFrom: segment.stateAtFrom,
      anchorsAtFrom: segment.anchorsAtFrom,
      history: segment.history,
      headNodeIds: input.headNodeIds,
      changes: segment.changes,
    }).entries,
  }));
  const segmentOf = new Map(input.segments.map((s) => [s.revision.revisionId, s]));
  const byEntity = groupChanges(input.segments.flatMap((s) => s.changes));
  const nodeExists: ExistsAtHead = (id) => input.headNodeIds?.has(id);
  const frontierIds = new Set<string>();
  const entries: DiffEntry[] = [];

  // Frontier entries first: they own the status change of their node.
  const ordered = [...byEntity].sort(([a], [b]) => Number(b.startsWith("frontier:")) - Number(a.startsWith("frontier:")));
  for (const [key, rows] of ordered) {
    const [entityType, entityId] = splitKey(key);
    const first = rows[0]!;
    const last = rows[rows.length - 1]!;
    const removes = last.changeKind === "deleted" || last.changeKind === "merged";
    if (first.changeKind === "created" && removes) continue;
    const kind: DiffKind = first.changeKind === "created"
      ? "added"
      : last.changeKind === "merged" ? "merged" : removes ? "removed" : "changed";

    let fields = kind === "changed" ? composedFields(rows) : [];
    if (entityType === "node" && frontierIds.has(entityId)) fields = fields.filter((f) => f.field !== "status" && f.field !== "stopNote");
    if (entityType === "node" && fields.length === 1 && fields[0]?.field === "sourceRefs") {
      const attached = [...byEntity.values()].some((list) => list.some((c) => c.changeKind === "created" && isAnchor(c.after) && c.after.nodeId === entityId));
      if (attached) fields = [];
    }

    const start = segmentOf.get(first.revisionId)!;
    const end = segmentOf.get(last.revisionId)!;
    const beforeSide = cloneSide(start.stateAtFrom, start.anchorsAtFrom ?? [], start.history);
    const endSide = advance(cloneSide(end.stateAtFrom, end.anchorsAtFrom ?? [], end.history), end.changes, end.revision.seq);
    const attributed = removes ? null : attributedState(rows);
    const nodeBefore = beforeSide.nodes.get(entityId) ?? null;
    const ownNodeRows = byEntity.get(`node:${entityId}`) ?? [];
    const statusWrite = [...ownNodeRows].reverse().find((c) => fieldsFrom(c.before, c.after).some((f) => f.field === "status"));
    const facets: DiffFacets = {};
    let before: DiffEntry["before"] = null;
    let after: DiffEntry["after"] = null;
    let attribution: DiffEntry["attribution"] = null;

    if (entityType === "node") {
      if (nodeBefore) before = nodeLocator(nodeBefore, beforeSide, first.revisionSeq! - 1, nodeExists);
      const frontierRow = byEntity.get(`frontier:${entityId}`)?.at(-1);
      const node = isNode(attributed)
        ? { ...attributed, frontier: frontierRow ? (isFrontier(frontierRow.after) ? frontierRow.after : null) : nodeBefore?.frontier ?? attributed.frontier }
        : null;
      if (node) {
        endSide.nodes.set(entityId, node);
        after = { ...nodeLocator(node, endSide, end.revision.seq, nodeExists), attributed: true };
      }
      const moved = fields.find((f) => f.field === "domain" && f.composed);
      if (moved) facets.movedDomain = { from: moved.before as string, to: moved.after as string };
      const subject = node ?? nodeBefore;
      if (subject) attribution = nodeAttributionMeta(subject);
    } else if (entityType === "edge") {
      const edgeBefore = beforeSide.edges.get(entityId) ?? null;
      const edge = isEdge(attributed) ? attributed : null;
      if (edgeBefore) before = edgeLocator(edgeBefore, beforeSide, first.revisionSeq! - 1, nodeExists);
      if (edge) after = { ...edgeLocator(edge, endSide, end.revision.seq, nodeExists), attributed: true };
      if (fields.some((f) => f.field === "sourceId" || f.field === "targetId")) facets.endpointsChanged = true;
      if (kind === "added" && edge && beforeSide.nodes.has(edge.sourceId) && beforeSide.nodes.has(edge.targetId)) facets.betweenExisting = true;
      const subject = edge ?? edgeBefore;
      if (subject) {
        const domains = [subject.sourceId, subject.targetId].map((id) => (endSide.nodes.get(id) ?? beforeSide.nodes.get(id))?.domain);
        if (domains[0] && domains[1] && domains[0] !== domains[1]) facets.crossDomain = true;
        attribution = edgeAttributionMeta(subject);
      }
    } else if (entityType === "anchor") {
      const anchorBefore = beforeSide.anchors.find((a) => a.id === entityId);
      if (anchorBefore) before = anchorLocator(anchorBefore, beforeSide);
      if (isAnchor(attributed)) after = { ...anchorLocator(attributed, endSide), attributed: true };
    } else {
      const frontierBefore = nodeBefore?.frontier ?? null;
      const frontierAfter = isFrontier(attributed) ? attributed : null;
      const node = endSide.nodes.get(entityId) ?? nodeBefore;
      const statusAfter = statusWrite && isNode(statusWrite.after) ? statusWrite.after.status : nodeBefore?.status ?? node?.status ?? null;
      if (nodeBefore) before = frontierLocator(nodeBefore, frontierBefore);
      if (node && statusAfter) after = { ...frontierLocator({ ...node, status: statusAfter }, frontierAfter), attributed: true };
      const wasCleared = start.history?.clearedFrontiers.has(entityId) === true || rows.some((c) => c.changeKind === "deleted");
      const transition = classifyFrontier(nodeBefore?.status ?? null, statusAfter, frontierBefore, frontierAfter, wasCleared);
      if (transition) facets.frontierTransition = transition;
      if (node) attribution = nodeAttributionMeta(node);
      frontierIds.add(entityId);
    }
    if (kind === "changed" && fields.length === 0 && !(entityType === "frontier" && facets.frontierTransition)) continue;

    const refs = (list: GraphRevisionChange[]) =>
      list.map((row) => ({ seq: seqOf(row), revisionChangeId: row.id, fields: fieldsFrom(row.before, row.after).map((f) => f.field) }));
    const related = input.foreignChanges.filter((row) => row.entityType === entityType && row.entityId === entityId);
    const between = related.filter((row) => seqOf(row) > seqOf(first) && seqOf(row) < seqOf(last));
    const later = related.filter((row) => seqOf(row) > seqOf(last));
    entries.push({
      changeId: changeIdFor(entityType, entityId, `r${seqOf(first) - 1}`, `r${seqOf(last)}`),
      entityKey: key,
      entityType,
      entityId,
      kind,
      facets,
      fields,
      before,
      after,
      revisionChangeIds: rows.map((r) => r.id),
      transitions: transitionsOf(rows),
      opIds: entityType === "frontier" ? [...new Set([...opIdsOf(rows), ...ownNodeRows.flatMap(statusOpIds)])] : opIdsOf(rows),
      attribution,
      ...(between.length ? { interleavedChanges: refs(between) } : {}),
      ...(later.length ? { supersededBy: refs(later) } : {}),
    });
  }

  // Merge mapping comes from the merging revision, re-pointed at the composed change ids.
  const idByKey = new Map(entries.map((e) => [e.entityKey, e.changeId]));
  for (const entry of entries) {
    if (entry.kind !== "merged") continue;
    const source = segmentDiffs.flatMap((s) => s.entries).reverse().find((e) => e.entityKey === entry.entityKey && e.kind === "merged");
    if (!source?.mergeChain) continue;
    const keyOf = (changeId: string) => changeId.slice(0, changeId.lastIndexOf("@"));
    const remap = (ids: string[] | undefined) => (ids ?? []).flatMap((id) => idByKey.get(keyOf(id)) ?? []);
    entry.mergeChain = source.mergeChain;
    entry.mergedInto = source.mergedInto;
    entry.repointedEdgeChangeIds = remap(source.repointedEdgeChangeIds);
    entry.movedAnchorChangeIds = remap(source.movedAnchorChangeIds);
    if (source.mergeTerminal) {
      entry.mergeTerminal = { ...source.mergeTerminal, entryChangeId: idByKey.get(source.mergeTerminal.entityKey) ?? null };
    }
  }

  const firstSeq = input.segments[0]?.revision.seq ?? input.from.seq;
  const lastSeq = input.segments.at(-1)?.revision.seq ?? input.from.seq;
  const interleavedRevisionSeqs = [...new Set(input.foreignChanges.map(seqOf).filter((seq) => seq > firstSeq && seq < lastSeq))].sort((a, b) => a - b);
  const diff = finishDiff({
    from: input.from,
    to: input.to,
    historyComplete: input.from.historyComplete,
    label: input.label,
    entries: entries.sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entityId.localeCompare(b.entityId)),
  });
  return { ...diff, segments: segmentDiffs, interleavedRevisionSeqs };
}

/** P1.after overlaid with only the fields that each later own row changed. */
function attributedState(rows: readonly GraphRevisionChange[]): unknown {
  let value = rows[0]!.after;
  for (const row of rows.slice(1)) {
    if (isFrontier(row.after) || !value || !row.after) {
      value = row.after;
      continue;
    }
    const next = { ...(value as Record<string, unknown>) };
    const written = row.after as Record<string, unknown>;
    for (const { field } of fieldsFrom(row.before, row.after)) {
      if (field === "primaryAnchor") next.provenance = { ...(next.provenance as object), anchor: (written.provenance as { anchor?: unknown }).anchor };
      else if (field === "lineStart" || field === "lineEnd" || field === "quote") next.anchor = written.anchor;
      else next[field] = written[field];
    }
    value = next;
  }
  return value;
}

/** A field is composed only while each own write starts where the previous own write ended. */
function composedFields(rows: readonly GraphRevisionChange[]): CommittedField[] {
  const writes = new Map<string, Array<{ seq: number; before: unknown; after: unknown }>>();
  for (const row of rows) {
    for (const { field, before, after } of fieldsFrom(row.before, row.after)) {
      const list = writes.get(field) ?? [];
      writes.set(field, [...list, { seq: seqOf(row), before, after }]);
    }
  }
  const result: CommittedField[] = [];
  for (const [field, segments] of writes) {
    if (segments.some((w, i) => i > 0 && !deepEqual(segments[i - 1]!.after, w.before))) {
      result.push({ field, composed: false, segments });
      continue;
    }
    const before = segments[0]!.before;
    const after = segments.at(-1)!.after;
    if (!deepEqual(before, after)) result.push({ field, before, after, composed: true });
  }
  return result;
}

export function monotonicTimestamp(now: string, headCreatedAt: string | null): string {
  if (!headCreatedAt || now >= headCreatedAt) return now;
  return headCreatedAt;
}

