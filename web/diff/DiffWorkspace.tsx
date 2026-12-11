import { useStore as useFlowStore } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { useLocation } from "react-router";
import { changesById, changeOrder, countsByDomain, stepChange, stepRegion, type DiffRegion } from "../../src/domain/diffRegions";
import { modeGraph, targetOf, viewChanges } from "../../src/domain/diffView";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  badgeHosts,
  collapsedAggregates,
  computeVisibility,
  elidedConnections,
  lensNodes,
  shownAncestor,
  shownNodeIds,
  visibilityTotals,
  type ViewportRect,
} from "../../src/domain/diffVisibility";
import { perspectiveOf } from "../../src/domain/attribution";
import { focusView, indexGraph } from "../../src/domain/graph";
import { fitBounds } from "../../src/domain/mapCamera";
import type { Graph } from "../../src/domain/types";
import type { DiffViewState } from "../../src/domain/viewState";
import { api } from "../api";
import { GraphCanvas, type Selection } from "../components/GraphCanvas";
import { EdgeInspector, NodeInspector } from "../components/Inspector";
import { useGraphShortcuts } from "../components/useGraphShortcuts";
import { Workspace } from "../components/Workspace";
import { isEditingText } from "../labels";
import { useShell } from "../shell/ShellContext";
import { useStore } from "../store";
import { ChangeInspector, MergeCandidates, OperationInspector } from "./ChangeInspector";
import { ComparisonBar, ComparisonNotices } from "./ComparisonBar";
import { decorate } from "./decorations";
import { DiffNavigator } from "./DiffNavigator";
import { reviewOps } from "./format";
import { HistoryPanel } from "./HistoryPanel";
import { OffscreenIndicators } from "./OffscreenIndicators";
import { ReviewBar } from "./ReviewBar";
import { useComparison, useDiffModel, useVisited } from "./useComparison";
import { CaptureBadge } from "./CaptureBadge";
import { useReview } from "./useReview";
import { readCamera, writeCamera, type Runs, type RunSources } from "./useRuns";
import { parseSelection, type UpdateViewState } from "./useViewState";

export interface DiffWorkspaceProps {
  nodeId?: string;
  mapDomain: string | null;
  state: DiffViewState;
  update: UpdateViewState;
  depth: number;
  setDepth: Dispatch<SetStateAction<number>>;
  expanded: Set<string>;
  collapsed: Set<string>;
  revealed: Set<string>;
  setRevealed: Dispatch<SetStateAction<Set<string>>>;
  onToggleBranch: (id: string) => void;
  onCollapse: (id: string) => void;
  /** Focus a node, keeping the comparison. */
  onOpen: (id: string) => void;
  runs: Runs;
  /** What Back to Context records; the selection details come from the comparison here. */
  runSources: MutableRefObject<RunSources>;
}

const selectionParam = (selection: Selection) => (selection ? `${selection.kind}:${selection.id}` : undefined);
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Reports the visible rectangle in graph coordinates, after the camera settles. */
function ViewportWatcher({ onRect }: { onRect: (rect: ViewportRect) => void }) {
  const [x, y, zoom] = useFlowStore((s) => s.transform);
  const width = useFlowStore((s) => s.width);
  const height = useFlowStore((s) => s.height);
  useEffect(() => {
    if (!width || !height) return;
    const timer = setTimeout(() => onRect({ x: -x / zoom, y: -y / zoom, width: width / zoom, height: height / zoom }), 100);
    return () => clearTimeout(timer);
  }, [x, y, zoom, width, height, onRect]);
  return null;
}

