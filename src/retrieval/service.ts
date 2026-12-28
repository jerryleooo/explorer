import { EDGE_TYPES, NODE_STATUSES, NODE_TYPES, type EdgeType } from "../domain/types";
import { PERSPECTIVE_BUCKETS } from "../domain/attribution";
import type { SqlDatabase } from "../storage/sql";
import { DEFAULT_EVIDENCE, EvidenceDiscovery, primaryAssociation, readExcerpts, resolveEvidenceRefs, toItems, type EvidenceOptions } from "./evidence";
import { RetrievalError } from "./errors";
import { packContext, type Budget, type Pack } from "./pack";
import { FOCUS_SCORE, canonicalJson, decodeCursor, encodeCursor, sha256Hex } from "./rank";
import { NodeStates, Round } from "./reader";
import { lexicalSearch, passesFilters, type Scored } from "./search";
import { Session, type Pin } from "./session";
import type { EdgeState, NodeState } from "./statements";
import { selectQueryTerms } from "./tokenize";
import { inducedAmong, traverse, type Selected } from "./traverse";
import { edgeTrust, nodeTrust } from "./trust";
import {
  DEFAULT_LIMITS,
  HARD_DEADLINE_MS,
  type EvidenceItem,
  type EvidenceRef,
  type Filters,
  type Limits,
  type QueryContext,
  type QueryResult,
  type RetrievalPurpose,
  type RetrievedEdge,
  type RetrievedNode,
  type RetrievalReason,
  type ServiceOptions,
} from "./types";

export interface SearchQuery {
  query: string;
  purpose?: RetrievalPurpose;
  filters?: Filters;
  limit?: number;
  cursor?: string;
  revision?: number | "head";
  maxBodyChars?: number;
}
export interface GetNodesQuery {
  ids: string[];
  maxBodyChars?: number;
  revision?: number | "head";
  /** Evidence items per node (default 0). */
  evidencePerNode?: number;
}
export interface NeighborhoodQuery {
  ids: string[];
  direction?: "out" | "in" | "both";
  edgeTypes?: EdgeType[];
  depth?: number;
  fanout?: number;
  maxNodes?: number;
  filters?: Filters;
  revision?: number | "head";
  maxBodyChars?: number;
}
export interface EvidenceQuery {
  refs: EvidenceRef[];
  maxLines?: number;
  maxChars?: number;
  revision?: number | "head";
}
export interface ContextQuery {
  purpose: RetrievalPurpose;
  query?: string;
  focus?: string[];
  filters?: Filters;
  budget?: Partial<Budget>;
  maxNodes?: number;
  depth?: number;
  fanout?: number;
  seedLimit?: number;
  direction?: "out" | "in" | "both";
  edgeTypes?: EdgeType[];
  evidencePerNode?: number;
  maxBodyChars?: number;
  revision?: number | "head";
}
export type ContextOutcome = "ok" | "no_match" | "focus_only";
export interface ContextData {
  outcome: ContextOutcome;
  nodes: RetrievedNode[];
  edges: RetrievedEdge[];
  pack: Pack;
}

const MAX = { search: 100, ids: 100, depth: 4, fanout: 64, maxNodes: 200, refs: 20, lines: 80, chars: 8_000, body: 4_000, packChars: 200_000, searchQuery: 4_000, contextQuery: 400_000 };

function limitCheck(field: string, value: number | undefined, max: number, dflt: number): number {
  if (value === undefined) return dflt;
  if (!Number.isInteger(value) || value < 0) throw new RetrievalError("INVALID_QUERY", { field });
  if (value > max) throw new RetrievalError("LIMIT_EXCEEDED", { field, max });
  return value;
}

