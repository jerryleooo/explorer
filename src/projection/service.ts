/**
 * Server read handler of the shared projection (§8.4). It composes only repository ports: the graph at a revision,
 * #6 comparisons and #7's comparison assembler. Reads never write revision, review or cursor state.
 */
import { parseCompare, type ComparisonQuery, type ComparisonView } from "../domain/comparisonView";
import { ConflictError, NotFoundError, UnprocessableError, type GraphRepository } from "../domain/repository";
import type { Graph, NodeSourceAnchor } from "../domain/types";
import { buildResponse, readData } from "./build";
import type {
  DetailSection,
  ProjectionComparison,
  ProjectionIdentity,
  ProjectionLayer,
  ProjectionMode,
  ProjectionQuery,
  ProjectionResponse,
} from "./contract";
import { decodeToken, encodeToken, type PageToken } from "./token";
import { projectReview } from "./review";

/** The query without paging fields: what a continuation must be bound to. */
function bindingKey(q: ProjectionQuery): string {
  return JSON.stringify({
    c: q.compare ?? null,
    l: q.layer ?? null,
    p: q.part ?? null,
    g: q.segment ?? null,
    m: q.mode ?? null,
    s: q.scope,
    f: q.focus ?? null,
    d: q.depth ?? null,
    gr: q.group ?? null,
    dm: q.domain ?? null,
    nt: q.nodeTypes ?? null,
    ck: q.changeKinds ?? null,
    ce: q.changeEntityTypes ?? null,
  });
}

/** `proposed` is #6's original projection; `pending` and `committed` are the two #7 layers. */
function comparisonQuery(q: ProjectionQuery, pins: { from?: number; to?: number }): ComparisonQuery {
  const layer: ProjectionLayer | undefined = q.part === "pending" ? "pending" : q.part === "committed" ? "accepted" : q.layer;
  return {
    compare: q.compare!,
    layer,
    part: q.part === "proposed" ? "original" : undefined,
    segment: q.segment,
    from: pins.from,
    to: pins.to,
  };
}

const unknownRevision = (revision: number, headSeq: number) =>
  new UnprocessableError(`revision ${revision} is not in this workspace's history`, "UNKNOWN_REVISION", { revision, headSeq });

interface Resolved {
  head: number;
  revision: number;
  pins: { from?: number; to?: number };
  view: ComparisonView | null;
  unavailable?: string;
  pendingStamp?: { proposalId: string; headSeq: number; reviewSeq: number };
  /** History has not been initialized yet: serve the live accepted graph as revision 0 without writing a baseline. */
  live?: boolean;
}

export class ProjectionService {
  constructor(
    private readonly repo: GraphRepository,
    private readonly workspaceId: string,
  ) {}

  async read(q: ProjectionQuery): Promise<ProjectionResponse> {
    // The route has already matched the caller's workspace; every page asserts it again.
    if (q.workspaceId !== this.workspaceId) throw new NotFoundError("workspace not found");
    const token = q.cursor === undefined ? undefined : this.checkToken(q, decodeToken(q.cursor));
    for (let attempt = 0; attempt < 3; attempt++) {
      const resolved = await this.resolve(q, token);
      const response = await this.assemble(q, resolved, token);
      // A pending read is only as good as the head and review log it was assembled at.
      if (resolved.pendingStamp) {
        const again = await this.resolve(q, token);
        if (again.pendingStamp?.headSeq !== resolved.pendingStamp.headSeq || again.pendingStamp?.reviewSeq !== resolved.pendingStamp.reviewSeq) continue;
      }
      return response;
    }
    throw new ConflictError("the pending view kept changing while it was read; retry", "STALE_PROJECTION");
  }

  private checkToken(q: ProjectionQuery, token: PageToken): PageToken {
    if (token.w !== this.workspaceId || token.k !== bindingKey(q)) {
      throw new UnprocessableError("the cursor belongs to a different workspace, scope or filter", "CURSOR_MISMATCH");
    }
    // A cursor is pinned to the revision and range of its first page; an explicit, different one is a contradiction.
    // `head` and `last_seen` stay valid: they follow the pin, however far the workspace moved while paging.
    const contradicts =
      (typeof q.revision === "number" && q.revision !== token.p.rev) ||
      (q.from !== undefined && q.from !== token.p.from) ||
      (q.to !== undefined && q.to !== token.p.to);
    if (contradicts) {
      throw new UnprocessableError("the cursor was issued for a different revision or range", "CURSOR_MISMATCH", { cursorRevision: token.p.rev, ...(token.p.from === undefined ? {} : { cursorFrom: token.p.from }), ...(token.p.to === undefined ? {} : { cursorTo: token.p.to }) });
    }
    return token;
  }

