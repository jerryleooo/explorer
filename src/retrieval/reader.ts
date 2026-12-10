import type { FrontierState } from "../domain/types";
import type { Planned, Session } from "./session";
import { anchorFromRow, anchorWindow, nodeFromRow, nodesByIds, type AnchorState, type NodeState } from "./statements";
import { compareBytes } from "./tokenize";

/** A round under construction: statements plus the callbacks that consume their rows after the delta is folded. */
export class Round {
  private readonly items: Array<{ p: Planned; cb: (rows: unknown[] | null) => void }> = [];

  add(p: Planned, cb: (rows: unknown[] | null) => void): this {
    this.items.push({ p, cb });
    return this;
  }

  get size(): number {
    return this.items.length;
  }

  async run(session: Session): Promise<void> {
    const results = await session.round(this.items.map((i) => i.p));
    this.items.forEach((item, n) => item.cb(results[n]?.rows ?? null));
  }
}

/** `state_r` of nodes, cached for a call. `null` = not visible at r (R6: indistinguishable from nonexistent). */
export class NodeStates {
  readonly states = new Map<string, NodeState | null>();
  /** IDs whose live read was skipped by the work caps: their state is unknown, not absent. */
  readonly unknown = new Set<string>();

  constructor(private readonly session: Session) {}

  has(id: string): boolean {
    return this.states.has(id);
  }

  get(id: string): NodeState | null {
    return this.states.get(id) ?? null;
  }

  /** Adds the statements that read `ids` (those not cached yet) to `round`. */
  want(round: Round, ids: Iterable<string>): void {
    const need = [...new Set(ids)].filter((id) => !this.states.has(id));
    if (!need.length) return;
    const ws = this.session.ws;
    for (const stmt of nodesByIds(ws, need)) {
      const chunkIds = stmt.params.slice(1) as string[];
      round.add(stmt, (rows) => {
        if (!rows) {
          for (const id of chunkIds) this.unknown.add(id);
          return;
        }
        const live = new Map((rows as unknown[]).map((r) => {
          const n = nodeFromRow(r);
          return [n.id, n] as const;
        }));
        for (const id of chunkIds) this.states.set(id, this.resolve(id, live.get(id) ?? null));
      });
    }
  }

  private resolve(id: string, live: NodeState | null): NodeState | null {
    const s = this.session;
    const base = s.stateOf<NodeState>("node", id, live);
    if (!base) return null;
    const frontier = s.stateOf<FrontierState>("frontier", id, live?.frontier ?? null);
    return { ...base, frontier };
  }

  /** Re-derives cached states after more change rows were folded in (a later round saw a newer delta). */
  refresh(): void {
    // States are resolved at read time from the same snapshot as their delta, so they never need refreshing:
    // a later delta only adds entities with seq greater than every row folded when this state was resolved.
  }
}

export const byId = (a: { id: string }, b: { id: string }): number => compareBytes(a.id, b.id);

export interface WindowResult<T> {
  items: T[];
  exact: boolean;
}

/**
 * The cutoff rule (§6.2): a window of the `W` smallest live IDs, overlaid with the delta of the same snapshot, is exact
 * for the first `n` items of `state_r` iff the window was not full, or at least `n` surviving items have `id <= c`
 * where `c` is the largest live ID in the window.
 */
export function resolveWindow<T extends { id: string }>(args: {
  live: T[];
  window: number;
  /** Every ID that has a change row after r (their live rows are replaced by state_r). */
  deltaIds: ReadonlySet<string>;
  /** `state_r` of delta entities that belong to this window (e.g. incident to the node). */
  deltaItems: T[];
  n: number;
}): WindowResult<T> {
  const kept = args.live.filter((t) => !args.deltaIds.has(t.id));
  const items = [...kept, ...args.deltaItems].sort(byId);
  if (args.live.length < args.window) return { items, exact: true };
  const c = args.live.reduce((max, t) => (max === null || compareBytes(t.id, max) > 0 ? t.id : max), null as string | null)!;
  const within = items.filter((t) => compareBytes(t.id, c) <= 0);
  if (within.length >= args.n) return { items: within, exact: true };
  return { items: within, exact: false };
}

/** Anchors owned by `nodeId` at r: first `n` by anchor id, exactness by the cutoff rule. */
export class AnchorWindows {
  readonly result = new Map<string, WindowResult<AnchorState>>();
  private readonly window = new Map<string, number>();

  constructor(private readonly session: Session) {}

  private deltaAnchorsOf(nodeId: string): { ids: Set<string>; items: AnchorState[]; touching: number } {
    const ids = new Set<string>();
    const items: AnchorState[] = [];
    let touching = 0;
    for (const c of this.session.deltaOf("anchor")) {
      ids.add(c.entityId);
      const before = c.before as AnchorState | null;
      const after = c.after as AnchorState | null;
      if (before?.nodeId === nodeId) {
        items.push(before);
        touching++;
      } else if (after?.nodeId === nodeId) touching++;
    }
    return { ids, items, touching };
  }

  /** Plans the read of node `nodeId`'s first `n` anchors. `n` = 32 for rescoring, k + 1 for evidence. */
  want(round: Round, nodeId: string, n: number, wideningFrom?: number, essential = false): void {
    const prev = this.result.get(nodeId);
    if (prev?.exact) return;
    const { touching } = this.deltaAnchorsOf(nodeId);
    const w = wideningFrom ? 2 * wideningFrom + touching : n + 1 + touching;
    this.window.set(nodeId, w);
    round.add(essential ? { ...anchorWindow(this.session.ws, nodeId, w), essential: true } : anchorWindow(this.session.ws, nodeId, w), (rows) => {
      if (!rows) return;
      const { ids, items } = this.deltaAnchorsOf(nodeId);
      const live = (rows as unknown[]).map(anchorFromRow);
      this.result.set(nodeId, resolveWindow({ live, window: w, deltaIds: ids, deltaItems: items, n }));
    });
  }

  /** Nodes whose window is known but not exact (to be re-read wider in a later round). */
  inexact(): Array<{ nodeId: string; window: number }> {
    return [...this.result].filter(([, r]) => !r.exact).map(([nodeId]) => ({ nodeId, window: this.window.get(nodeId)! }));
  }
}