function validateFilters(f: Filters | undefined): void {
  const bad = (name: string, list: readonly unknown[] | undefined, allowed?: readonly string[]) => {
    if (list === undefined) return;
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || (allowed && !allowed.includes(x)))) throw new RetrievalError("INVALID_QUERY", { field: `filters.${name}` });
  };
  bad("nodeTypes", f?.nodeTypes, NODE_TYPES);
  bad("statuses", f?.statuses, NODE_STATUSES);
  bad("domains", f?.domains);
  bad("perspectives", f?.perspectives, PERSPECTIVE_BUCKETS);
}

function truncateBody(body: string, max: number): { body: string; bodyTruncated?: { shownChars: number; totalChars: number } } {
  if (body.length <= max) return { body };
  const cut = Array.from(body).slice(0, max).join("");
  return { body: cut, bodyTruncated: { shownChars: cut.length, totalChars: Array.from(body).length } };
}

function toRetrieved(node: NodeState, score: number, reasons: RetrievalReason[], maxBody: number, evidence: EvidenceItem[] = []): RetrievedNode {
  const { lastExploredAt: _omit, ...frontier } = node.frontier ?? ({} as never);
  void _omit;
  return {
    id: node.id,
    type: node.type,
    title: node.title,
    ...truncateBody(node.body, maxBody),
    status: node.status,
    stopNote: node.stopNote,
    confidence: node.confidence,
    domain: node.domain,
    claim: node.claimAttribution,
    generation: { authorship: node.authorship, generationType: node.provenance.generationType, approvedByHuman: node.approvedByHuman },
    frontier: node.frontier ? (frontier as RetrievedNode["frontier"]) : null,
    evidence,
    trust: nodeTrust(node.claimAttribution, node.authorship),
    reasons,
    score,
  };
}

const lexicalReason = (s: Scored): RetrievalReason => ({ kind: "lexical", fields: [...s.fields].sort(), terms: [...s.terms].sort() });

export class GraphQueryService {
  private readonly limits: Limits;

  constructor(
    private readonly db: SqlDatabase,
    private readonly opts: ServiceOptions & { log?: (line: Record<string, unknown>) => void } = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    if (this.limits.deadlineMs > HARD_DEADLINE_MS) this.limits.deadlineMs = HARD_DEADLINE_MS;
  }

  private newSession(ctx: QueryContext, revision: number | "head" | undefined, cursor: { seq: number; revisionId: string } | null, useIndex: boolean): Session {
    if (revision !== undefined && revision !== "head" && (!Number.isInteger(revision) || revision < 0)) throw new RetrievalError("INVALID_QUERY", { field: "revision" });
    const granted = ctx.pinnedRevision;
    let pin: Pin = { seq: null, revisionId: null, fromCursor: false };
    if (cursor) {
      if (typeof revision === "number" && revision !== cursor.seq) throw new RetrievalError("CURSOR_INVALID");
      if (granted && (granted.seq !== cursor.seq || granted.revisionId !== cursor.revisionId)) throw new RetrievalError("CURSOR_INVALID");
      pin = { seq: cursor.seq, revisionId: cursor.revisionId, fromCursor: true };
    } else if (granted) {
      if (typeof revision === "number" && revision !== granted.seq) throw new RetrievalError("REVISION_NOT_GRANTED");
      pin = { seq: granted.seq, revisionId: granted.revisionId, fromCursor: false };
    } else if (typeof revision === "number") {
      pin = { seq: revision, revisionId: null, fromCursor: false };
    }
    return new Session(this.db, ctx, this.limits, pin, {
      useIndex,
      now: this.opts.now ?? (() => Date.now()),
      hook: this.opts.betweenRounds,
      queryId: (this.opts.newQueryId ?? (() => crypto.randomUUID()))(),
    });
  }

  private async finish<T>(op: string, purpose: string, session: Session, run: () => Promise<QueryResult<T>>, queryText?: string): Promise<QueryResult<T>> {
    try {
      const res = await run();
      this.opts.log?.({ op, purpose, seq: res.revision.seq, query: queryText === undefined ? undefined : (await sha256Hex(queryText)).slice(0, 12), completeness: res.completeness, ...res.trace });
      return res;
    } catch (err) {
      this.opts.log?.({ queryId: session.trace().queryId, op, purpose, error: err instanceof RetrievalError ? err.code : "INTERNAL" });
      throw err;
    }
  }

