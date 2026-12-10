import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { PERSPECTIVE_BUCKETS, PERSPECTIVE_SHORT_LABEL, matchesPerspective } from "../../src/domain/attribution";
import { ancestorPath, focusView } from "../../src/domain/graph";
import type { CameraContext } from "../../src/domain/mapCamera";
import { NODE_TYPES, type NodeType } from "../../src/domain/types";
import { filterView } from "../../src/domain/viewFilter";
import { api } from "../api";
import { GraphCanvas, type Selection } from "../components/GraphCanvas";
import { ImportPanel } from "../components/ImportPanel";
import { MapSidebar } from "../components/MapSidebar";
import { DIFF_PANEL_MIN_VIEWPORT, useMediaQuery, ConversationPanel, usePanelLayout } from "../conversation/ConversationPanel";
import { useGraphShortcuts } from "../components/useGraphShortcuts";
import { ShortcutHelp, Workspace } from "../components/Workspace";
import { focusPath, inputPath, watchInteraction } from "../diff/arrival";
import { ArrivalBanner } from "../diff/ArrivalBanner";
import { DiffWorkspace } from "../diff/DiffWorkspace";
import { HistoryPanel } from "../diff/HistoryPanel";
import { readCamera, useRuns, writeCamera, type RunSources } from "../diff/useRuns";
import { parseSelection, useViewState } from "../diff/useViewState";
import { WhatsChangedChip } from "../diff/WhatsChanged";
import { NODE_TYPE_LABEL } from "../labels";
import { usePerspective } from "../perspective";
import { useStore } from "../store";