/** Nodes on the shortest way up from `id` to something already shown. */
function pathToShown(graph: Graph, id: string, shown: ReadonlySet<string>): string[] {
  const index = indexGraph(graph);
  const from = new Map<string, string>();
  let frontier = [id];
  const seen = new Set(frontier);
  while (frontier.length) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const edge of index.incoming.get(current) ?? []) {
        if (seen.has(edge.sourceId)) continue;
        seen.add(edge.sourceId);
        if (shown.has(edge.sourceId)) {
          const path: string[] = [];
          for (let step: string | undefined = current; step; step = from.get(step)) path.push(step);
          return path;
        }
        from.set(edge.sourceId, current);
        next.push(edge.sourceId);
      }
    }
    frontier = next;
  }
  return [id];
}

const TICKS_KEY = (proposalId: string) => `explorer.review.ticks.${proposalId}`;
function loadTicks(proposalId: string): { seq: string; ops: string[] } | null {
  try {
    const raw = sessionStorage.getItem(TICKS_KEY(proposalId));
    return raw ? (JSON.parse(raw) as { seq: string; ops: string[] }) : null;
  } catch {
    return null;
  }
}
function saveTicks(proposalId: string, seq: string, ops: Set<string>) {
  try {
    sessionStorage.setItem(TICKS_KEY(proposalId), JSON.stringify({ seq, ops: [...ops] }));
  } catch {
    // Private mode: the selection simply is not remembered.
  }
}