  // ---- search ------------------------------------------------------------------------------------------------

  async search(ctx: QueryContext, q: SearchQuery): Promise<QueryResult<{ items: RetrievedNode[] }>> {
    if (typeof q.query !== "string") throw new RetrievalError("INVALID_QUERY", { field: "query" });
    if (q.query.length > MAX.searchQuery) throw new RetrievalError("LIMIT_EXCEEDED", { field: "query", max: MAX.searchQuery });
    const limit = limitCheck("limit", q.limit, MAX.search, 20);
    const maxBody = limitCheck("maxBodyChars", q.maxBodyChars, MAX.body, 600);
    validateFilters(q.filters);
    const purpose = q.purpose ?? "focus";
    const hash = await sha256Hex(canonicalJson({ op: "search", query: q.query.normalize("NFKC"), purpose, filters: q.filters ?? null, limit, scope: ctx.cursorScope }));
    let cursor: ReturnType<typeof decodeCursor> = null;
    if (q.cursor !== undefined) {
      cursor = decodeCursor(q.cursor);
      if (!cursor || cursor.queryHash !== hash) throw new RetrievalError("CURSOR_INVALID");
    }
    const session = this.newSession(ctx, q.revision, cursor, true);
    return this.finish("search", purpose, session, async () => {
      const { terms, omitted } = selectQueryTerms(q.query);
      const states = new NodeStates(session);
      const found = await lexicalSearch(session, states, { terms, purpose, filters: q.filters, limit, after: cursor?.after, omittedQueryTerms: omitted }, new Round());
      const items = found.items.map((s) => toRetrieved(s.node, s.score, [lexicalReason(s)], maxBody));
      if (found.hasMore) session.truncation.push({ kind: "limit", shown: items.length, hasMore: true });
      const last = found.items[found.items.length - 1];
      const nextCursor =
        found.hasMore && last && session.partial.size === 0
          ? encodeCursor({ v: 2, seq: session.r!, revisionId: session.revisionId!, queryHash: hash, after: { score: last.score, nodeId: last.node.id } })
          : null;
      return session.result({ items }, { coverage: found.coverage, page: { nextCursor } });
    }, q.query);
  }

  // ---- getNodes ----------------------------------------------------------------------------------------------

  async getNodes(ctx: QueryContext, q: GetNodesQuery): Promise<QueryResult<{ nodes: RetrievedNode[] }>> {
    if (!Array.isArray(q.ids) || q.ids.some((x) => typeof x !== "string")) throw new RetrievalError("INVALID_QUERY", { field: "ids" });
    if (q.ids.length > MAX.ids) throw new RetrievalError("LIMIT_EXCEEDED", { field: "ids", max: MAX.ids });
    const maxBody = limitCheck("maxBodyChars", q.maxBodyChars, MAX.body, MAX.body);
    const perNode = limitCheck("evidencePerNode", q.evidencePerNode, 10, 0);
    const session = this.newSession(ctx, q.revision, null, false);
    return this.finish("getNodes", "ids", session, async () => {
      const ids = [...new Set(q.ids)];
      const states = new NodeStates(session);
      const round = new Round();
      states.want(round, ids);
      await round.run(session);
      const found = ids.filter((id) => states.get(id));
      for (const id of ids) if (!states.get(id)) session.missing.push({ type: "node", id });
      const evidence = perNode > 0 ? await this.evidenceFor(session, states, found, { ...DEFAULT_EVIDENCE, perNode }) : new Map<string, EvidenceItem[]>();
      const nodes = found.map((id) => toRetrieved(states.get(id)!, 0, [], maxBody, evidence.get(id) ?? []));
      return session.result({ nodes });
    });
  }

  // ---- getNeighborhood ---------------------------------------------------------------------------------------