  private async resolve(q: ProjectionQuery, token: PageToken | undefined): Promise<Resolved> {
    // Reads never write: until history exists, serve the live graph as revision 0 rather than initializing it, and
    // leave a legacy draft whose operations are not backfilled yet to the first write path that touches it.
    const spec0 = q.compare ? parseCompare(q.compare) : null;
    const history = await this.repo.peekHistory(spec0?.kind === "input" ? spec0.proposalId : undefined);
    if (!history.proposalExists) throw new NotFoundError("proposal not found");
    if (!history.baselined) {
      const wanted = q.revision === undefined || q.revision === "head" ? 0 : q.revision;
      if (wanted !== 0) throw unknownRevision(wanted, 0);
      return { head: 0, revision: 0, pins: {}, view: null, live: true, ...(q.compare ? { unavailable: "history_not_initialized" } : {}) };
    }
    const head = (await this.repo.getHead()).seq;
    if (!history.proposalBackfilled) return { head, revision: head, pins: {}, view: null, unavailable: "proposal_not_backfilled" };
    const pins = { from: token?.p.from ?? q.from, to: token?.p.to ?? q.to };
    if (!q.compare) {
      const revision = token?.p.rev ?? (q.revision === undefined || q.revision === "head" ? head : q.revision);
      if (!Number.isInteger(revision) || revision < 0 || revision > head) throw unknownRevision(revision, head);
      return { head, revision, pins: {}, view: null };
    }
    const spec = parseCompare(q.compare);
    let derived = head;
    if (spec.kind === "revisions") {
      if (spec.from > spec.to) throw new UnprocessableError(`revision range ${spec.from}..${spec.to} is reversed`, "REVERSED_RANGE", { from: spec.from, to: spec.to });
      if (spec.to > head) throw unknownRevision(spec.to, head);
      derived = spec.to;
    } else if (spec.kind === "last_seen") {
      const from = pins.from ?? (await this.repo.getCursor("last_seen")).revisionSeq;
      const to = pins.to ?? head;
      if (from > to) throw new UnprocessableError(`revision range ${from}..${to} is reversed`, "REVERSED_RANGE", { from, to });
      if (to > head) throw unknownRevision(to, head);
      pins.from = from;
      pins.to = to;
      derived = to;
    }
    // `head` is an alias: on a continuation it means the head of the first page (the pin), however far head moved since.
    const requested = q.revision === "head" ? (token ? derived : head) : q.revision;
    if (q.revision !== undefined && requested !== derived) {
      throw new UnprocessableError(`revision ${q.revision} is not the one this comparison ends on (${derived})`, "REVISION_MISMATCH", { revision: q.revision, comparisonRevision: derived });
    }
    // NotFoundError for an unknown or foreign proposal ID passes through as 404.
    const view = await this.repo.getComparisonView(comparisonQuery(q, pins));
    if ("available" in view) return { head, revision: derived, pins, view: null, unavailable: view.reason };
    const pendingStamp =
      // Every view of an input is bound to its review log position, so a partial acceptance between two pages is a 409,
      // never a continuation over a different result. A draft view also follows head; a committed one its result revision.
      view.inputReview
        ? {
            proposalId: view.inputReview.proposal.proposal.id,
            headSeq: view.comparison.afterKind === "draft" ? view.comparison.headSeq : view.comparison.contextSeq,
            reviewSeq: view.inputReview.seq,
          }
        : undefined;
    if (token?.p.pending && pendingStamp && (token.p.pending.headSeq !== pendingStamp.headSeq || token.p.pending.reviewSeq !== pendingStamp.reviewSeq)) {
      throw new ConflictError("the pending view changed since the first page; reload it", "STALE_PROJECTION", {
        headSeq: pendingStamp.headSeq,
        reviewSeq: pendingStamp.reviewSeq,
      });
    }
    if (token?.p.pending && !pendingStamp) {
      throw new ConflictError("the pending view is no longer pending; reload it", "STALE_PROJECTION", { headSeq: head });
    }
    return { head, revision: view.comparison.kind === "input" ? view.comparison.headSeq : derived, pins, view, pendingStamp };
  }