export function DiffWorkspace(props: DiffWorkspaceProps) {
  const { nodeId, mapDomain, state, update, depth, setDepth, expanded, collapsed, revealed, setRevealed, runs } = props;
  const { graph: liveGraph, proposals, mutate, refresh, setNotice } = useStore();
  const location = useLocation();
  const comparison = useComparison(state, update);
  const { data } = comparison;
  const { model, regions, positions } = useDiffModel(data);
  const { visited, visit } = useVisited(data?.identity);
  const mode = state.mode ?? "diff";
  const lens = state.lens ?? "context";
  const selection = parseSelection(state.sel);
  const domain = state.domain ?? mapDomain ?? undefined;
  const proposalId = state.compare?.startsWith("input:") ? state.compare.slice("input:".length) : null;

  const [rect, setRect] = useState<ViewportRect | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const { historyPending, ackHistory } = useShell();
  useEffect(() => {
    if (!historyPending) return;
    setHistoryOpen(true);
    ackHistory();
  }, [historyPending, ackHistory]);
  const [selectedOps, setSelectedOps] = useState<Set<string>>(new Set());
  const [liveHead, setLiveHead] = useState(0);

  // A selection is a judgement about one version (§5 P7): leaving Review and coming back restores the ticks while the
  // input is unchanged; a changed input drops them, with a notice.
  const reviewSeq = data?.reviewSeq ?? null;
  // The version is the input's review seq AND the head it was read at: the same key reads, writes and clears.
  const ticksVersion = reviewSeq === null || !data ? null : `${data.basis.comparison.headSeq}.${reviewSeq}`;
  useEffect(() => {
    if (!proposalId || ticksVersion === null) {
      setSelectedOps(new Set());
      return;
    }
    const stored = loadTicks(proposalId);
    if (!stored) {
      setSelectedOps(new Set());
    } else if (stored.seq === ticksVersion) {
      setSelectedOps(new Set(stored.ops));
    } else {
      saveTicks(proposalId, ticksVersion, new Set());
      setSelectedOps(new Set());
      if (stored.ops.length > 0) setNotice("This input changed since you ticked operations; your selection was dropped.");
    }
  }, [proposalId, ticksVersion, setNotice]);
  const persistTicks = useCallback(
    (next: Set<string>) => {
      if (proposalId && ticksVersion !== null) saveTicks(proposalId, ticksVersion, next);
    },
    [proposalId, ticksVersion],
  );
  useEffect(() => setHint(null), [data?.identity, mode]);
  useEffect(() => {
    api.head().then((head) => setLiveHead(head.seq), () => undefined);
  }, [liveGraph, data]);

  const drawn = useMemo<Graph>(() => (data && model ? modeGraph(data.view, model, mode) : { nodes: [], edges: [] }), [data, model, mode]);
  const focus = useMemo(
    () => (model && nodeId && model.nodeState.has(nodeId) ? focusView(model.union, nodeId, { depth, expanded, collapsed }) : null),
    [model, nodeId, depth, expanded, collapsed],
  );
  const domainSet = useMemo(
    () => (model && domain ? new Set(model.union.nodes.filter((n) => (n.domain || "General") === domain).map((n) => n.id)) : null),
    [model, domain],
  );
  const lensSet = useMemo(() => (model ? lensNodes(model, lens) : new Set<string>()), [model, lens]);
  const scope = useMemo(() => {
    const within = focus?.visible ?? null;
    const hosts = model ? badgeHosts({ changes: model.changes, locations: model.locations, union: model.union, drawn, focus: within }) : [];
    // The focused node anchors the view even when nothing about it changed.
    const kept = new Set([...revealed, ...hosts, ...(within && nodeId ? [nodeId] : [])]);
    return { drawn, lens: lensSet, focus: within, domain: domainSet, revealed: kept };
  }, [model, drawn, lensSet, focus, domainSet, revealed, nodeId]);
  const shown = useMemo(() => shownNodeIds(scope), [scope]);
  const visibility = useMemo(
    () => (model ? computeVisibility({ ...scope, changes: model.changes, locations: model.locations, union: model.union, positions, viewport: rect }) : new Map()),
    [model, scope, positions, rect],
  );
  const live = useMemo(() => new Map((liveGraph?.nodes ?? []).map((n) => [n.id, n])), [liveGraph]);
  const writable = data?.view.coordinateTime === "live" && mode !== "before";
  const editable = useMemo(
    () => new Set(writable ? drawn.nodes.filter((n) => live.has(n.id) && !model?.nodeState.get(n.id)?.ghost).map((n) => n.id) : []),
    [writable, drawn, live, model],
  );
  const canvasGraph = useMemo<Graph>(
    () => ({
      edges: drawn.edges,
      // Titles and content stay those of the snapshot; only the layout lock follows the live map.
      nodes: drawn.nodes.map((n) => {
        const current = editable.has(n.id) ? live.get(n.id) : undefined;
        return current ? { ...n, pinned: current.pinned, x: current.x, y: current.y } : n;
      }),
    }),
    [drawn, editable, live],
  );
  const decorations = useMemo(
    () =>
      model
        ? decorate({
            model,
            drawn,
            mode,
            aggregates: collapsedAggregates(model.changes, visibility),
            elided: lens === "changes" ? elidedConnections(drawn, shown) : new Map(),
            editable,
          })
        : undefined,
    [model, drawn, mode, visibility, lens, shown, editable],
  );

  const ops = useMemo(() => {
    if (!data?.proposal) return [];
    const names = new Map(data.originalNames);
    for (const node of [...(liveGraph?.nodes ?? []), ...(model?.union.nodes ?? [])]) names.set(node.id, node.title);
    return reviewOps(data.proposal, data.review, names);
  }, [data, liveGraph, model]);

  const reload = comparison.reload;
  // A failed re-read after a decision or a conflict keeps decisions off until a read succeeds.
  const [rereadError, setRereadError] = useState<string | null>(null);
  const reread = useCallback(async () => {
    try {
      await refresh();
      setRereadError(null);
    } catch (e) {
      setRereadError(e instanceof Error ? e.message : "could not read the graph");
    }
    reload();
  }, [refresh, reload]);
  const onDecided = useCallback(
    async (message: string) => {
      await reread();
      setSelectedOps(new Set());
      persistTicks(new Set());
      if (message) setNotice(message);
    },
    [reread, setNotice, persistTicks],
  );
  const review = useReview({ proposalId, version: comparison.ready && !rereadError ? (data?.reviewSeq ?? null) : null }, ops, onDecided);
  // AC-R3: leaving Review with a dependency or perspective confirmation open drops the prompt; say that nothing was applied.
  const openPrompt = review.dependencies ? "dependency" : review.perspective ? "perspective" : null;
  const promptRef = useRef(openPrompt);
  promptRef.current = openPrompt;
  useEffect(
    () => () => {
      if (promptRef.current) setNotice(`Nothing was applied: the ${promptRef.current} confirmation was closed. Your selection is kept.`);
    },
    [setNotice],
  );

  const nameOf = useCallback(
    (id: string) => model?.union.nodes.find((n) => n.id === id)?.title ?? live.get(id)?.title ?? data?.originalNames.get(id) ?? id,
    [model, live, data],
  );

  // Back to Context needs the current selection's name and ancestors.
  const selectionDetails = useMemo(() => {
    if (!model || selection?.kind !== "node") return {};
    const index = indexGraph(model.union);
    const ancestors: string[] = [];
    let current: string | undefined = selection.id;
    while (current && ancestors.length < 6) {
      current = (index.incoming.get(current) ?? []).map((e) => e.sourceId).find((id) => !ancestors.includes(id) && id !== selection.id);
      if (current) ancestors.push(current);
    }
    return { title: nameOf(selection.id), ancestors };
    // `state.sel` stands for `selection`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, state.sel, nameOf]);
  Object.assign(props.runSources.current, { selectionTitle: selectionDetails.title, selectionAncestors: selectionDetails.ancestors });

  const focusBounds = useCallback(
    (ids: string[], duration: number) => {
      const handle = runs.camera.current;
      if (!handle) return;
      const viewport = fitBounds(
        ids.flatMap((id) => positions.get(id) ?? []),
        { width: CARD_WIDTH, height: CARD_HEIGHT },
        handle.size(),
      );
      if (viewport) handle.setViewport(viewport, reducedMotion() ? 0 : duration);
    },
    [positions, runs.camera],
  );

  const reveal = useCallback(
    (ids: string[], changeCount: number) => {
      if (!model) return;
      const hidden = ids.filter((id) => !shown.has(id) && drawn.nodes.some((n) => n.id === id));
      if (hidden.length === 0) return setHint(null);
      setRevealed((current) => new Set([...current, ...hidden.flatMap((id) => pathToShown(model.union, id, shown))]));
      const first = hidden[0]!;
      const changes = `${changeCount} ${changeCount === 1 ? "change" : "changes"}`;
      if (focus && !focus.visible.has(first)) {
        const under = shownAncestor(model.union, first, shown);
        setHint(under ? `Expanded '${nameOf(under)}' to show ${changes}` : `Showing ${changes} outside the focused branch`);
      } else if (domainSet && !domainSet.has(first)) {
        setHint(`Showing ${changes} outside the '${domain}' filter`);
      } else {
        setHint(`Revealed ${changes} hidden by the lens`);
      }
    },
    [model, shown, drawn, focus, domainSet, domain, nameOf, setRevealed],
  );

  const byId = useMemo(() => (model ? changesById(model) : new Map()), [model]);
  const order = useMemo(() => changeOrder(regions), [regions]);
  // Where previous/next starts from. Kept ahead of the URL so quick key presses do not repeat a step.
  const cursor = useRef(state.change);
  useEffect(() => {
    cursor.current = state.change;
  }, [state.change]);

  /** A programmatic jump: remembers where the reader was, reveals what is needed, then moves. */
  const jump = useCallback(
    (changeId: string, nodeIds: string[], changeCount: number) => {
      const item = byId.get(changeId);
      if (!item) return;
      const target = targetOf(item.change);
      const patch: Partial<DiffViewState> = { change: changeId, op: undefined, sel: selectionParam(target) };
      visit(changeId);
      cursor.current = changeId;
      const where = visibility.get(changeId);
      if (where?.state === "filtered" && where.by === "mode") {
        setHint(`Not drawn in ${mode === "before" ? "Before" : "After"} — switch to Diff to locate it.`);
        update(patch);
        return;
      }
      const ctx = runs.start();
      reveal(nodeIds, changeCount);
      update({ ...patch, ctx });
      focusBounds(nodeIds, 250);
    },
    [byId, visit, visibility, mode, update, runs, reveal, focusBounds],
  );

  const goToChange = useCallback((changeId: string) => jump(changeId, model?.locations.get(changeId) ?? [], 1), [jump, model]);
  const goToRegion = useCallback(
    (region: DiffRegion) => {
      const first = region.changeIds[0] ?? region.crossReferenceIds[0];
      if (first) jump(first, region.nodeIds, region.changeIds.length);
    },
    [jump],
  );
  const step = useCallback(
    (delta: 1 | -1) => {
      const next = stepChange(order, cursor.current, delta);
      if (next) goToChange(next);
    },
    [order, goToChange],
  );
  const stepToRegion = useCallback(
    (delta: 1 | -1) => {
      const region = stepRegion(regions, cursor.current, delta);
      if (region) goToRegion(region);
    },
    [regions, goToRegion],
  );
  const focusChanges = () => {
    const region = regions.find((r) => state.change && r.changeIds.includes(state.change)) ?? regions[0];
    if (region) goToRegion(region);
  };

  const exists = useCallback(
    (target: { kind: "node" | "edge"; id: string }) =>
      target.kind === "node"
        ? Boolean(model?.nodeState.has(target.id) || live.has(target.id))
        : Boolean(model?.edgeState.has(target.id) || liveGraph?.edges.some((e) => e.id === target.id)),
    [model, live, liveGraph],
  );
  const goBack = useCallback(() => {
    const result = runs.back(exists);
    if (!result) return;
    setHint(null);
    if (result.notice) setNotice(result.notice);
  }, [runs, exists, setNotice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditingText(e.target) || historyOpen) return;
      const key = e.key.toLowerCase();
      if (key === "j" || key === "k") {
        e.preventDefault();
        (e.shiftKey ? stepToRegion : step)(key === "j" ? 1 : -1);
      } else if (key === "b" && runs.canBack) {
        e.preventDefault();
        goBack();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, stepToRegion, goBack, runs.canBack, historyOpen]);

  const selectedLive = selection?.kind === "node" && editable.has(selection.id) ? live.get(selection.id) : undefined;
  const select = useCallback((next: Selection) => update({ sel: selectionParam(next), change: undefined, op: undefined }), [update]);

  useGraphShortcuts(
    useMemo(
      () => ({
        addChild: () => document.getElementById("quick-add-title")?.focus(),
        toggleFrontier: () => {
          if (selectedLive) void mutate(() => (selectedLive.frontier ? api.clearFrontier(selectedLive.id) : api.setFrontier(selectedLive.id, {})));
        },
        remove: () => {
          if (selectedLive && confirm(`Delete "${selectedLive.title}"?`)) void mutate(() => api.deleteNode(selectedLive.id)).then(() => select(null));
        },
        open: () => selection?.kind === "node" && props.onOpen(selection.id),
        escape: () => (historyOpen ? setHistoryOpen(false) : select(null)),
        deeper: () => nodeId && setDepth((d) => Math.min(d + 1, 8)),
        shallower: () => nodeId && setDepth((d) => Math.max(d - 1, 1)),
      }),
      // `state.sel` stands for `selection`.
      [selectedLive, mutate, select, historyOpen, nodeId, setDepth, state.sel, props.onOpen],
    ),
  );

  // Camera: saved, else the URL's change or selection, else the first region, else the neighbourhood.
  const cameraId = data ? `diff.${data.identity}.${location.pathname}` : null;
  const saved = cameraId ? readCamera(cameraId) : undefined;
  const onReady = () => {
    const handle = runs.camera.current;
    if (!handle || !model) return;
    if (runs.restore.current) {
      handle.setViewport(runs.restore.current, 0);
      runs.restore.current = null;
      return;
    }
    if (saved) return;
    const edge = selection?.kind === "edge" ? model.union.edges.find((e) => e.id === selection.id) : undefined;
    const ids =
      (state.change ? model.locations.get(state.change) : undefined) ??
      (edge ? [edge.sourceId, edge.targetId] : selection ? [selection.id] : undefined) ??
      (regions[0]?.nodeIds.length ? regions[0].nodeIds : undefined) ??
      [nodeId ?? [...shown][0] ?? ""];
    focusBounds(ids, 0);
  };

  useEffect(() => {
    if (!cameraId) return;
    const save = () => {
      const handle = runs.camera.current;
      if (handle) writeCamera(cameraId, handle.getViewport());
    };
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [cameraId, runs.camera]);

  const openInput = (id: string) =>
    update({ view: "diff", compare: `input:${id}`, from: undefined, to: undefined, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined, sel: undefined, ctx: runs.start() });
  const exploration = () => update({ view: "map" });
  const history = historyOpen && (
    <HistoryPanel
      onClose={() => setHistoryOpen(false)}
      onCompare={(from, to) => {
        setHistoryOpen(false);
        update({ view: "diff", compare: `rev:${from}..${to}`, from: undefined, to: undefined, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined });
      }}
    />
  );

  if (!data || !model || !liveGraph) {
    return (
      <main className="page">
        <p className="muted" data-testid="comparison-status">{comparison.unavailable ?? comparison.error ?? (state.compare ? "Loading comparison…" : "No comparison selected.")}</p>
        <div className="row">
          {comparison.error && <button type="button" className="btn small" onClick={comparison.reload}>Retry</button>}
          <button type="button" className="btn small" onClick={exploration}>Exploration view</button>
          <button type="button" className="btn small" onClick={() => setHistoryOpen(true)}>History</button>
        </div>
        {history}
      </main>
    );
  }

  const { view } = data;
  const isSinceLastSeen = view.comparison.kind === "since-last-seen";
  const stale =
    (view.comparison.kind === "input" && view.coordinateTime === "live" && liveHead > view.comparison.headSeq) ||
    (isSinceLastSeen && liveHead > view.comparison.contextSeq);
  const reviewContext = data.proposal ? { proposal: data.proposal, ops, review } : null;
  const blockedOp = state.op ? ops.find((o) => o.op.id === state.op) : undefined;
  const entity = selection ? (selection.kind === "node" ? model.nodeState : model.edgeState).get(selection.id) : undefined;
  const selectedEdge = selection?.kind === "edge" && writable ? liveGraph.edges.find((e) => e.id === selection.id) : undefined;
  const annotated = Boolean(entity && (entity.changes.length || entity.ghost || entity.historicalOnly));

  const inspector = blockedOp && reviewContext ? (
    <OperationInspector key={`${blockedOp.op.id}|${data.reviewSeq}`} reviewOp={blockedOp} context={reviewContext} />
  ) : selection && entity ? (
    <>
      {(annotated || (!selectedLive && !selectedEdge)) && (
        <ChangeInspector model={model} selection={selection} state={entity} currentChange={state.change} context={reviewContext} />
      )}
      {selectedLive && (
        <NodeInspector
          key={selectedLive.id}
          node={selectedLive}
          graph={liveGraph}
          mutate={mutate}
          onSelectNode={(id) => select({ kind: "node", id })}
          onCenterNode={(id) => focusBounds([id], 250)}
          onDeleted={() => select(null)}
        />
      )}
      {selectedEdge && <EdgeInspector key={selectedEdge.id} edge={selectedEdge} graph={liveGraph} mutate={mutate} onDeleted={() => select(null)} />}
    </>
  ) : (
    <div className="inspector muted small">
      <p>Select a change in the list or a node on the map. Viewing never accepts anything.</p>
      <ul className="plain kbd-list">
        <li><kbd>J</kbd> <kbd>K</kbd> next / previous change</li>
        <li><kbd>⇧J</kbd> <kbd>⇧K</kbd> next / previous region</li>
        <li><kbd>B</kbd> back to context</li>
      </ul>
    </div>
  );

  return (
    <>
      <Workspace
        className="diff-workspace"
        graph={liveGraph}
        selection={selection}
        mutate={mutate}
        onSelect={select}
        emptyInspector={null}
        inspector={inspector}
        aside={
          <>
          {(nodeId || selection?.kind === "node") && (
            <div className="row wrap view-actions">
              {selection?.kind === "node" && selection.id !== nodeId && (
                <button type="button" className="btn small ghost" onClick={() => props.onOpen(selection.id)}>Focus</button>
              )}
              {nodeId && selection?.kind === "node" && (
                <button type="button" className="btn small ghost" onClick={() => props.onCollapse(selection.id)}>Collapse</button>
              )}
              {nodeId && (
                <>
                  <span className="muted small">Depth</span>
                  <button type="button" className="btn small ghost" aria-label="Less depth" onClick={() => setDepth((d) => Math.max(d - 1, 1))}>−</button>
                  <span>{depth}</span>
                  <button type="button" className="btn small ghost" aria-label="More depth" onClick={() => setDepth((d) => Math.min(d + 1, 8))}>+</button>
                </>
              )}
            </div>
          )}
          {data.proposal?.proposal.capture && data.proposal.proposal.status === "open" && (
            <p className="muted small"><CaptureBadge clientName={data.proposal.proposal.capture.clientName} /> Review it like any other draft. Nothing changes until you accept.</p>
          )}
          {data.proposal?.proposal.status === "open" && (
            <MergeCandidates
              candidates={data.proposal.proposal.mergeCandidates}
              nameOf={(id) => data.proposal?.mergeTargets.find((n) => n.id === id)?.title ?? data.proposal?.graph.nodes.find((n) => n.id === id)?.title ?? nameOf(id)}
              onSelect={(id) => select({ kind: "node", id })}
              disabled={review.busy}
              perspectivesOf={(candidate) => {
                const draft = data.proposal?.graph.nodes.find((n) => n.id === candidate.proposedNodeId);
                const existing = data.proposal?.mergeTargets.find((n) => n.id === candidate.existingNodeId) ?? data.proposal?.graph.nodes.find((n) => n.id === candidate.existingNodeId);
                return draft && existing ? { proposed: perspectiveOf(draft.claimAttribution), existing: perspectiveOf(existing.claimAttribution) } : null;
              }}
              onResolve={(candidate, decision, confirm) => review.resolveMerge(candidate.proposedNodeId, candidate.existingNodeId, decision, confirm)}
            />
          )}
          </>
        }
        toolbar={
          <>
            <ComparisonBar
              view={view}
              basis={data.review}
              changes={model.changes}
              totals={visibilityTotals(visibility)}
              state={state}
              update={update}
              onFocusChanges={focusChanges}
              onBack={runs.canBack ? goBack : null}
              onOpenHistory={() => setHistoryOpen(true)}
              onExploration={exploration}
              onMarkSeen={
                isSinceLastSeen && view.comparison.contextSeq > view.comparison.beforeSeq
                  ? () =>
                      void api.ackLastSeen(view.comparison.contextSeq).then(
                        () => setNotice(`Marked as seen up to rev ${view.comparison.contextSeq}.`),
                        (e: Error) => setNotice(e.message),
                      )
                  : null
              }
            />
            {(comparison.error || rereadError) && (
              <div className="review-alert conflict" role="alert" data-testid="reread-failed">
                <span>Could not read the latest version of this input ({comparison.error ?? rereadError}). Decisions stay off until it loads.</span>
                <button type="button" className="btn small" onClick={() => void reread()}>Retry reading</button>
              </div>
            )}
            {(ops.length > 0 || review.conflict || review.error) && (
              <ReviewBar
                review={review}
                ops={ops}
                selected={selectedOps}
                nameOf={nameOf}
                onShowPending={state.layer === "accepted" || state.part || state.segment ? () => update({ layer: "pending", part: undefined, segment: undefined }) : null}
              />
            )}
          </>
        }
        leftSidebar={
          <DiffNavigator
            model={model}
            regions={regions}
            visibility={visibility}
            currentChange={state.change}
            currentOp={state.op}
            visited={visited}
            ops={ops}
            showsPending={state.layer !== "accepted" && !state.part && !state.segment}
            selectedOps={selectedOps}
            onToggleOps={(ids) =>
              setSelectedOps((current) => {
                const next = new Set(current);
                const remove = ids.every((id) => next.has(id));
                for (const id of ids) {
                  if (remove) next.delete(id);
                  else next.add(id);
                }
                persistTicks(next);
                return next;
              })
            }
            onSelectChange={goToChange}
            onSelectRegion={goToRegion}
            onStepChange={step}
            onStepRegion={stepToRegion}
            onSelectBlocked={(opId) => {
              // A conflicted operation names its entity on the operation, not in the preview's list.
              const entityId =
                data.review.blockedReviewOps.find((b) => b.opId === opId)?.entityId ?? ops.find((o) => o.op.id === opId)?.op.conflict?.entityId;
              const target = entityId && model.nodeState.has(entityId) ? entityId : null;
              const ctx = target ? runs.start() : state.ctx;
              update({ op: opId, change: undefined, sel: undefined, ctx });
              if (target) {
                reveal([target], 1);
                focusBounds([target], 250);
              }
            }}
            domains={[...countsByDomain(model)].sort((a, b) => a[0].localeCompare(b[0]))}
            domain={state.domain}
            onDomain={(next) => update({ domain: next })}
            awaiting={proposals.filter((p) => p.id !== proposalId).map((p) => ({ id: p.id, name: p.sourceName, ...(p.capture ? { capture: p.capture } : {}) }))}
            onOpenInput={openInput}
          />
        }
        canvas={
          <>
            <GraphCanvas
              key={`${nodeId ?? mapDomain ?? "all"}|${data.identity}|${runs.restoreSeq}`}
              graph={canvasGraph}
              visible={shown}
              positions={positions}
              decorations={decorations}
              hiddenBelow={focus?.hiddenBelow}
              collapsed={nodeId ? collapsed : undefined}
              focusId={nodeId}
              selection={selection}
              camera={runs.camera}
              autoFit={false}
              initialViewport={runs.restore.current ?? saved}
              onReady={onReady}
              onCameraChange={(viewport, byUser) => {
                if (byUser) runs.userMoved.current = true;
                if (cameraId) writeCamera(cameraId, viewport);
              }}
              onSelect={select}
              onOpen={props.onOpen}
              onConnect={(sourceId, targetId) => {
                if (editable.has(sourceId) && editable.has(targetId)) void mutate(() => api.createEdge({ sourceId, targetId, type: "led_to" }));
              }}
              onNodeMove={(id, x, y) => {
                if (editable.has(id)) void mutate(() => api.updateNode(id, { x, y }));
              }}
              onToggleBranch={nodeId ? props.onToggleBranch : undefined}
            >
              <ViewportWatcher onRect={setRect} />
              <OffscreenIndicators regions={regions} visibility={visibility} locations={model.locations} positions={positions} onJump={goToRegion} />
            </GraphCanvas>
            <div className="canvas-notices">
              {hint && <p className="comparison-banner" role="status" data-testid="reveal-hint">{hint}</p>}
              <ComparisonNotices
                view={view}
                blockedCount={ops.filter((o) => o.blocked).length}
                changeCount={viewChanges(view).length}
                state={state}
                update={update}
                headSeq={liveHead}
                onRetarget={
                  stale
                    ? isSinceLastSeen
                      ? () => update({ from: String(view.comparison.beforeSeq), to: String(liveHead) }, { push: true })
                      : comparison.reload
                    : null
                }
              />
            </div>
          </>
        }
      />
      {history}
    </>
  );
}
