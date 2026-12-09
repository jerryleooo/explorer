import { EDGE_TYPES, type EdgeType } from "../domain/types";
import { EDGE_PRIORITY, compareEdgeOrder, neighbourContribution, OPEN_FRONTIER_BONUS } from "./rank";
import { NodeStates, Round, resolveWindow, type WindowResult } from "./reader";
import type { Session } from "./session";
import { edgeFromRow, inducedBlock, INDUCED_BLOCK, ACCEPTED_EDGE, type EdgeState, type NodeState } from "./statements";
import { passesFilters } from "./search";
import { compareBytes } from "./tokenize";
import type { Planned } from "./session";
import type { Filters, RetrievalPurpose, RetrievalReason } from "./types";

export interface Selected {
  node: NodeState;
  score: number;
  hop: number;
  reasons: RetrievalReason[];
}

export interface TraverseParams {
  direction: "out" | "in" | "both";
  edgeTypes?: EdgeType[];
  depth: number;
  fanout: number;
  maxNodes: number;
  filters?: Filters;
  purpose: RetrievalPurpose;
}

type Dir = "out" | "in";

/** D1 allows at most 5 terms in a compound SELECT; a statement carries at most this many per-type reads. */
export const MAX_COMPOUND_TERMS = 5;

/**
 * Per node: UNION ALL statements of per-(direction, type) index range reads, each `LIMIT W` and tagged with its direction,
 * ≤ 5 terms each (D1's compound limit). Both directions share statements, so a node with 7 edge types costs 3 statements
 * instead of 4 (§6.2).
 */
function incidentEdges(ws: string, nodeId: string, reads: Array<{ dir: Dir; window: number }>, types: EdgeType[]): Planned[] {
  const terms = reads.flatMap((r) => types.map((t) => ({ ...r, type: t })));
  const out: Planned[] = [];
  for (let i = 0; i < terms.length; i += MAX_COMPOUND_TERMS) {
    const group = terms.slice(i, i + MAX_COMPOUND_TERMS);
    out.push({
      label: "incident_edges",
      sql: group
        .map((g) => {
          const col = g.dir === "out" ? "source_node_id" : "target_node_id";
          return `SELECT * FROM (SELECT *, '${g.dir}' AS _dir FROM edges WHERE ${ACCEPTED_EDGE} AND ${col} = ? AND type = ? ORDER BY id LIMIT ?)`;
        })
        .join(" UNION ALL "),
      params: group.flatMap((g) => [ws, nodeId, g.type, g.window]),
      reserve: group.reduce((n, g) => n + g.window, 0),
    });
  }
  return out;
}

interface Expansion {
  nodeId: string;
  dir: Dir;
  window: number;
  /** Per type, the exact first `fanout + 1` edges at r, or flagged inexact. */
  byType: Map<EdgeType, WindowResult<EdgeState>>;
  fullTypes: Set<EdgeType>;
}

function deltaEdgesOf(session: Session, nodeId: string, dir: Dir, type: EdgeType): EdgeState[] {
  const out: EdgeState[] = [];
  for (const c of session.deltaOf("edge")) {
    const b = c.before as EdgeState | null;
    if (b && b.type === type && (dir === "out" ? b.sourceId : b.targetId) === nodeId) out.push(b);
  }
  return out;
}

function deltaCountTouching(session: Session, nodeId: string): number {
  let n = 0;
  for (const c of session.deltaOf("edge")) {
    for (const side of [c.before, c.after] as Array<EdgeState | null>) {
      if (side && (side.sourceId === nodeId || side.targetId === nodeId)) {
        n++;
        break;
      }
    }
  }
  return n;
}

/**
 * Breadth-first expansion with bounded scans (§6.2, §6.3, §6.4). `states` holds `state_r` of every node touched.
 * Returns the selected nodes (seeds first, in selection order).
 */
