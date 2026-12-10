/**
 * Pure assembly of the bounded read model from one resolved read point. No IO, no renderer concepts.
 */
import type { ComparisonView } from "../domain/comparisonView";
import { relationsDigest } from "../domain/relationsDigest";
import { summarizeEntries } from "../domain/canonicalDiff";
import { buildDiffView, modeGraph, type DiffViewModel, type EntityState as DiffEntityState } from "../domain/diffView";
import type { DiffEntry, DiffSummary, ExplorationEdge, ExplorationNode, Graph, Locator, NodeSourceAnchor } from "../domain/types";
import {
  PROJECTION_CAPS,
  type DetailSection,
  type EntityState,
  type ProjectionChange,
  type ProjectionChangeCounts,
  type ProjectionChangeRef,
  type ProjectionEdge,
  type ProjectionEntity,
  type ProjectionEvidence,
  type ProjectionGroup,
  type ProjectionIdentity,
  type ProjectionImpact,
  type ProjectionLocator,
  type ProjectionQuery,
  type ProjectionResponse,
  type ProjectionReview,
  type ProjectionStub,
  type ProjectionTotals,
} from "./contract";

/** Everything one response is built from. Read at a single point by the service. */
export interface ReadData {
  identity: ProjectionIdentity;
  /** The graph the renderer shows: accepted snapshot, or Before/Diff/After of the comparison. */
  graph: Graph;
  view: ComparisonView | null;
  model: DiffViewModel | null;
  /** Accepted evidence anchors as of the comparison's end, and as of its start. */
  anchors: NodeSourceAnchor[];
  beforeAnchors: NodeSourceAnchor[];
  review?: ProjectionReview;
}