  async getNeighborhood(ctx: QueryContext, q: NeighborhoodQuery): Promise<QueryResult<{ nodes: RetrievedNode[]; edges: RetrievedEdge[] }>> {
    if (!Array.isArray(q.ids) || q.ids.length === 0 || q.ids.some((x) => typeof x !== "string")) throw new RetrievalError("INVALID_QUERY", { field: "ids" });
    if (q.ids.length > MAX.ids) throw new RetrievalError("LIMIT_EXCEEDED", { field: "ids", max: MAX.ids });
    const depth = limitCheck("depth", q.depth, MAX.depth, 2);
    const fanout = limitCheck("fanout", q.fanout, MAX.fanout, 16);
    const maxNodes = limitCheck("maxNodes", q.maxNodes, MAX.maxNodes, 60);
    const maxBody = limitCheck("maxBodyChars", q.maxBodyChars, MAX.body, 1_000);
    this.checkEdgeTypes(q.edgeTypes);
    validateFilters(q.filters);
    const session = this.newSession(ctx, q.revision, null, false);
    return this.finish("getNeighborhood", "focus", session, async () => {
      const states = new NodeStates(session);
      const ids = [...new Set(q.ids)];
      const round = new Round();
      states.want(round, ids);
      await round.run(session);
      const seeds: Selected[] = [];
      for (const id of ids) {
        const node = states.get(id);
        // A focus ID the filters exclude is reported like an unknown one: the filter is part of the request's scope.
        if (node && passesFilters(node, q.filters)) seeds.push({ node, score: FOCUS_SCORE, hop: 0, reasons: [{ kind: "focus" }] });
        else session.missing.push({ type: "node", id });
      }
      const selected = await traverse(session, states, seeds, { direction: q.direction ?? "both", edgeTypes: q.edgeTypes, depth, fanout, maxNodes, filters: q.filters, purpose: "focus" });
      const edges = await inducedAmong(session, [...selected.keys()]);
      return session.result({ nodes: this.sortedNodes(selected, maxBody, new Map()), edges: this.toEdges(edges) });
    });
  }

  private checkEdgeTypes(types: EdgeType[] | undefined): void {
    if (types !== undefined && (!Array.isArray(types) || types.some((t) => !EDGE_TYPES.includes(t)))) throw new RetrievalError("INVALID_QUERY", { field: "edgeTypes" });
  }