export async function traverse(
  session: Session,
  states: NodeStates,
  seeds: Selected[],
  p: TraverseParams,
): Promise<Map<string, Selected>> {
  const selected = new Map<string, Selected>();
  for (const s of seeds.slice(0, p.maxNodes)) selected.set(s.node.id, s);
  if (seeds.length > p.maxNodes) session.truncation.push({ kind: "max_nodes", shown: p.maxNodes, hasMore: true });
  const types = (p.edgeTypes?.length ? p.edgeTypes : [...EDGE_TYPES]).filter((t, i, a) => a.indexOf(t) === i);
  const dirs: Dir[] = p.direction === "both" ? ["out", "in"] : [p.direction];
  let frontier = [...selected.keys()];

  for (let hop = 1; hop <= p.depth && frontier.length > 0; hop++) {
    if (selected.size >= p.maxNodes) {
      session.truncation.push({ kind: "max_nodes", shown: selected.size, hasMore: true });
      break;
    }
    if (session.exhausted(true)) {
      session.markPartial("work_cap");
      break;
    }
    const candidates = new Map<string, { contributions: Array<{ parent: string; edge: EdgeState; dir: Dir; value: number }> }>();
    const perRound = Math.max(1, Math.floor((session.limits.roundStatements - 6) / dirs.length));
    for (let i = 0; i < frontier.length; i += perRound) {
      if (i > 0 && session.exhausted(true)) {
        session.markPartial("work_cap");
        break;
      }
      await expandBatch(session, states, frontier.slice(i, i + perRound), dirs, types, p, (parentId, dir, edge, neighbourId) => {
        const parent = selected.get(parentId)!;
        const c = candidates.get(neighbourId) ?? { contributions: [] };
        c.contributions.push({ parent: parentId, edge, dir, value: neighbourContribution(parent.score, edge.type, hop) });
        candidates.set(neighbourId, c);
      });
    }

    const next: Array<Selected & { priority: number }> = [];
    for (const [id, c] of candidates) {
      if (selected.has(id)) continue;
      const node = states.get(id);
      if (!node) continue;
      c.contributions.sort((a, b) => b.value - a.value || compareBytes(a.edge.id, b.edge.id));
      const best = c.contributions[0]!;
      const counterpartEdge = c.contributions.find((x) => x.edge.type === "contradicts" || x.edge.type === "supports");
      const reason: RetrievalReason = counterpartEdge
        ? { kind: "counterpart", fromId: counterpartEdge.parent, viaEdgeId: counterpartEdge.edge.id, edgeType: counterpartEdge.edge.type as "contradicts" | "supports" }
        : { kind: "neighbor", fromId: best.parent, viaEdgeId: best.edge.id, edgeType: best.edge.type, direction: best.dir, hop };
      const bonus = p.purpose === "focus" && node.frontier ? OPEN_FRONTIER_BONUS : 0;
      next.push({ node, score: c.contributions.reduce((n, x) => n + x.value, 0) + bonus, hop, reasons: [reason], priority: counterpartEdge ? 0 : 1 });
    }
    next.sort((a, b) => a.priority - b.priority || b.score - a.score || compareBytes(a.node.id, b.node.id));
    const room = p.maxNodes - selected.size;
    if (next.length > room) session.truncation.push({ kind: "max_nodes", shown: selected.size + room, hasMore: true });
    frontier = [];
    for (const n of next.slice(0, room)) {
      selected.set(n.node.id, { node: n.node, score: n.score, hop: n.hop, reasons: n.reasons });
      frontier.push(n.node.id);
    }
  }
  return selected;
}

