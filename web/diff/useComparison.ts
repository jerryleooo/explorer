import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComparisonView } from "../../src/domain/comparisonView";
import { resolvePositions } from "../../src/domain/diffPositions";
import { groupChanges } from "../../src/domain/diffRegions";
import { buildDiffView } from "../../src/domain/diffView";
import type { Point } from "../../src/domain/diffVisibility";
import type { Graph, ProposalView } from "../../src/domain/types";
import type { DiffViewState } from "../../src/domain/viewState";
import { api } from "../api";
import { useStore } from "../store";
import type { UpdateViewState } from "./useViewState";

interface Loaded {
  key: string;
  /** Stable name of the comparison, independent of layer, mode and lens. */
  identity: string;
  view: ComparisonView;
  /** For inputs, the all-layers view: the shared placement basis and both layer totals. */
  basis: ComparisonView;
  proposal: ProposalView | null;
  /** Review version everything here was read at; null outside inputs. */
  reviewSeq: number | null;
  /** The all-layers view of an input, even while looking at its original proposal or one commit. */
  review: ComparisonView;
  /** Titles from the immutable original proposal, so rejected drafts keep their names. */
  originalNames: Map<string, string>;
}

export interface Comparison {
  data: Loaded | null;
  error: string | null;
  unavailable: string | null;
  loading: boolean;
  /** False while what is displayed is older than what was asked for. */
  ready: boolean;
  reload: () => void;
}

const inputId = (compare: string | undefined) => (compare?.startsWith("input:") ? compare.slice("input:".length) : null);

export function comparisonIdentity(compare: string, state: Pick<DiffViewState, "part" | "segment">, view: ComparisonView): string {
  if (compare === "last_seen") return `last_seen:${view.comparison.beforeSeq}..${view.comparison.contextSeq}`;
  return `${compare}${state.part ? `:${state.part}` : ""}${state.segment ? `:r${state.segment}` : ""}`;
}

/** Loads one ComparisonView for the URL. Reads only. */
export function useComparison(state: DiffViewState, update: UpdateViewState): Comparison {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const loadedKey = useRef<string | null>(null);

  const active = state.view === "diff" && Boolean(state.compare);
  const layer = state.layer ?? "all";
  const subView = Boolean(state.part || state.segment);
  const key = active ? [state.compare, subView ? "" : layer, state.part, state.segment, state.from, state.to, tick].join("|") : null;

  useEffect(() => {
    if (!key || !state.compare) return;
    if (loadedKey.current === key) return;
    loadedKey.current = null;
    let cancelled = false;
    const compare = state.compare;
    const query = (withLayer: string | null) => {
      const params = new URLSearchParams({ compare });
      if (withLayer) params.set("layer", withLayer);
      if (state.part) params.set("part", state.part);
      if (state.segment) params.set("segment", state.segment);
      if (compare === "last_seen") {
        if (state.from) params.set("from", state.from);
        if (state.to) params.set("to", state.to);
      }
      return params.toString();
    };
    const proposalId = inputId(compare);
    setLoading(true);
    setError(null);
    const layered = proposalId && !subView && layer !== "all";
    const read = () =>
      Promise.all([
        api.comparisonView(query(null)),
        layered ? api.comparisonView(query(layer)) : Promise.resolve(null),
        proposalId ? api.proposalDiff(proposalId) : Promise.resolve(null),
        proposalId && subView ? api.comparisonView(new URLSearchParams({ compare }).toString()) : Promise.resolve(null),
      ]);
    // Several requests make up one screen, so they must agree on the head and review version.
    const readTogether = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await read();
        const versions = new Set(
          [result[0], result[1], result[3]].flatMap((v) => (v && !("available" in v) && v.inputReview ? [`${v.comparison.headSeq}:${v.inputReview.seq}`] : [])),
        );
        if (versions.size <= 1) return result;
      }
      throw new Error("This input kept changing while it was read. Retry.");
    };
    readTogether().then(
      ([basis, selected, diff, whole]) => {
        if (cancelled) return;
        setLoading(false);
        const view = selected ?? basis;
        if ("available" in basis || "available" in view) {
          setData(null);
          setUnavailable("History not available for this input (created before revision tracking)");
          return;
        }
        setUnavailable(null);
        const originalNames = new Map<string, string>();
        for (const entry of diff?.available ? (diff.proposed?.entries ?? []) : []) {
          const locator = entry.after ?? entry.before;
          if (!locator) continue;
          if ("context" in locator) originalNames.set(locator.nodeId, locator.title);
          if ("source" in locator) {
            originalNames.set(locator.source.nodeId, locator.source.title);
            originalNames.set(locator.target.nodeId, locator.target.title);
          }
        }
        const identity = comparisonIdentity(compare, state, basis);
        const review = whole && !("available" in whole) ? whole : basis;
        const loaded = { identity, view, basis, review, originalNames, proposal: basis.inputReview?.proposal ?? null, reviewSeq: basis.inputReview?.seq ?? null };
        // Pin a freshly resolved "since last seen" range so reload and links keep it.
        if (compare === "last_seen" && !(state.from && state.to)) {
          const from = String(basis.comparison.beforeSeq);
          const to = String(basis.comparison.contextSeq);
          loadedKey.current = [compare, subView ? "" : layer, state.part, state.segment, from, to, tick].join("|");
          setData({ ...loaded, key: loadedKey.current });
          update({ from, to }, { push: false });
          return;
        }
        loadedKey.current = key;
        setData({ ...loaded, key });
      },
      (err: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "comparison failed");
      },
    );
    return () => {
      cancelled = true;
    };
    // `key` covers every state field read above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const wanted = state.compare === "last_seen" ? "last_seen:" : state.compare;
  const current = active && data && wanted && data.identity.startsWith(wanted) ? data : null;
  const ready = Boolean(current && current.key === key);
  return { data: current, error: active ? error : null, unavailable: active ? unavailable : null, loading, ready, reload };
}