  private sortedNodes(selected: Map<string, Selected>, maxBody: number, evidence: Map<string, EvidenceItem[]>): RetrievedNode[] {
    return [...selected.values()]
      .map((s) => toRetrieved(s.node, s.score, s.reasons, maxBody, evidence.get(s.node.id) ?? []))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private toEdges(edges: EdgeState[]): RetrievedEdge[] {
    return edges.map((e) => ({
      id: e.id,
      sourceId: e.sourceId,
      targetId: e.targetId,
      type: e.type,
      generation: { authorship: e.authorship, generationType: e.provenance.generationType, approvedByHuman: e.approvedByHuman },
      trust: edgeTrust(e.authorship),
    }));
  }

  // ---- getEvidence -------------------------------------------------------------------------------------------

  async getEvidence(ctx: QueryContext, q: EvidenceQuery): Promise<QueryResult<{ items: EvidenceItem[] }>> {
    if (!Array.isArray(q.refs) || q.refs.some((r) => !r || typeof r.nodeId !== "string" || typeof r.sourceId !== "string" || (r.anchorId !== null && typeof r.anchorId !== "string"))) {
      throw new RetrievalError("INVALID_QUERY", { field: "refs" });
    }
    if (q.refs.length > MAX.refs) throw new RetrievalError("LIMIT_EXCEEDED", { field: "refs", max: MAX.refs });
    const maxLines = limitCheck("maxLines", q.maxLines, MAX.lines, MAX.lines);
    const maxChars = limitCheck("maxChars", q.maxChars, MAX.chars, MAX.chars);
    const session = this.newSession(ctx, q.revision, null, false);
    return this.finish("getEvidence", "evidence", session, async () => {
      const states = new NodeStates(session);
      const items = await resolveEvidenceRefs(session, states, q.refs, { perNode: 0, maxLines, maxChars });
      return session.result({ items });
    });
  }

  private async evidenceFor(session: Session, states: NodeStates, nodeIds: string[], opts: EvidenceOptions): Promise<Map<string, EvidenceItem[]>> {
    const discovery = new EvidenceDiscovery(session, states, nodeIds, opts.perNode);
    const round = new Round();
    discovery.plan(round);
    await round.run(session);
    return this.finishEvidence(session, discovery, nodeIds, opts);
  }

  private async finishEvidence(session: Session, discovery: EvidenceDiscovery, nodeIds: string[], opts: EvidenceOptions, essential?: ReadonlySet<string>): Promise<Map<string, EvidenceItem[]>> {
    await discovery.settle();
    const perNode = new Map(nodeIds.map((id) => [id, discovery.associations(id)] as const));
    const all = [...perNode.values()].flat();
    const { excerpts, sources, skipped } = await readExcerpts(session, all, opts, essential);
    const out = new Map<string, EvidenceItem[]>();
    for (const [id, assocs] of perNode) {
      const items = toItems(assocs, excerpts, sources, skipped);
      out.set(id, items);
      // Evidence the work caps kept us from reading is reported, never replaced by an unread stored quote.
      if (items.length < assocs.length) session.truncation.push({ kind: "evidence", entityRef: { type: "node", id }, shown: items.length, hasMore: true });
    }
    return out;
  }

  // ---- retrieveContext ---------------------------------------------------------------------------------------

  async retrieveContext(ctx: QueryContext, q: ContextQuery): Promise<QueryResult<ContextData>> {
    if (!["patch_matching", "qa", "focus"].includes(q.purpose)) throw new RetrievalError("INVALID_QUERY", { field: "purpose" });
    if (q.query !== undefined && typeof q.query !== "string") throw new RetrievalError("INVALID_QUERY", { field: "query" });
    if ((q.query?.length ?? 0) > MAX.contextQuery) throw new RetrievalError("LIMIT_EXCEEDED", { field: "query", max: MAX.contextQuery });
    const focus = [...new Set(q.focus ?? [])];
    if (focus.length > MAX.ids || focus.some((x) => typeof x !== "string")) throw new RetrievalError(focus.length > MAX.ids ? "LIMIT_EXCEEDED" : "INVALID_QUERY", { field: "focus", max: MAX.ids });
    const maxNodes = limitCheck("maxNodes", q.maxNodes, MAX.maxNodes, 120);
    const depth = limitCheck("depth", q.depth, MAX.depth, 2);
    const fanout = limitCheck("fanout", q.fanout, MAX.fanout, 16);
    const seedLimit = limitCheck("seedLimit", q.seedLimit, MAX.search, 20);
    const maxBody = limitCheck("maxBodyChars", q.maxBodyChars, MAX.body, 1_000);
    const perNode = limitCheck("evidencePerNode", q.evidencePerNode, 10, 3);
    const maxChars = limitCheck("budget.maxChars", q.budget?.maxChars, MAX.packChars, 60_000);
    this.checkEdgeTypes(q.edgeTypes);
    validateFilters(q.filters);
    const purpose = q.purpose;
    const terms = q.query !== undefined ? selectQueryTerms(q.query) : { terms: [], omitted: 0 };
    const session = this.newSession(ctx, q.revision, null, terms.terms.length > 0);
    return this.finish("retrieveContext", purpose, session, async () => {
      const states = new NodeStates(session);
      const round1 = new Round();
      states.want(round1, focus);
      let lexical: Awaited<ReturnType<typeof lexicalSearch>> | null = null;
      if (terms.terms.length > 0) {
        lexical = await lexicalSearch(session, states, { terms: terms.terms, purpose, filters: q.filters, limit: seedLimit, omittedQueryTerms: terms.omitted }, round1);
      } else await round1.run(session);

      const seeds = new Map<string, Selected>();
      for (const id of focus) {
        const node = states.get(id);
        if (!node || !passesFilters(node, q.filters)) session.missing.push({ type: "node", id });
        else seeds.set(id, { node, score: FOCUS_SCORE, hop: 0, reasons: [{ kind: "focus" }] });
      }
      const focusCount = seeds.size;
      let lexicalCount = 0;
      for (const s of lexical?.items ?? []) {
        lexicalCount++;
        const reason = lexicalReason(s);
        const have = seeds.get(s.node.id);
        if (have) seeds.set(s.node.id, { ...have, score: have.score + s.score, reasons: [...have.reasons, reason] });
        else seeds.set(s.node.id, { node: s.node, score: s.score, hop: 0, reasons: [reason] });
      }
      const seedIds = new Set(seeds.keys());
      const ordered = [...seeds.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1));
      if (perNode > 0 && seeds.size > 0) {
        // Seed evidence is required work: hold its statements back from expansion and induced edges. The need is known
        // from the seeds' own state: one anchor window per seed, four reads per cited excerpt (source, source history,
        // line offsets, span) for each seed with a primary citation, and room for one anchor-derived excerpt.
        const lim = session.limits;
        const n = Math.min(seeds.size, 40);
        const primary = [...seeds.values()].slice(0, 40).filter((s) => primaryAssociation(s.node) !== null).length;
        session.reserve({
          rounds: 3,
          statements: Math.min(n + 4 * primary + 4, Math.floor(lim.maxStatements / 2)),
          rows: Math.min(n * (perNode + 1) + 16 * (primary + 1), Math.floor(lim.maxRowsExamined / 4)),
        });
      }
      const selected = await traverse(session, states, ordered, { direction: q.direction ?? "both", edgeTypes: q.edgeTypes, depth, fanout, maxNodes, filters: q.filters, purpose });

      // Seeds always get evidence; the cap applies to their neighbours (cut ones are reported, not dropped silently).
      const byScore = [...selected.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1));
      const seedEvidence = byScore.filter((s) => seedIds.has(s.node.id)).map((s) => s.node.id);
      const neighbourEvidence = byScore.filter((s) => !seedIds.has(s.node.id) && s.hop > 0).map((s) => s.node.id);
      if (neighbourEvidence.length > 40) session.truncation.push({ kind: "evidence", shown: 40, hasMore: true });
      const evidenceIds = [...seedEvidence, ...neighbourEvidence.slice(0, 40)];
      const discovery = new EvidenceDiscovery(session, states, perNode > 0 ? evidenceIds : [], perNode, new Set(seedEvidence));
      const shared = new Round();
      discovery.plan(shared);
      const edges = await inducedAmong(session, [...selected.keys()], shared);
      session.release();
      const evidence = perNode > 0 ? await this.finishEvidence(session, discovery, evidenceIds, { ...DEFAULT_EVIDENCE, perNode }, new Set(seedEvidence)) : new Map<string, EvidenceItem[]>();

      const nodes = this.sortedNodes(selected, maxBody, evidence);
      const retrievedEdges = this.toEdges(edges);
      const pack = packContext(nodes, retrievedEdges, seedIds, { maxChars, maxTokens: q.budget?.maxTokens, maxBytes: q.budget?.maxBytes });
      if (pack.truncated) session.truncation.push({ kind: "budget", shown: pack.nodeIds.length, hasMore: true });
      const outcome: ContextOutcome = seeds.size === 0 ? "no_match" : lexicalCount === 0 && focusCount > 0 ? "focus_only" : "ok";
      return session.result({ outcome, nodes, edges: retrievedEdges, pack }, lexical ? { coverage: lexical.coverage } : {});
    }, q.query);
  }
}

export { passesFilters };