/** Reads and resolves the incident edges of `nodeIds`, then the endpoint nodes, and reports surviving edges. */
async function expandBatch(
  session: Session,
  states: NodeStates,
  nodeIds: string[],
  dirs: Dir[],
  types: EdgeType[],
  p: TraverseParams,
  emit: (parent: string, dir: Dir, edge: EdgeState, neighbour: string) => void,
): Promise<void> {
  const need = p.fanout + 1;
  const pending: Array<{ nodeId: string; dir: Dir; window: number }> = [];
  for (const nodeId of nodeIds) for (const dir of dirs) pending.push({ nodeId, dir, window: need + deltaCountTouching(session, nodeId) });
  const done = new Map<string, Expansion>();
  const deltaIds = () => new Set(session.deltaOf("edge").map((c) => c.entityId));
  const survivors = (x: Expansion, type: EdgeType): EdgeState[] => {
    const out: EdgeState[] = [];
    for (const e of x.byType.get(type)?.items ?? []) {
      const other = x.dir === "out" ? e.targetId : e.sourceId;
      if (other === x.nodeId) continue;
      const n = states.get(other);
      if (n && passesFilters(n, p.filters)) out.push(e);
    }
    return out;
  };
  const surviving = (x: Expansion) => {
    const out: EdgeState[] = [];
    for (const t of x.byType.keys()) out.push(...survivors(x, t));
    return out.sort(compareEdgeOrder);
  };
  /**
   * A FULL window of type t may hide qualifying edges of t that rank after t's own window items. They could still enter the
   * first `need` results unless enough survivors already rank ahead of them: every higher-priority type's survivors plus
   * t's own. Filters are applied before that count, so a window whose endpoints are all filtered out is not "complete".
   */
  const starvedOf = (x: Expansion): boolean => {
    let ahead = 0;
    for (const t of [...x.byType.keys()].sort((a, b) => EDGE_PRIORITY.indexOf(a) - EDGE_PRIORITY.indexOf(b))) {
      const own = survivors(x, t).length;
      if (x.fullTypes.has(t) && ahead + own < need) return true;
      ahead += own;
    }
    return false;
  };

  let work = pending;
  for (let attempt = 0; attempt < 3 && work.length > 0; attempt++) {
    const round = new Round();
    const buffers = new Map<string, { rows: Array<Record<string, unknown>>; pending: number }>();
    const byNode = new Map<string, typeof work>();
    for (const w of work) byNode.set(w.nodeId, [...(byNode.get(w.nodeId) ?? []), w]);
    for (const [nodeId, items] of byNode) {
      const stmts = incidentEdges(session.ws, nodeId, items.map((w) => ({ dir: w.dir, window: w.window })), types);
      buffers.set(nodeId, { rows: [], pending: stmts.length });
      for (const stmt of stmts) {
        round.add(stmt, (rows) => {
          const buf = buffers.get(nodeId)!;
          if (!rows) return; // skipped by the work caps: the expansion stays incomplete
          buf.rows.push(...(rows as Array<Record<string, unknown>>));
          buf.pending -= 1;
          if (buf.pending > 0) return;
          const ids = deltaIds();
          for (const w of items) {
            const byType = new Map<EdgeType, WindowResult<EdgeState>>();
            const fullTypes = new Set<EdgeType>();
            const mine = buf.rows.filter((r) => r._dir === w.dir).map(edgeFromRow);
            for (const t of types) {
              const own = mine.filter((e) => e.type === t);
              if (own.length >= w.window) fullTypes.add(t);
              byType.set(t, resolveWindow({ live: own, window: w.window, deltaIds: ids, deltaItems: deltaEdgesOf(session, w.nodeId, w.dir, t), n: need }));
            }
            done.set(`${w.nodeId}|${w.dir}`, { nodeId: w.nodeId, dir: w.dir, window: w.window, byType, fullTypes });
          }
        });
      }
    }
    await round.run(session);
    const ex = work.map((w) => done.get(`${w.nodeId}|${w.dir}`)).filter((x): x is Expansion => !!x);
    if (ex.length < work.length) session.markPartial("work_cap");

    const endpoints = new Round();
    states.want(endpoints, ex.flatMap((x) => [...x.byType.values()].flatMap((w) => w.items.map((e) => (x.dir === "out" ? e.targetId : e.sourceId)))));
    if (endpoints.size) await endpoints.run(session);

    // A window that is inexact, or full and filtered below `fanout + 1` survivors, may hide edges: widen once per attempt.
    const next: typeof work = [];
    for (const x of ex) {
      const inexact = [...x.byType.values()].some((w) => !w.exact);
      const starved = starvedOf(x);
      if ((inexact || starved) && attempt < 2 && !session.exhausted(true)) next.push({ nodeId: x.nodeId, dir: x.dir, window: 2 * x.window + deltaCountTouching(session, x.nodeId) });
      else if (inexact || starved) session.markPartial("scan_window");
    }
    work = next;
  }

  for (const x of done.values()) {
    const list = surviving(x);
    if (list.length > p.fanout) session.truncation.push({ kind: "fanout", entityRef: { type: "node", id: x.nodeId }, shown: p.fanout, hasMore: true });
    for (const e of list.slice(0, p.fanout)) emit(x.nodeId, x.dir, e, x.dir === "out" ? e.targetId : e.sourceId);
  }
}