export interface PageRequest {
  offset: number;
  /** Incident edges of the entity at `offset` that earlier pages already delivered (a high-degree entity spans pages). */
  edgeSkip?: number;
  section?: DetailSection;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const limitOf = (q: ProjectionQuery, cap: number) => Math.max(1, Math.min(q.limit ?? cap, cap));

export function readData(identity: ProjectionIdentity, view: ComparisonView | null, graph: Graph, anchors: NodeSourceAnchor[], beforeAnchors: NodeSourceAnchor[], review: ProjectionReview | undefined, mode: ProjectionIdentity["mode"]): ReadData {
  if (!view) return { identity, graph, view: null, model: null, anchors, beforeAnchors, review };
  const model = buildDiffView(view);
  return { identity, graph: modeGraph(view, model, mode), view, model, anchors, beforeAnchors, review };
}

function stateOf(data: ReadData, node: ExplorationNode): EntityState {
  const state = data.model?.nodeState.get(node.id);
  if (state && data.identity.mode === "diff" && (state.ghost || state.historicalOnly)) return "historical";
  if (state?.draft || node.proposalId) return "draft";
  return "accepted";
}

function edgeStateOf(data: ReadData, edge: ExplorationEdge): EntityState {
  const state = data.model?.edgeState.get(edge.id);
  if (state && data.identity.mode === "diff" && (state.ghost || state.historicalOnly)) return "historical";
  if (state?.draft || edge.proposalId) return "draft";
  return "accepted";
}

function changeRef(state: DiffEntityState | undefined): ProjectionChangeRef | undefined {
  if (!state || state.changes.length === 0) return undefined;
  return { changeIds: [...new Set(state.changes.map((c) => c.change.changeId))], status: state.status, draft: state.draft };
}

interface Degrees {
  inDegree: Map<string, number>;
  outDegree: Map<string, number>;
  incident: Map<string, ExplorationEdge[]>;
}

function degrees(graph: Graph): Degrees {
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const incident = new Map<string, ExplorationEdge[]>();
  const add = (id: string, edge: ExplorationEdge) => {
    const list = incident.get(id);
    if (list) list.push(edge);
    else incident.set(id, [edge]);
  };
  for (const edge of [...graph.edges].sort((a, b) => byText(a.id, b.id))) {
    outDegree.set(edge.sourceId, (outDegree.get(edge.sourceId) ?? 0) + 1);
    inDegree.set(edge.targetId, (inDegree.get(edge.targetId) ?? 0) + 1);
    add(edge.sourceId, edge);
    if (edge.targetId !== edge.sourceId) add(edge.targetId, edge);
  }
  return { inDegree, outDegree, incident };
}

function entityOf(data: ReadData, node: ExplorationNode, deg: Degrees, hop?: number): ProjectionEntity {
  const change = changeRef(data.model?.nodeState.get(node.id));
  return {
    id: node.id,
    kind: "node",
    type: node.type,
    title: node.title,
    domain: node.domain,
    state: stateOf(data, node),
    status: node.status,
    frontier: node.frontier !== null,
    claimOrigin: node.claimAttribution.origin,
    authorship: node.authorship,
    approvedByHuman: node.approvedByHuman,
    inDegree: deg.inDegree.get(node.id) ?? 0,
    outDegree: deg.outDegree.get(node.id) ?? 0,
    ...(change ? { change } : {}),
    ...(hop === undefined ? {} : { hop }),
  };
}

function edgeOf(data: ReadData, edge: ExplorationEdge): ProjectionEdge {
  const change = changeRef(data.model?.edgeState.get(edge.id));
  return { id: edge.id, type: edge.type, sourceId: edge.sourceId, targetId: edge.targetId, state: edgeStateOf(data, edge), ...(change ? { change } : {}) };
}

export const groupKey = (domain: string) => `d:${domain}`;

function entityMatches(data: ReadData, q: ProjectionQuery, node: ExplorationNode): boolean {
  if (q.domain !== undefined && node.domain !== q.domain) return false;
  if (q.nodeTypes?.length && !q.nodeTypes.includes(node.type)) return false;
  if (q.changeKinds?.length) {
    const state = data.model?.nodeState.get(node.id);
    if (!state?.changes.some((item) => q.changeKinds!.includes(item.change.kind))) return false;
  }
  if (q.group !== undefined && groupKey(node.domain) !== q.group) return false;
  return true;
}

// ---------------------------------------------------------------- changes

function locate(locator: Locator | null): ProjectionLocator | null {
  if (!locator) return null;
  if ("edgeId" in locator) {
    return { kind: "edge", id: locator.edgeId, type: locator.type, sourceTitle: locator.source.title, targetTitle: locator.target.title, domain: locator.source.domain };
  }
  if ("anchorId" in locator) {
    return { kind: "anchor", id: locator.anchorId, nodeId: locator.nodeId, sourceId: locator.sourceId, lineStart: locator.lineStart, lineEnd: locator.lineEnd, quote: locator.quote, domain: locator.domain };
  }
  if ("context" in locator) return { kind: "node", id: locator.nodeId, title: locator.title, type: locator.type, domain: locator.domain };
  return { kind: "frontier", id: locator.nodeId, domain: locator.domain };
}

const locatorDomain = (entry: DiffEntry): string | undefined => {
  const side = entry.after ?? entry.before;
  if (!side) return undefined;
  if ("edgeId" in side) return side.source.domain;
  return side.domain;
};

interface LayeredEntry {
  entry: DiffEntry;
  layer: string;
  draft: boolean;
}

/** Distinct changes of the selected layers, in the assembler's order. */
function layeredChanges(data: ReadData): LayeredEntry[] {
  if (!data.model) return [];
  const seen = new Set<string>();
  const out: LayeredEntry[] = [];
  for (const item of data.model.changes) {
    if (seen.has(item.change.changeId)) continue;
    seen.add(item.change.changeId);
    out.push({ entry: item.change, layer: item.layer, draft: item.draft });
  }
  return out;
}

function summaryOf(view: ComparisonView, entries: LayeredEntry[]): DiffSummary | null {
  const { layers } = view;
  if (layers.original) return layers.original.totalSummary;
  if (layers.segment) return layers.segment.totalSummary;
  const hasAccepted = layers.accepted.entries.length > 0;
  const hasPending = (layers.pending?.entries.length ?? 0) > 0;
  if (hasAccepted && hasPending) return summarizeEntries(entries.map((e) => e.entry));
  if (hasPending) return layers.pending!.totalSummary;
  return layers.accepted.totalSummary;
}

function changeMatches(data: ReadData, q: ProjectionQuery, item: LayeredEntry): boolean {
  const { entry } = item;
  if (q.changeKinds?.length && !q.changeKinds.includes(entry.kind)) return false;
  if (q.changeEntityTypes?.length && !q.changeEntityTypes.includes(entry.entityType)) return false;
  if (q.domain !== undefined && locatorDomain(entry) !== q.domain) return false;
  if (q.focus !== undefined) {
    const where = data.model?.locations.get(entry.changeId) ?? [];
    if (entry.entityId !== q.focus && !where.includes(q.focus)) return false;
  }
  return true;
}

function changeOf(data: ReadData, item: LayeredEntry): ProjectionChange {
  const { entry } = item;
  return {
    changeId: entry.changeId,
    layer: item.layer,
    draft: item.draft,
    kind: entry.kind,
    entityType: entry.entityType,
    entityId: entry.entityId,
    facets: entry.facets,
    fields: entry.fields.map((f) => ({ field: f.field, before: f.before, after: f.after })),
    before: locate(entry.before),
    after: locate(entry.after),
    opIds: entry.opIds,
    locations: data.model?.locations.get(entry.changeId) ?? [],
    ...(entry.mergedInto ? { mergedInto: entry.mergedInto } : {}),
  };
}

function totalsOf(data: ReadData, q: ProjectionQuery, entityCount: number, unfiltered: number, edgeCount: number): ProjectionTotals {
  const entries = layeredChanges(data);
  const layers: ProjectionTotals["changes"]["layers"] = {};
  if (data.view) {
    for (const name of ["accepted", "pending", "original", "segment"] as const) {
      const set = data.view.layers[name];
      if (set) layers[name] = set.totalSummary;
    }
  }
  return {
    entities: entityCount,
    unfilteredEntities: unfiltered,
    edges: edgeCount,
    changes: {
      unfiltered: data.view ? summaryOf(data.view, entries) : null,
      layers,
      count: entries.length,
      filteredCount: entries.filter((item) => changeMatches(data, q, item)).length,
    },
  };
}

// ---------------------------------------------------------------- scopes

function emptyChangeCounts(): ProjectionChangeCounts {
  return { added: 0, changed: 0, removed: 0, merged: 0, total: 0 };
}

function groupsOf(data: ReadData, q: ProjectionQuery, nodes: ExplorationNode[]): ProjectionGroup[] {
  const domainOf = new Map(data.graph.nodes.map((n) => [n.id, n.domain]));
  const groups = new Map<string, ProjectionGroup>();
  const ensure = (domain: string) => {
    let group = groups.get(domain);
    if (!group) {
      group = { key: groupKey(domain), label: domain === "" ? "Unassigned" : domain, entityCount: 0, edgeCount: 0, crossEdgeCount: 0, frontierCount: 0, changes: emptyChangeCounts() };
      groups.set(domain, group);
    }
    return group;
  };
  const wanted = new Set(nodes.map((n) => n.id));
  for (const node of nodes) {
    const group = ensure(node.domain);
    group.entityCount++;
    if (node.frontier) group.frontierCount++;
  }
  for (const edge of data.graph.edges) {
    const from = domainOf.get(edge.sourceId);
    const to = domainOf.get(edge.targetId);
    if (from === undefined || to === undefined) continue;
    if (wanted.has(edge.sourceId) && wanted.has(edge.targetId) && from === to) ensure(from).edgeCount++;
    else if (from !== to) {
      if (wanted.has(edge.sourceId)) ensure(from).crossEdgeCount++;
      if (wanted.has(edge.targetId)) ensure(to).crossEdgeCount++;
    }
  }
  for (const item of layeredChanges(data)) {
    const home = (data.model?.locations.get(item.entry.changeId) ?? []).find((id) => wanted.has(id));
    if (home === undefined) continue;
    const counts = ensure(domainOf.get(home) ?? "").changes;
    counts[item.entry.kind]++;
    counts.total++;
  }
  void q;
  return [...groups.values()].sort((a, b) => b.entityCount - a.entityCount || byText(a.key, b.key));
}

function sortedEntities(nodes: ExplorationNode[]): ExplorationNode[] {
  return [...nodes].sort((a, b) => byText(a.title, b.title) || byText(a.id, b.id));
}

function stubFor(data: ReadData, node: ExplorationNode, inWindow: boolean): ProjectionStub {
  return { id: node.id, title: node.title, type: node.type, domain: node.domain, state: stateOf(data, node), inWindow };
}

/**
 * Edges of a page of entities and the endpoint stubs they need. The edge cap shrinks the page deterministically; an
 * entity with more incident edges than the cap is delivered once and its edges continue on the following pages
 * (`edgeSkip` counts the ones already sent), so no page ever exceeds the cap and none are unreachable.
 */
function pageWithEdges(
  data: ReadData,
  ordered: ExplorationNode[],
  offset: number,
  edgeSkip: number,
  limit: number,
  deg: Degrees,
  window: ReadonlySet<string>,
  hops?: Map<string, number>,
): { entities: ProjectionEntity[]; edges: ProjectionEdge[]; stubs: ProjectionStub[]; next: { offset: number; edgeSkip: number } | null } {
  const nodes = new Map(data.graph.nodes.map((n) => [n.id, n]));
  const edgesById = new Map(data.graph.edges.map((e) => [e.id, e]));
  // An edge is delivered once over a whole walk: with the entity that comes first in the order (or the only one in it).
  const position = new Map(ordered.map((n, i) => [n.id, i]));
  const owned = (node: ExplorationNode, index: number) =>
    (deg.incident.get(node.id) ?? []).filter((e) => {
      const other = position.get(e.sourceId === node.id ? e.targetId : e.sourceId);
      return other === undefined || other >= index;
    });
  const chosen: ExplorationNode[] = [];
  const edgeIds = new Set<string>();
  let next = offset;
  let nextSkip = 0;
  for (; next < ordered.length && chosen.length < limit; next++) {
    const node = ordered[next]!;
    const resumed = next === offset && edgeSkip > 0;
    const incident = owned(node, next).slice(resumed ? edgeSkip : 0);
    const fresh = incident.filter((e) => !edgeIds.has(e.id));
    const room = PROJECTION_CAPS.edges - edgeIds.size;
    if (fresh.length > room) {
      // Too many edges for what is left of this page: start the entity on a fresh page, unless this page is still
      // empty, in which case send as many edges as fit and resume the same entity next.
      if (edgeIds.size > 0 || chosen.length > 0) break;
      for (const e of fresh.slice(0, room)) edgeIds.add(e.id);
      if (!resumed) chosen.push(node);
      nextSkip = (resumed ? edgeSkip : 0) + room;
      break;
    }
    if (!resumed) chosen.push(node);
    for (const e of fresh) edgeIds.add(e.id);
  }
  const onPage = new Set(chosen.map((n) => n.id));
  const edges = [...edgeIds].sort(byText).map((id) => edgesById.get(id)!);
  const stubs = new Map<string, ProjectionStub>();
  for (const edge of edges) {
    for (const id of [edge.sourceId, edge.targetId]) {
      const node = nodes.get(id);
      if (node && !onPage.has(id) && !stubs.has(id)) stubs.set(id, stubFor(data, node, window.has(id)));
    }
  }
  return {
    entities: chosen.map((n) => entityOf(data, n, deg, hops?.get(n.id))),
    edges: edges.map((e) => edgeOf(data, e)),
    stubs: [...stubs.values()].sort((a, b) => byText(a.id, b.id)),
    next: next < ordered.length ? { offset: next, edgeSkip: nextSkip } : null,
  };
}

function neighborhood(data: ReadData, q: ProjectionQuery, focus: ExplorationNode, deg: Degrees): { ordered: ExplorationNode[]; hops: Map<string, number> } {
  const depth = Math.max(1, Math.min(q.depth ?? PROJECTION_CAPS.hops, PROJECTION_CAPS.hops));
  const nodes = new Map(data.graph.nodes.map((n) => [n.id, n]));
  const hops = new Map<string, number>([[focus.id, 0]]);
  let frontier = [focus.id];
  for (let hop = 1; hop <= depth; hop++) {
    const found: string[] = [];
    for (const id of frontier) {
      for (const edge of deg.incident.get(id) ?? []) {
        const other = edge.sourceId === id ? edge.targetId : edge.sourceId;
        if (!nodes.has(other) || hops.has(other)) continue;
        hops.set(other, hop);
        found.push(other);
      }
    }
    frontier = found.sort(byText);
  }
  const ordered = [...hops.keys()].map((id) => nodes.get(id)!).sort((a, b) => hops.get(a.id)! - hops.get(b.id)! || byText(a.id, b.id));
  return { ordered, hops };
}

function impactOf(data: ReadData, node: ExplorationNode, deg: Degrees, evidenceCount: number): ProjectionImpact {
  const nodes = new Map(data.graph.nodes.map((n) => [n.id, n]));
  const incident = (deg.incident.get(node.id) ?? []).map((edge) => {
    const outgoing = edge.sourceId === node.id;
    const otherId = outgoing ? edge.targetId : edge.sourceId;
    return { id: edge.id, type: edge.type, otherId, otherTitle: nodes.get(otherId)?.title ?? otherId, direction: outgoing ? ("out" as const) : ("in" as const) };
  });
  return {
    edges: incident.length,
    incidentEdges: incident.slice(0, 50),
    frontier: node.frontier !== null,
    evidence: evidenceCount,
    children: incident.filter((e) => e.direction === "out").length,
    relationsDigest: relationsDigest(deg.incident.get(node.id) ?? []),
  };
}

function evidenceOf(data: ReadData, node: ExplorationNode): ProjectionEvidence[] {
  const state = stateOf(data, node);
  const seen = new Set<string>();
  const out: ProjectionEvidence[] = [];
  const add = (item: Omit<ProjectionEvidence, "sourceName" | "sourceOrigin" | "quoteTruncated" | "nodeId">, quote: string | null) => {
    const key = `${item.sourceId}|${item.lineStart}|${item.lineEnd}|${quote}`;
    if (seen.has(key)) return;
    seen.add(key);
    const long = quote !== null && quote.length > PROJECTION_CAPS.quote;
    out.push({ ...item, nodeId: node.id, quote: long ? quote!.slice(0, PROJECTION_CAPS.quote) : quote, quoteTruncated: long, sourceName: null, sourceOrigin: null });
  };
  const claim = node.claimAttribution;
  const primary = node.provenance;
  if (primary.sourceId) {
    add(
      { id: `prov:${node.id}`, sourceId: primary.sourceId, lineStart: primary.anchor?.lineStart ?? null, lineEnd: primary.anchor?.lineEnd ?? null, quote: primary.anchor?.quote ?? null, claimOrigin: claim.origin, speaker: claim.speaker, state },
      primary.anchor?.quote ?? null,
    );
  }
  const anchors = state === "historical" ? data.beforeAnchors : data.anchors;
  for (const row of anchors) {
    if (row.nodeId !== node.id) continue;
    add(
      { id: row.id, sourceId: row.sourceId, lineStart: row.anchor?.lineStart ?? null, lineEnd: row.anchor?.lineEnd ?? null, quote: row.anchor?.quote ?? null, claimOrigin: row.claimAttribution.origin, speaker: row.claimAttribution.speaker, state },
      row.anchor?.quote ?? null,
    );
  }
  for (const op of data.view?.inputReview?.proposal.operations ?? []) {
    if (op.status !== "pending" || op.op.kind !== "attach_source" || op.op.nodeId !== node.id) continue;
    const a = op.op.anchor;
    add(
      { id: `op:${op.id}`, sourceId: op.op.sourceId, lineStart: a?.lineStart ?? null, lineEnd: a?.lineEnd ?? null, quote: a?.quote ?? null, claimOrigin: op.op.claimAttribution.origin, speaker: op.op.claimAttribution.speaker, state: "draft" },
      a?.quote ?? null,
    );
  }
  const rank: Record<EntityState, number> = { accepted: 0, draft: 1, historical: 2 };
  return out.sort((a, b) => rank[a.state] - rank[b.state] || byText(a.sourceId, b.sourceId) || (a.lineStart ?? 0) - (b.lineStart ?? 0) || byText(a.id, b.id));
}

export interface Built {
  response: ProjectionResponse;
  /** Evidence whose sources the service still has to name. */
  sourceIds: string[];
}

export function buildResponse(data: ReadData, q: ProjectionQuery, request: PageRequest): Built {
  const { identity } = data;
  const deg = degrees(data.graph);
  const allNodes = data.graph.nodes;
  const matching = allNodes.filter((n) => entityMatches(data, { ...q, group: undefined }, n));
  const base: ProjectionResponse = {
    identity,
    entities: [],
    edges: [],
    stubs: [],
    totals: totalsOf(data, q, matching.length, allNodes.length, data.graph.edges.length),
    page: { limit: 0, nextCursor: null },
    ...(data.review ? { review: data.review } : {}),
  };
  const finish = (response: ProjectionResponse): Built => ({ response, sourceIds: [...new Set((response.evidence ?? []).map((e) => e.sourceId))] });
  const cursorFor = (next: number | null) => (next === null ? null : String(next));
  const pageCursor = (next: { offset: number; edgeSkip: number } | null) => (next === null ? null : next.edgeSkip > 0 ? `${next.offset}:${next.edgeSkip}` : String(next.offset));

  if (q.scope === "overview") {
    if (q.group === undefined) {
      const groups = groupsOf(data, q, matching);
      const limit = limitOf(q, PROJECTION_CAPS.groups);
      const slice = groups.slice(request.offset, request.offset + limit);
      return finish({ ...base, groups: slice, page: { limit, nextCursor: cursorFor(request.offset + limit < groups.length ? request.offset + limit : null) } });
    }
    const inGroup = sortedEntities(allNodes.filter((n) => entityMatches(data, q, n)));
    const limit = limitOf(q, PROJECTION_CAPS.entities);
    const page = pageWithEdges(data, inGroup, request.offset, request.edgeSkip ?? 0, limit, deg, new Set(inGroup.map((n) => n.id)));
    return finish({
      ...base,
      groups: groupsOf(data, q, inGroup),
      entities: page.entities,
      edges: page.edges,
      stubs: page.stubs,
      page: { limit, nextCursor: pageCursor(page.next) },
      totals: { ...base.totals, entities: inGroup.length },
    });
  }

  if (q.scope === "changes") {
    const entries = layeredChanges(data).filter((item) => changeMatches(data, q, item));
    const limit = limitOf(q, PROJECTION_CAPS.changes);
    const slice = entries.slice(request.offset, request.offset + limit);
    return finish({ ...base, changes: slice.map((item) => changeOf(data, item)), page: { limit, nextCursor: cursorFor(request.offset + limit < entries.length ? request.offset + limit : null) } });
  }

  const focus = q.focus === undefined ? undefined : allNodes.find((n) => n.id === q.focus);
  const target = q.focus === undefined ? undefined : { id: q.focus, available: focus !== undefined, ...(focus ? {} : { reason: "not_in_view" as const }) };
  if (!focus) return finish({ ...base, ...(target ? { target } : {}), page: { limit: 0, nextCursor: null } });

  if (q.scope === "neighborhood") {
    const { ordered, hops } = neighborhood(data, q, focus, deg);
    const limit = limitOf(q, PROJECTION_CAPS.entities);
    const page = pageWithEdges(data, ordered, request.offset, request.edgeSkip ?? 0, limit, deg, new Set(ordered.map((n) => n.id)), hops);
    return finish({ ...base, target, entities: page.entities, edges: page.edges, stubs: page.stubs, page: { limit, nextCursor: pageCursor(page.next) }, totals: { ...base.totals, entities: ordered.length } });
  }

  // detail: body, incident edges and evidence page independently.
  const section = request.section;
  const evidence = evidenceOf(data, focus);
  const text = focus.body;
  const bodyOffset = section === "body" ? request.offset : 0;
  const bodyEnd = Math.min(bodyOffset + PROJECTION_CAPS.content, text.length);
  const incident = deg.incident.get(focus.id) ?? [];
  const edgeOffset = section === "edges" ? request.offset : 0;
  const evidenceOffset = section === "evidence" ? request.offset : 0;
  const edgeSlice = incident.slice(edgeOffset, edgeOffset + PROJECTION_CAPS.edges);
  const nodes = new Map(allNodes.map((n) => [n.id, n]));
  const stubs = new Map<string, ProjectionStub>();
  for (const edge of edgeSlice) {
    for (const id of [edge.sourceId, edge.targetId]) {
      const node = nodes.get(id);
      if (node && id !== focus.id) stubs.set(id, stubFor(data, node, false));
    }
  }
  const evidenceSlice = evidence.slice(evidenceOffset, evidenceOffset + PROJECTION_CAPS.evidence);
  const sections = {
    body: bodyEnd < text.length ? String(bodyEnd) : null,
    edges: edgeOffset + PROJECTION_CAPS.edges < incident.length ? String(edgeOffset + PROJECTION_CAPS.edges) : null,
    evidence: evidenceOffset + PROJECTION_CAPS.evidence < evidence.length ? String(evidenceOffset + PROJECTION_CAPS.evidence) : null,
  };
  const entity = entityOf(data, focus, deg);
  return finish({
    ...base,
    target,
    entities: [entity],
    edges: section && section !== "edges" ? [] : edgeSlice.map((e) => edgeOf(data, e)),
    stubs: section && section !== "edges" ? [] : [...stubs.values()].sort((a, b) => byText(a.id, b.id)),
    evidence: section && section !== "evidence" ? [] : evidenceSlice,
    detail: {
      entity,
      body: { text: text.slice(bodyOffset, bodyEnd), offset: bodyOffset, total: text.length },
      stopNote: focus.stopNote,
      confidence: focus.confidence,
      frontier: focus.frontier
        ? { potential: focus.frontier.potential, uncertainty: focus.frontier.uncertainty, nextAction: focus.frontier.nextAction, blockedBy: focus.frontier.blockedBy, reopenCondition: focus.frontier.reopenCondition }
        : null,
      sourceRefs: focus.sourceRefs,
      provenance: { generationType: focus.provenance.generationType, ...(focus.provenance.sourceId ? { sourceId: focus.provenance.sourceId } : {}), ...(focus.provenance.model ? { model: focus.provenance.model } : {}) },
      createdAt: focus.createdAt,
      updatedAt: focus.updatedAt,
      impact: impactOf(data, focus, deg, evidence.length),
    },
    page: { limit: PROJECTION_CAPS.evidence, nextCursor: null, sections },
    totals: { ...base.totals, edges: incident.length },
  });
}
