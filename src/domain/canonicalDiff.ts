import {
  deepEqual,
  edgeKnowledge,
  emptyDiffSummary,
  frontierKnowledge,
  nodeAttributionMeta,
  nodeKnowledge,
  edgeAttributionMeta,
} from "./diff";
import type {
  AnchorLocator,
  AnchorRef,
  BlockedOp,
  ClaimAttribution,
  CommittedDiff,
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
  blocked?: BlockedOp[];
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
  const parents = edges.filter((e) => e.targetId === nodeId).map((e) => e.sourceId);
  const children = edges.filter((e) => e.sourceId === nodeId).map((e) => e.targetId);
  const incident = edges.filter((e) => e.sourceId === nodeId || e.targetId === nodeId).map((e) => e.id);
  return {
    parentIds: parents.slice(0, CONTEXT_LIMIT),
    childIds: children.slice(0, CONTEXT_LIMIT),
    incidentEdgeIds: incident.slice(0, CONTEXT_LIMIT),
    parentCount: parents.length,
    childCount: children.length,
    incidentEdgeCount: incident.length,
  };
}

function anchorRefs(nodeId: string, anchors: readonly NodeSourceAnchor[], primary: ExplorationNode["provenance"]["anchor"], claim: ClaimAttribution): AnchorRef[] {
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
      sourceId: "",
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
}