/** Edges among selected nodes by exact endpoint seeks (§6.2), plus delta edges, overlaid to state_r. */
export async function inducedAmong(session: Session, selectedIds: string[], prelude?: Round): Promise<EdgeState[]> {
  const ids = [...selectedIds].sort(compareBytes);
  const idSet = new Set(ids);
  // Live rows are overlaid with the delta folded by the LAST round (each round re-reads head and change rows in its own
  // snapshot), so an edge committed between rounds is reconciled against the same snapshot that returned it.
  const liveRows: EdgeState[] = [];
  const deltaEdges = session.deltaOf("edge");
  // Ordered pairs of ID blocks: ceil(N / 49)² statements instead of one per selected node.
  const blocks: string[][] = [];
  for (let i = 0; i < ids.length; i += INDUCED_BLOCK) blocks.push(ids.slice(i, i + INDUCED_BLOCK));
  const work: Array<{ stmt: Planned }> = [];
  for (const a of blocks) {
    const inA = new Set(a);
    const d = deltaEdges.filter((c) => inA.has((c.before as EdgeState | null)?.sourceId ?? "") || inA.has((c.after as EdgeState | null)?.sourceId ?? "")).length;
    for (const b of blocks) work.push({ stmt: inducedBlock(session.ws, a, b, 2 * (a.length + b.length) + d) });
  }
  const perRound = Math.max(1, session.limits.roundStatements - 6 - (prelude?.size ?? 0));
  let first = true;
  for (let i = 0; i < work.length || first; i += perRound) {
    if (!first && session.exhausted(true)) {
      session.markPartial("work_cap");
      break;
    }
    const round = first && prelude ? prelude : new Round();
    first = false;
    for (const { stmt } of work.slice(i, i + perRound)) {
      const limit = stmt.params[stmt.params.length - 1] as number;
      round.add(stmt, (rows) => {
        if (!rows) return;
        if (rows.length >= limit) session.markPartial("scan_window");
        for (const r of rows) {
          const e = edgeFromRow(r);
          if (e.sourceId !== e.targetId) liveRows.push(e);
        }
      });
    }
    await round.run(session);
    if (i + perRound >= work.length) break;
  }
  const finalDelta = session.deltaOf("edge");
  const deltaIds = new Set(finalDelta.map((c) => c.entityId));
  const found = new Map<string, EdgeState>();
  for (const e of liveRows) if (!deltaIds.has(e.id)) found.set(e.id, e);
  for (const c of finalDelta) {
    const b = c.before as EdgeState | null;
    if (b && idSet.has(b.sourceId) && idSet.has(b.targetId)) found.set(b.id, b);
  }
  return [...found.values()].sort((a, b) => compareBytes(a.id, b.id));
}

export { EDGE_PRIORITY };