const positionKey = (identity: string) => `explorer.pos.${identity}`;

function readCache(identity: string): Map<string, Point> {
  try {
    return new Map(JSON.parse(sessionStorage.getItem(positionKey(identity)) ?? "[]") as Array<[string, Point]>);
  } catch {
    return new Map();
  }
}

/** Union graph, regions and positions for the loaded comparison. */
export function useDiffModel(data: Loaded | null) {
  const { graph: liveGraph } = useStore();
  const model = useMemo(() => (data ? buildDiffView(data.view) : null), [data]);
  const basisModel = useMemo(() => (data ? (data.basis === data.view ? model : buildDiffView(data.basis)) : null), [data, model]);
  const regions = useMemo(() => (model ? groupChanges(model) : []), [model]);

  const positions = useMemo(() => {
    if (!data || !model || !basisModel) return new Map<string, Point>();
    const merge = (a: Graph, b: Graph): Graph => {
      const nodes = new Map([...b.nodes, ...a.nodes].map((n) => [n.id, n]));
      const edges = new Map([...b.edges, ...a.edges].map((e) => [e.id, e]));
      return { nodes: [...nodes.values()], edges: [...edges.values()] };
    };
    const resolved = resolvePositions({
      union: merge(basisModel.union, model.union),
      before: merge(data.basis.before, data.view.before),
      after: merge(data.basis.after, data.view.after),
      coordinateTime: data.basis.coordinateTime,
      live: new Map((liveGraph?.nodes ?? []).map((n) => [n.id, n])),
      cache: readCache(data.identity),
    });
    sessionStorage.setItem(positionKey(data.identity), JSON.stringify([...resolved.cache]));
    return resolved.positions;
  }, [data, model, basisModel, liveGraph]);

  return { model, basisModel, regions, positions };
}

const visitedKey = (identity: string) => `explorer.visited.${identity}`;

/** Reading aid only: never a decision and never an acknowledgement. */
export function useVisited(identity: string | undefined) {
  const [visited, setVisited] = useState<Set<string>>(new Set());
  useEffect(() => {
    try {
      setVisited(new Set(identity ? (JSON.parse(localStorage.getItem(visitedKey(identity)) ?? "[]") as string[]) : []));
    } catch {
      setVisited(new Set());
    }
  }, [identity]);
  const visit = useCallback(
    (changeId: string) => {
      if (!identity) return;
      setVisited((previous) => {
        if (previous.has(changeId)) return previous;
        const next = new Set(previous).add(changeId);
        localStorage.setItem(visitedKey(identity), JSON.stringify([...next]));
        return next;
      });
    },
    [identity],
  );
  return { visited, visit };
}