function cloneSide(graph: Graph, anchors: readonly NodeSourceAnchor[]): SideState {
  return {
    nodes: new Map(graph.nodes.map((n) => [n.id, n])),
    edges: new Map(graph.edges.map((e) => [e.id, e])),
    anchors: anchors.map((a) => ({ ...a })),
  };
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

function nodeRef(nodeId: string, side: SideState, seq: number, existsAtHead: boolean | undefined): NodeRef {
  const node = side.nodes.get(nodeId);
  return {
    nodeId,
    title: node?.title ?? nodeId,
    domain: node?.domain ?? "",
    position: positionOf(node, seq),
    ...(existsAtHead === undefined ? {} : { existsAtHead }),
  };
}

function nodeLocator(
  node: ExplorationNode,
  side: SideState,
  seq: number,
  existsAtHead: boolean | undefined,
): NodeLocator {
  return {
    nodeId: node.id,
    type: node.type,
    title: node.title,
    domain: node.domain,
    status: node.status,
    hasFrontier: node.frontier != null,
    claimAttribution: node.claimAttribution,
    provenance: node.provenance,
    anchors: anchorRefs(node.id, side.anchors, node.provenance.anchor, node.claimAttribution),
    context: contextFor(node.id, [...side.edges.values()]),
    position: positionOf(node, seq),
    ...(existsAtHead === undefined ? {} : { existsAtHead }),
  };
}

function edgeLocator(edge: ExplorationEdge, side: SideState, seq: number, existsAtHead: boolean | undefined): EdgeLocator {
  return {
    edgeId: edge.id,
    type: edge.type,
    attribution: edgeAttributionMeta(edge),
    source: nodeRef(edge.sourceId, side, seq, existsAtHead),
    target: nodeRef(edge.targetId, side, seq, existsAtHead),
  };
}

function anchorLocator(anchor: NodeSourceAnchor): AnchorLocator {
  return {
    anchorId: anchor.id,
    nodeId: anchor.nodeId,
    sourceId: anchor.sourceId,
    lineStart: anchor.anchor?.lineStart ?? null,
    lineEnd: anchor.anchor?.lineEnd ?? null,
    quote: anchor.anchor?.quote ?? null,
    claimAttribution: anchor.claimAttribution,
  };
}

function frontierLocator(nodeId: string, frontier: FrontierState | null, status: NodeStatus): FrontierLocator {
  return { nodeId, frontier: frontierKnowledge(frontier), status };
}

function fieldsFrom(before: unknown, after: unknown): FieldDiff[] {
  if (isNode(before) && isNode(after)) {
    const a = nodeKnowledge(before);
    const b = nodeKnowledge(after);
    return (Object.keys(a) as (keyof typeof a)[])
      .filter((k) => !deepEqual(a[k], b[k]))
      .map((k) => ({ field: k, before: a[k], after: b[k] }));
  }
  if (isEdge(before) && isEdge(after)) {
    const a = edgeKnowledge(before);
    const b = edgeKnowledge(after);
    return (Object.keys(a) as (keyof typeof a)[])
      .filter((k) => !deepEqual(a[k], b[k]))
      .map((k) => ({ field: k, before: a[k], after: b[k] }));
  }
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
): FrontierTransitionKind | null {
  if (statusBefore && statusBefore !== "open" && statusAfter === "open") return "reopened";
  if (statusBefore === "open" && statusAfter && statusAfter !== "open") return "resolved";
  if (before && !after) return "resolved";
  if (!before && after) return "opened";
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
  return [...new Set(list.map((c) => c.opId).filter((id): id is string => Boolean(id)))];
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
  const fromSide = cloneSide(opts.stateAtFrom, opts.anchorsAtFrom ?? []);
  const toSide = cloneSide(opts.stateAtFrom, opts.anchorsAtFrom ?? []);
  const ordered = [...opts.changes].sort((a, b) => seqOf(a) - seqOf(b) || a.ord - b.ord);
  for (const change of ordered) applyChange(toSide, change);
  const groups = groupChanges(ordered);
  const omitLive = opts.omitLiveFields === true;
  const built: Built[] = [];
  const frontierNodeIds = new Set<string>();

  for (const [key, list] of groups) {
    const [entityType, entityId] = key.split(":") as [GraphRevisionChange["entityType"], string];
    if (entityType !== "frontier") continue;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const beforeF = isFrontier(first.before) ? first.before : null;
    const afterF = last.changeKind === "deleted" || last.after == null ? null : isFrontier(last.after) ? last.after : null;
    const nodeBefore = fromSide.nodes.get(entityId) ?? null;
    const nodeAfter = toSide.nodes.get(entityId) ?? null;
    const statusBefore = nodeBefore?.status ?? (isNode(first.before) ? first.before.status : null);
    const statusAfter = nodeAfter?.status ?? statusBefore;
    const transition = classifyFrontier(statusBefore, statusAfter, beforeF, afterF);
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
        before: nodeBefore ? frontierLocator(entityId, beforeF ?? nodeBefore.frontier, nodeBefore.status) : null,
        after: nodeAfter ? frontierLocator(entityId, afterF ?? nodeAfter.frontier, nodeAfter.status) : null,
        revisionChangeIds: list.map((c) => c.id),
        transitions: transitionsOf(list),
        opIds: opIdsOf(list),
        attribution: (nodeAfter ?? nodeBefore) ? nodeAttributionMeta((nodeAfter ?? nodeBefore)!) : null,
      },
    });
  }

  for (const [key, list] of groups) {
    const [entityType, entityId] = key.split(":") as [GraphRevisionChange["entityType"], string];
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
        : [];

    if (entityType === "node" && frontierNodeIds.has(entityId)) {
      fields = fields.filter((f) => f.field !== "status" && f.field !== "stopNote");
    }
    if (entityType === "node" && fields.length === 1 && fields[0]?.field === "sourceRefs") {
      const anchorAdded = [...groups.keys()].some((k) => k.startsWith("anchor:") && groups.get(k)!.some((c) => isAnchor(c.after) && c.after.nodeId === entityId && c.changeKind === "created"));
      if (anchorAdded) fields = [];
    }
    if (kind === "changed" && fields.length === 0 && entityType !== "anchor") continue;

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

    const exists = omitLive ? undefined : opts.headNodeIds ? opts.headNodeIds.has(entityType === "node" ? entityId : "") : undefined;
    const nodeExists = (id: string): boolean | undefined => (omitLive || !opts.headNodeIds ? undefined : opts.headNodeIds.has(id));
    let before: DiffEntry["before"] = null;
    let after: DiffEntry["after"] = null;
    if (entityType === "node" && beforeNode) before = nodeLocator(beforeNode, fromSide, opts.from.seq, nodeExists(beforeNode.id));
    if (entityType === "node" && afterNode) after = nodeLocator(afterNode, toSide, toSeq, nodeExists(afterNode.id));
    if (entityType === "edge" && beforeEdge) before = edgeLocator(beforeEdge, fromSide, opts.from.seq, undefined);
    if (entityType === "edge" && afterEdge) after = edgeLocator(afterEdge, toSide, toSeq, undefined);
    if (entityType === "anchor") {
      const beforeA = isAnchor(first.before) ? first.before : fromSide.anchors.find((a) => a.id === entityId) ?? null;
      const afterA = toSide.anchors.find((a) => a.id === entityId) ?? (isAnchor(last.after) ? last.after : null);
      if (beforeA) before = anchorLocator(beforeA);
      if (afterA && kind !== "removed") after = anchorLocator(afterA);
    }
    if (exists === false && before && "existsAtHead" in before) before.existsAtHead = false;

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
    const chain = mergeChain(item.entry.entityId, groups, toSeq);
    if (chain.length === 0) continue;
    const terminalId = chain[chain.length - 1]!.intoId;
    const terminalKey = `node:${terminalId}`;
    const terminalEntry = byKey.get(terminalKey);
    const terminalPresent = toSide.nodes.has(terminalId);
    const terminalRows = groups.get(terminalKey) ?? [];
    const removal = [...terminalRows].reverse().find((c) => c.changeKind === "deleted" || c.changeKind === "merged");
    const terminalNode = terminalPresent
      ? toSide.nodes.get(terminalId)!
      : isNode(removal?.before) ? removal.before : fromSide.nodes.get(terminalId) ?? item.nodeBefore;
    item.entry.mergeChain = chain;
    item.entry.mergedInto = terminalId;
    if (terminalNode) {
      const terminal: MergeTerminal = {
        entityKey: terminalKey,
        presentAtTo: terminalPresent,
        removedAtSeq: terminalPresent ? null : removal ? seqOf(removal) : null,
        removedRevisionChangeId: terminalPresent ? null : removal?.id ?? null,
        entryChangeId: terminalEntry?.changeId ?? null,
        locator: nodeLocator(terminalNode, terminalPresent ? toSide : fromSide, terminalPresent ? toSeq : (removal ? seqOf(removal) - 1 : opts.from.seq), nodeExistsSafe(opts, terminalId)),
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

function nodeExistsSafe(opts: ComputeDiffOptions, id: string): boolean | undefined {
  if (opts.omitLiveFields || !opts.headNodeIds) return undefined;
  return opts.headNodeIds.has(id);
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

function edgeRepointedBy(entry: DiffEntry, fromId: string, groups: Map<string, GraphRevisionChange[]>): boolean {
  const rows = groups.get(entry.entityKey) ?? [];
  return rows.some((c) => {
    const cause = causeOf(c);
    if (cause && typeof cause === "object" && (cause as { mergedInto?: string }).mergedInto === fromId) return true;
    if (!isEdge(c.before) || !isEdge(c.after)) return false;
    const touched = c.before.sourceId === fromId || c.before.targetId === fromId;
    const moved = c.after.sourceId !== c.before.sourceId || c.after.targetId !== c.before.targetId;
    return touched && moved;
  });
}

function anchorMovedBy(entry: DiffEntry, fromId: string, groups: Map<string, GraphRevisionChange[]>): boolean {
  const rows = groups.get(entry.entityKey) ?? [];
  return rows.some((c) => {
    const cause = causeOf(c);
    if (cause && typeof cause === "object" && (cause as { mergedInto?: string }).mergedInto === fromId) return true;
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

export function composeCommitted(input: {
  from: RevisionRef;
  label: string;
  segments: Array<{ seq: number; revisionId: string; changes: GraphRevisionChange[]; stateAtFrom: Graph; anchorsAtFrom?: NodeSourceAnchor[] }>;
  foreignChanges: GraphRevisionChange[];
  headSeq: number;
}): CommittedDiff {
  const segmentDiffs = input.segments.map((segment) => ({
    seq: segment.seq,
    revisionId: segment.revisionId,
    entries: computeGraphDiff({
      from: { ...input.from, seq: segment.seq - 1, historyComplete: input.from.historyComplete },
      to: { kind: "revision", seq: segment.seq, revisionId: segment.revisionId, createdAt: input.from.createdAt, historyComplete: true },
      label: `Rev ${segment.seq - 1} → ${segment.seq}`,
      stateAtFrom: segment.stateAtFrom,
      anchorsAtFrom: segment.anchorsAtFrom,
      changes: segment.changes,
    }).entries,
  }));
  const own = input.segments.flatMap((s) => s.changes);
  const byEntity = groupChanges(own);
  const entries: DiffEntry[] = [];
  for (const [key, rows] of byEntity) {
    const [entityType, entityId] = key.split(":") as [GraphRevisionChange["entityType"], string];
    const first = rows[0]!;
    const last = rows[rows.length - 1]!;
    if (first.changeKind === "created" && (last.changeKind === "deleted" || last.changeKind === "merged")) continue;
    const kind: DiffKind = first.changeKind === "created"
      ? "added"
      : last.changeKind === "merged"
        ? "merged"
        : last.changeKind === "deleted"
          ? "removed"
          : "changed";
    const fields = composedFields(rows, input.foreignChanges, entityType, entityId);
    if (kind === "changed" && fields.length === 0) continue;
    const fromRef = `r${seqOf(first) - 1}`;
    const toRef = `r${seqOf(last)}`;
    const firstOwn = seqOf(first);
    const lastOwn = seqOf(last);
    const related = input.foreignChanges.filter((row) => row.entityType === entityType && row.entityId === entityId);
    const between = related.filter((row) => seqOf(row) > firstOwn && seqOf(row) < lastOwn);
    const after = related.filter((row) => seqOf(row) > lastOwn);
    entries.push({
      changeId: changeIdFor(entityType, entityId, fromRef, toRef),
      entityKey: key,
      entityType,
      entityId,
      kind,
      facets: {},
      fields,
      before: null,
      after: null,
      revisionChangeIds: rows.map((r) => r.id),
      transitions: transitionsOf(rows),
      opIds: opIdsOf(rows),
      attribution: null,
      ...(between.length ? { interleavedChanges: between.map((row) => ({ seq: seqOf(row), revisionChangeId: row.id, fields: fieldsFrom(row.before, row.after).map((f) => f.field) })) } : {}),
      ...(after.length ? { supersededBy: after.map((row) => ({ seq: seqOf(row), revisionChangeId: row.id, fields: fieldsFrom(row.before, row.after).map((f) => f.field) })) } : {}),
    });
  }
  const firstSeq = input.segments[0]?.seq ?? input.from.seq;
  const lastSeq = input.segments[input.segments.length - 1]?.seq ?? input.from.seq;
  const interleavedRevisionSeqs = [...new Set(input.foreignChanges.map(seqOf).filter((seq) => seq > firstSeq && seq < lastSeq))].sort((a, b) => a - b);
  const diff = finishDiff({
    from: input.from,
    to: input.from,
    historyComplete: input.from.historyComplete,
    label: input.label,
    entries: entries.sort((a, b) => a.entityKey.localeCompare(b.entityKey)),
  });
  return { ...diff, segments: segmentDiffs, interleavedRevisionSeqs };
}

function composedFields(
  rows: readonly GraphRevisionChange[],
  foreign: readonly GraphRevisionChange[],
  entityType: string,
  entityId: string,
): Array<{ field: string; before?: unknown; after?: unknown; composed: boolean; segments?: Array<{ seq: number; before: unknown; after: unknown }> }> {
  const names = new Set<string>();
  for (const row of rows) {
    for (const field of fieldsFrom(row.before, row.after)) names.add(field.field);
  }
  const result = [];
  for (const field of names) {
    const writes = rows
      .map((row) => ({ seq: seqOf(row), diff: fieldsFrom(row.before, row.after).find((f) => f.field === field) }))
      .filter((w) => w.diff);
    if (writes.length === 0) continue;
    const foreignWrote = foreign.some((row) => row.entityType === entityType && row.entityId === entityId && seqOf(row) > writes[0]!.seq && seqOf(row) < writes[writes.length - 1]!.seq && fieldsFrom(row.before, row.after).some((f) => f.field === field));
    if (foreignWrote || writes.some((w, i) => i > 0 && !deepEqual(writes[i - 1]!.diff!.after, w.diff!.before))) {
      result.push({
        field,
        composed: false,
        segments: writes.map((w) => ({ seq: w.seq, before: w.diff!.before, after: w.diff!.after })),
      });
      continue;
    }
    const before = writes[0]!.diff!.before;
    const after = writes[writes.length - 1]!.diff!.after;
    if (deepEqual(before, after)) continue;
    result.push({ field, before, after, composed: true });
  }
  return result;
}

export function monotonicTimestamp(now: string, headCreatedAt: string | null): string {
  if (!headCreatedAt || now >= headCreatedAt) return now;
  return headCreatedAt;
}