export function GraphPage() {
  const { nodeId, domain: rawDomain } = useParams();
  const mapDomain = rawDomain ? decodeURIComponent(rawDomain) : null;
  const isFocusMode = Boolean(nodeId);

  const { graph, proposals, sources, aiExtraction, mutate, refresh, setNotice, setArrival } = useStore();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // Opened from an answer: the revision that answer was grounded on, so a changed or removed claim is not mistaken for what was quoted.
  const answeredAt = Number(searchParams.get("at"));
  const [headSeq, setHeadSeq] = useState<number | null>(null);
  useEffect(() => {
    if (!Number.isInteger(answeredAt) || answeredAt <= 0) return;
    let cancelled = false;
    void api.head().then((h) => !cancelled && setHeadSeq(h.seq)).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [answeredAt]);
  const [viewState, update] = useViewState();
  const isDiff = viewState.view === "diff";
  // While a comparison is in the URL, the selection lives there too, so both views share it.
  const urlSelection = isDiff || Boolean(viewState.compare);
  const { filter: perspective, setFilter: setPerspective, withPerspective } = usePerspective();

  const [depth, setDepth] = useState(2);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [onlyFrontiers, setOnlyFrontiers] = useState(false);
  const [localSelection, setLocalSelection] = useState<Selection>(nodeId ? { kind: "node", id: nodeId } : null);
  const selection: Selection = urlSelection ? parseSelection(viewState.sel) : localSelection;
  const setSelection = useCallback(
    (next: Selection) => {
      if (urlSelection) update({ sel: next ? `${next.kind}:${next.id}` : undefined, change: undefined, op: undefined });
      else setLocalSelection(next);
    },
    [urlSelection, update],
  );
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [showHistory, setShowHistory] = useState(false);
  const [centerTarget, setCenterTarget] = useState<{ id: string; seq: number } | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [exploring, setExploring] = useState(false);
  const panel = usePanelLayout();
  // Below this width the Diff workspace keeps the canvas usable by showing the conversation as a rail.
  const narrow = useMediaQuery(`(max-width: ${DIFF_PANEL_MIN_VIEWPORT - 1}px)`);
  // On a narrow window the panel is a rail that opens as a drawer; this choice is not the saved desktop layout.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const diffPanel = narrow ? { ...panel, collapsed: !drawerOpen, setCollapsed: (c: boolean | ((v: boolean) => boolean)) => setDrawerOpen(!(typeof c === "function" ? c(!drawerOpen) : c)) } : panel;

  const [newTitle, setNewTitle] = useState("");
  const [newType, setNewType] = useState<NodeType>("question");
  const [newDomain, setNewDomain] = useState("");

  // Back to Context hands over the state the next route must keep instead of resetting.
  const restored = useRef<CameraContext | null>(null);
  const applyContext = useCallback((context: CameraContext) => {
    setExpanded(new Set(context.expanded));
    setCollapsed(new Set(context.collapsed));
    setRevealed(new Set(context.revealed));
    setLocalSelection(context.selection);
  }, []);
  const onRestore = useCallback(
    (context: CameraContext) => {
      applyContext(context);
      restored.current = new URL(context.path, window.location.origin).pathname === window.location.pathname ? null : context;
    },
    [applyContext],
  );
  const runSources = useRef<RunSources>({ selection: null, focusId: null, collapsed, expanded, revealed });
  const runs = useRuns(runSources, onRestore);

  useEffect(() => {
    if (restored.current) {
      applyContext(restored.current);
      restored.current = null;
    } else if (nodeId) {
      setLocalSelection({ kind: "node", id: nodeId });
      setExpanded(new Set());
      setCollapsed(new Set());
      setRevealed(new Set());
    } else if (graph) {
      const scoped = mapDomain ? graph.nodes.filter((n) => (n.domain || "General") === mapDomain) : graph.nodes;
      const matching = scoped.filter((n) => matchesPerspective(n.claimAttribution, perspective));
      const preferred = matching.find((n) => n.frontier) ?? matching[0];
      setLocalSelection(preferred ? { kind: "node", id: preferred.id } : null);
    }
  }, [nodeId, mapDomain]);

  const domains = useMemo(() => [...new Set((graph?.nodes ?? []).map((n) => n.domain).filter(Boolean))].sort(), [graph]);
  const focusNode = nodeId ? graph?.nodes.find((n) => n.id === nodeId) : undefined;
  const activeDomain = isFocusMode ? (focusNode ? focusNode.domain || "General" : null) : mapDomain;

  const focusResult = useMemo(
    () => (graph && nodeId ? focusView(graph, nodeId, { depth, expanded, collapsed }) : null),
    [graph, nodeId, depth, expanded, collapsed],
  );

  const { visible, laidOut } = useMemo(() => {
    if (!graph) return { visible: new Set<string>(), laidOut: new Set<string>() };
    let scope: ReadonlySet<string>;
    if (isFocusMode && focusResult) {
      scope = focusResult.visible;
    } else if (mapDomain) {
      scope = new Set(graph.nodes.filter((n) => (n.domain || "General") === mapDomain).map((n) => n.id));
    } else {
      scope = new Set(graph.nodes.map((n) => n.id));
    }
    return filterView(graph.nodes, scope, { onlyFrontiers, perspective, selectedId: selection?.kind === "node" ? selection.id : null });
  }, [graph, isFocusMode, focusResult, mapDomain, onlyFrontiers, perspective, selection]);

  const path = useMemo(() => (graph && nodeId ? ancestorPath(graph, nodeId) : []), [graph, nodeId]);
  const titleOf = (id: string) => graph?.nodes.find((n) => n.id === id)?.title ?? "";
  const selectedNode = selection?.kind === "node" ? graph?.nodes.find((n) => n.id === selection.id) : undefined;

  const centerNode = useCallback(
    (id: string) => {
      setSelection({ kind: "node", id });
      setCenterTarget((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
    },
    [setSelection],
  );
  const openNode = useCallback((id: string) => navigate(focusPath(id, location.search)), [navigate, location.search]);
  const openWithRun = useCallback(
    (target: string) => {
      const ctx = runs.start();
      const path = withPerspective(target);
      navigate(ctx ? `${path}${path.includes("?") ? "&" : "?"}ctx=${ctx}` : path);
    },
    [runs, navigate, withPerspective],
  );

  // In Diff, the workspace below overwrites the selection details from the comparison.
  runSources.current = {
    selection,
    focusId: nodeId ?? null,
    collapsed,
    expanded,
    revealed,
    selectionTitle: selectedNode?.title,
    selectionAncestors: graph && selectedNode ? ancestorPath(graph, selectedNode.id).filter((id) => id !== selectedNode.id).reverse() : undefined,
  };

  const toggleBranch = useCallback((id: string) => {
    setCollapsed((c) => {
      if (!c.has(id)) return c;
      const next = new Set(c);
      next.delete(id);
      return next;
    });
    setExpanded((e) => new Set(e).add(id));
  }, []);

  const collapseNode = useCallback((id: string) => {
    setExpanded((e) => {
      const next = new Set(e);
      next.delete(id);
      return next;
    });
    setCollapsed((c) => new Set(c).add(id));
  }, []);
  const collapseSelected = () => {
    if (selectedNode) collapseNode(selectedNode.id);
  };

  const handleExploreNext = useCallback(
    async (targetId: string) => {
      setExploring(true);
      const interrupted = watchInteraction();
      try {
        const proposal = await api.exploreNext(targetId, aiExtraction);
        await refresh();
        if (interrupted()) setArrival(proposal);
        else navigate(withPerspective(inputPath(proposal.id)));
      } catch (e) {
        setNotice(`Explore next failed: ${(e as Error).message}`);
      } finally {
        interrupted();
        setExploring(false);
      }
    },
    [aiExtraction, navigate, refresh, setNotice, setArrival, withPerspective],
  );

  const handleCreateNode = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const domainValue = newDomain.trim() || (activeDomain && activeDomain !== "General" ? activeDomain : "");
    const created = await mutate(() => api.createNode({ type: newType, title: newTitle, domain: domainValue }));
    if (created) {
      setNewTitle("");
      setShowAddModal(false);
      centerNode(created.node.id);
    }
  };

  useGraphShortcuts(
    useMemo(
      () => (isDiff ? {} : {
        addChild: () => document.getElementById("quick-add-title")?.focus(),
        toggleFrontier: () => {
          if (selectedNode) void mutate(() => (selectedNode.frontier ? api.clearFrontier(selectedNode.id) : api.setFrontier(selectedNode.id, {})));
        },
        open: () => selectedNode && openNode(selectedNode.id),
        remove: () => {
          if (selection?.kind === "edge") void mutate(() => api.deleteEdge(selection.id)).then(() => setSelection(null));
          else if (selectedNode && confirm(`Delete "${selectedNode.title}"?`)) {
            void mutate(() => api.deleteNode(selectedNode.id)).then(() => {
              if (nodeId && selectedNode.id === nodeId) navigate(withPerspective("/map"));
              else setSelection(null);
            });
          }
        },
        escape: () => {
          if (showAddModal) setShowAddModal(false);
          else if (showImportModal) setShowImportModal(false);
          else setSelection(null);
        },
        deeper: () => isFocusMode && setDepth((d) => Math.min(d + 1, 8)),
        shallower: () => isFocusMode && setDepth((d) => Math.max(d - 1, 1)),
      }),
      [isDiff, selectedNode, selection, setSelection, mutate, navigate, openNode, nodeId, isFocusMode, showAddModal, showImportModal, withPerspective],
    ),
  );

  const contextCandidate = selectedNode
    ? { key: `node:${selectedNode.id}`, label: selectedNode.title, nodeIds: [selectedNode.id], domain: selectedNode.domain || undefined }
    : activeDomain && activeDomain !== "General"
      ? { key: `domain:${activeDomain}`, label: activeDomain, domain: activeDomain }
      : null;
  if (!graph) return <main className="page"><p className="muted">Loading…</p></main>;
  if (isDiff) {
    return (
      <DiffWorkspace
        nodeId={nodeId}
        mapDomain={mapDomain}
        state={viewState}
        update={update}
        depth={depth}
        setDepth={setDepth}
        expanded={expanded}
        collapsed={collapsed}
        revealed={revealed}
        setRevealed={setRevealed}
        onToggleBranch={toggleBranch}
        onCollapse={collapseNode}
        onOpen={openNode}
        runs={runs}
        runSources={runSources}
        conversationWidth={narrow || diffPanel.collapsed ? 44 : panel.width}
        conversation={(openInput) => <ConversationPanel layout={diffPanel} contextCandidate={contextCandidate} drawer={narrow} onReview={(id) => { setDrawerOpen(false); openInput(id); }} />}
      />
    );
  }
  if (isFocusMode && focusResult && focusResult.visible.size === 0) {
    return (
      <main className="page">
        <p>This node no longer exists. <Link to="/">Back to frontiers</Link></p>
      </main>
    );
  }

  const exploreTargetId = selectedNode?.id ?? nodeId ?? graph.nodes.find((n) => visible.has(n.id))?.id;
  const visibleNodes = graph.nodes.filter((n) => visible.has(n.id));
  const frontierCount = visibleNodes.filter((n) => n.frontier !== null).length;
  const cameraId = viewState.compare ? `map.${viewState.compare}.${location.pathname}` : null;
  const savedCamera = cameraId ? readCamera(cameraId) : undefined;
  const goBack = () => {
    const result = runs.back((target) =>
      target.kind === "node" ? graph.nodes.some((n) => n.id === target.id) : graph.edges.some((e) => e.id === target.id),
    );
    if (result?.notice) setNotice(result.notice);
  };
  const perspectiveStatus = perspective && (
    <span className="muted small" role="status">
      Showing {visibleNodes.length} of {laidOut.size} nodes · Perspective:{" "}
      {PERSPECTIVE_BUCKETS.filter((b) => perspective.has(b)).map((b) => PERSPECTIVE_SHORT_LABEL[b]).join(", ")} ·{" "}
      <button className="link" onClick={() => setPerspective(null)}>Show all</button>
    </span>
  );

  return (
    <>
      {Number.isInteger(answeredAt) && answeredAt > 0 && headSeq !== null && headSeq > answeredAt && (
        <p className="notice small" role="status" data-testid="answer-revision-note">
          This claim was quoted in an answer given at revision {answeredAt}. The map is now at revision {headSeq}, so it may have changed since.
        </p>
      )}
      <Workspace
        graph={graph}
        selection={selection}
        mutate={mutate}
        onSelect={setSelection}
        onCenterNode={centerNode}
        onExploreNext={(id) => void handleExploreNext(id)}
        emptyInspector={<ShortcutHelp />}
        conversationWidth={panel.collapsed ? 44 : panel.width}
        conversation={<ConversationPanel layout={panel} contextCandidate={contextCandidate} />}
        leftSidebar={
          <MapSidebar
            graph={graph}
            sources={sources}
            activeDomain={activeDomain}
            onlyFrontiers={onlyFrontiers}
            onSelectDomain={(domain) => {
              setOnlyFrontiers(false);
              navigate(withPerspective(domain ? `/map/${encodeURIComponent(domain)}` : "/map"));
            }}
            onSelectFrontier={(id) => {
              if (visible.has(id)) centerNode(id);
              else openNode(id);
            }}
            onToggleOnlyFrontiers={() => setOnlyFrontiers((v) => !v)}
            perspective={perspective}
            onPerspectiveChange={setPerspective}
            onOpenImport={() => setShowImportModal(true)}
          />
        }
        toolbar={
          <>
            <div className="row grow" style={{ minWidth: 0 }}>
              {isFocusMode ? (
                <nav className="breadcrumbs" aria-label="Exploration path">
                  {path.map((id, i) => (
                    <span key={id}>
                      {i > 0 && <span className="sep">›</span>}
                      {id === nodeId ? <strong>{titleOf(id)}</strong> : <Link to={focusPath(id, location.search)}>{titleOf(id)}</Link>}
                    </span>
                  ))}
                </nav>
              ) : (
                <div className="row">
                  <strong>{mapDomain ?? "All maps"}</strong>
                  {perspectiveStatus || (
                    <span className="muted small">
                      {visibleNodes.length} nodes · {frontierCount} frontiers
                    </span>
                  )}
                </div>
              )}
              {isFocusMode && perspectiveStatus}
              {proposals.length > 0 && (
                <button type="button" onClick={() => openWithRun(inputPath(proposals[0]!.id))} className="pending-pill">
                  ✦ {proposals.length} pending review →
                </button>
              )}
              <ArrivalBanner onOpen={openWithRun} />
            </div>
            <div className="row">
              {runs.canBack && <button className="btn small" onClick={goBack}>← Back to context</button>}
              <button
                className="btn small ghost"
                onClick={() => (viewState.compare ? update({ view: "diff" }) : openWithRun("/map?view=diff&compare=last_seen"))}
              >
                Changes
              </button>
              <button className="btn small ghost" onClick={() => setShowHistory(true)}>History</button>
              <button className="btn small" onClick={() => setShowAddModal(true)}>+ Node</button>
              {exploreTargetId && (
                <button
                  className="btn primary small"
                  disabled={exploring}
                  onClick={() => void handleExploreNext(exploreTargetId)}
                >
                  {exploring ? "Exploring…" : "✦ Explore next layer"}
                </button>
              )}
              {selectedNode && selectedNode.id !== nodeId && (
                <button className="btn ghost small" onClick={() => openNode(selectedNode.id)}>Focus</button>
              )}
              {isFocusMode && selectedNode && (
                <button className="btn ghost small" onClick={collapseSelected}>Collapse</button>
              )}
              {isFocusMode && (
                <>
                  <span className="muted small">Depth</span>
                  <button className="btn ghost small" onClick={() => setDepth((d) => Math.max(d - 1, 1))} aria-label="Less depth">−</button>
                  <span>{depth}</span>
                  <button className="btn ghost small" onClick={() => setDepth((d) => Math.min(d + 1, 8))} aria-label="More depth">+</button>
                </>
              )}
            </div>
          </>
        }
        canvas={
          <>
          <GraphCanvas
            key={`${nodeId ? `focus-${nodeId}` : `map-${mapDomain ?? "all"}`}-${runs.restoreSeq}`}
            camera={runs.camera}
            initialViewport={runs.restore.current ?? savedCamera}
            onReady={() => {
              if (!runs.restore.current) return;
              runs.camera.current?.setViewport(runs.restore.current, 0);
              runs.restore.current = null;
            }}
            onCameraChange={(viewport, byUser) => {
              if (byUser) runs.userMoved.current = true;
              if (cameraId) writeCamera(cameraId, viewport);
            }}
            graph={graph}
            visible={visible}
            laidOut={laidOut}
            hiddenBelow={focusResult?.hiddenBelow}
            collapsed={isFocusMode ? collapsed : undefined}
            focusId={nodeId}
            selection={selection}
            centerTarget={centerTarget}
            onSelect={setSelection}
            onOpen={openNode}
            onConnect={(sourceId, targetId) => void mutate(() => api.createEdge({ sourceId, targetId, type: "led_to" }))}
            onNodeMove={(id, x, y) => void mutate(() => api.updateNode(id, { x, y }))}
            onToggleBranch={isFocusMode ? toggleBranch : undefined}
          />
          <div className="canvas-notices">
            <WhatsChangedChip onOpen={openWithRun} />
          </div>
          </>
        }
      />

      {showHistory && (
        <HistoryPanel
          onClose={() => setShowHistory(false)}
          onCompare={(from, to) => {
            setShowHistory(false);
            openWithRun(`/map?view=diff&compare=rev:${from}..${to}`);
          }}
        />
      )}

      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <div className="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>Create node</h3>
            <form className="stack" onSubmit={handleCreateNode}>
              <label className="field">
                <span>Title</span>
                <input autoFocus value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="A question, hypothesis, or finding…" />
              </label>
              <div className="row">
                <label className="field grow">
                  <span>Type</span>
                  <select value={newType} onChange={(e) => setNewType(e.target.value as NodeType)}>
                    {NODE_TYPES.map((t) => (
                      <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
                    ))}
                  </select>
                </label>
                <label className="field grow">
                  <span>Domain</span>
                  <input
                    list="add-node-domains"
                    value={newDomain}
                    onChange={(e) => setNewDomain(e.target.value)}
                    placeholder={activeDomain && activeDomain !== "General" ? activeDomain : "Optional"}
                  />
                  <datalist id="add-node-domains">
                    {domains.map((d) => (
                      <option key={d} value={d} />
                    ))}
                  </datalist>
                </label>
              </div>
              <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
                <button className="btn ghost" type="button" onClick={() => setShowAddModal(false)}>Cancel</button>
                <button className="btn primary" type="submit" disabled={!newTitle.trim()}>Create</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showImportModal && (
        <div className="modal-backdrop" onClick={() => setShowImportModal(false)}>
          <div className="modal-card wide" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>Import research material</h3>
              <button className="btn ghost small" type="button" onClick={() => setShowImportModal(false)}>×</button>
            </div>
            <ImportPanel domains={domains} />
          </div>
        </div>
      )}
    </>
  );
}