  private async assemble(q: ProjectionQuery, resolved: Resolved, token: PageToken | undefined): Promise<ProjectionResponse> {
    const mode: ProjectionMode = q.mode ?? (resolved.view ? "diff" : "after");
    const { view } = resolved;
    const comparison: ProjectionComparison | null = view
      ? {
          kind: view.comparison.kind,
          label: view.comparison.label,
          beforeSeq: view.comparison.beforeSeq,
          contextSeq: view.comparison.contextSeq,
          afterKind: view.comparison.afterKind,
          layer: q.part === "pending" ? "pending" : q.part === "committed" ? "accepted" : (q.layer ?? "all"),
          historyComplete: view.comparison.historyComplete,
          ...(view.inputReview ? { proposalId: view.inputReview.proposal.proposal.id, inputStatus: view.comparison.inputStatus, reviewSeq: view.inputReview.seq } : {}),
          ...(view.comparison.reviewBaseSeq === undefined ? {} : { reviewBaseSeq: view.comparison.reviewBaseSeq }),
          coordinateTime: view.coordinateTime,
        }
      : null;
    const identity: ProjectionIdentity = {
      workspaceId: this.workspaceId,
      revisionSeq: resolved.revision,
      headSeq: resolved.head,
      comparison,
      mode,
      scope: q.scope,
      focus: q.focus ?? null,
      filters: {
        ...(q.domain === undefined ? {} : { domain: q.domain }),
        ...(q.nodeTypes ? { nodeTypes: q.nodeTypes } : {}),
        ...(q.changeKinds ? { changeKinds: q.changeKinds } : {}),
        ...(q.changeEntityTypes ? { changeEntityTypes: q.changeEntityTypes } : {}),
        ...(q.group === undefined ? {} : { group: q.group }),
      },
    };
    if (resolved.unavailable !== undefined) {
      return {
        identity,
        unavailable: { reason: resolved.unavailable },
        entities: [],
        edges: [],
        stubs: [],
        totals: { entities: 0, unfilteredEntities: 0, edges: 0, changes: { unfiltered: null, layers: {}, count: 0, filteredCount: 0 } },
        page: { limit: 0, nextCursor: null },
      };
    }

    let graph: Graph;
    let anchors: NodeSourceAnchor[] = [];
    let beforeAnchors: NodeSourceAnchor[] = [];
    if (view) {
      graph = view.after;
      if (q.scope === "detail") {
        [anchors, beforeAnchors] = await Promise.all([
          this.repo.getGraphAt(view.comparison.contextSeq).then((g) => g.anchors),
          this.repo.getGraphAt(view.comparison.beforeSeq).then((g) => g.anchors),
        ]);
      }
    } else {
      const at = resolved.live ? await this.repo.getLiveSnapshot() : await this.repo.getGraphAt(resolved.revision);
      graph = { nodes: at.nodes, edges: at.edges };
      anchors = at.anchors;
    }
    const data = readData(identity, view, graph, anchors, beforeAnchors, view ? projectReview(view) : undefined, mode);
    const { response, sourceIds } = buildResponse(data, q, { offset: token?.off ?? 0, edgeSkip: token?.es, section: token?.sec });

    const names = new Map<string, { name: string; origin: string }>();
    for (const id of sourceIds) {
      try {
        const source = await this.repo.getSource(id);
        names.set(id, { name: source.name, origin: source.origin });
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    const evidence = response.evidence?.map((item) => ({ ...item, sourceName: names.get(item.sourceId)?.name ?? null, sourceOrigin: names.get(item.sourceId)?.origin ?? null }));

    const wrap = (offset: string | null, sec?: DetailSection): string | null =>
      offset === null
        ? null
        : encodeToken({
            v: 1,
            w: this.workspaceId,
            k: bindingKey(q),
            p: { rev: resolved.revision, ...(resolved.pins.from === undefined ? {} : { from: resolved.pins.from }), ...(resolved.pins.to === undefined ? {} : { to: resolved.pins.to }), ...(resolved.pendingStamp ? { pending: resolved.pendingStamp } : {}) },
            off: Number.parseInt(offset, 10),
            ...(offset.includes(":") ? { es: Number(offset.split(":")[1]) } : {}),
            ...(sec ? { sec } : {}),
          });
    const sections = response.page.sections;
    return {
      ...response,
      ...(evidence ? { evidence } : {}),
      page: {
        limit: response.page.limit,
        nextCursor: wrap(response.page.nextCursor),
        ...(sections ? { sections: { body: wrap(sections.body ?? null, "body"), edges: wrap(sections.edges ?? null, "edges"), evidence: wrap(sections.evidence ?? null, "evidence") } } : {}),
      },
    };
  }
}
