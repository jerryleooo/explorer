import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { ancestorPath, focusView } from "../../src/domain/graph";
import { NODE_TYPES, type GraphDiff, type NodeType } from "../../src/domain/types";
import {
  computeLayout,
  emptyDiffRollup,
  normalizeDomain,
  popNavigationContext,
  pushNavigationContext,
  type CameraViewport,
  type ComparisonMode,
  type DiffRollupSummary,
  type GraphLens,
  type MapViewMode,
  type NavigationContextSnapshot,
  type SemanticZoomLevel,
} from "../../src/layout";
import { api } from "../api";
import { GraphCanvas, type CameraCommand, type Selection } from "../components/GraphCanvas";
import { ImportPanel } from "../components/ImportPanel";
import { MapSidebar } from "../components/MapSidebar";
import { useGraphShortcuts } from "../components/useGraphShortcuts";
import { ShortcutHelp, Workspace } from "../components/Workspace";
import { NODE_TYPE_LABEL } from "../labels";
import { useStore } from "../store";

const LEVEL_ZOOM_TARGET: Record<SemanticZoomLevel, number> = {
  L1_global: 0.24,
  L2_cluster: 0.48,
  L3_branch: 0.90,
  L4_detail: 1.32,
};

const LEVEL_LABEL: Record<SemanticZoomLevel, string> = {
  L1_global: "L1 Global",
  L2_cluster: "L2 Clusters",
  L3_branch: "L3 Branch",
  L4_detail: "L4 Detail",
};

export function GraphPage() {
  const { nodeId, domain: rawDomain } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const mapDomain = rawDomain ? decodeURIComponent(rawDomain) : null;
  const isFocusMode = Boolean(nodeId);

  const { graph, proposals, sources, aiExtraction, mutate, persistLayout, refresh, setNotice } = useStore();
  const navigate = useNavigate();

  const initialView = (searchParams.get("view") as MapViewMode | null) ?? "exploration";
  const layoutOverrideParam = searchParams.get("layout") as "hybrid_spine" | "radial_sector" | "dagre_legacy" | null;
  const themeParam = searchParams.get("theme");

  const [viewMode, setViewMode] = useState<MapViewMode>(
    ["exploration", "diff", "frontier", "knowledge"].includes(initialView) ? initialView : "exploration",
  );
  const [comparisonMode, setComparisonMode] = useState<ComparisonMode>("diff");
  const [lens, setLens] = useState<GraphLens>("full");
  const [semanticLevel, setSemanticLevel] = useState<SemanticZoomLevel>(() => {
    const paramLvl = searchParams.get("level") as SemanticZoomLevel | null;
    if (paramLvl && ["L1_global", "L2_cluster", "L3_branch", "L4_detail"].includes(paramLvl)) return paramLvl;
    return "L3_branch";
  });

  const [depth, setDepth] = useState(2);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [onlyFrontiers, setOnlyFrontiers] = useState(false);
  const [selection, setSelection] = useState<Selection>(nodeId ? { kind: "node", id: nodeId } : null);
  const [centerTarget, setCenterTarget] = useState<{ id: string; seq: number } | null>(null);
  const [cameraCommand, setCameraCommand] = useState<CameraCommand | null>(null);
  const [contextStack, setContextStack] = useState<NavigationContextSnapshot[]>([]);
  const [diff, setDiff] = useState<GraphDiff | null>(null);
  const [diffRollup, setDiffRollup] = useState<DiffRollupSummary>(() => emptyDiffRollup());
  const [regionIndex, setRegionIndex] = useState(0);
  const [headSeq, setHeadSeq] = useState<number | null>(null);

  const [showAddModal, setShowAddModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [exploring, setExploring] = useState(false);

  const [newTitle, setNewTitle] = useState("");
  const [newType, setNewType] = useState<NodeType>("question");
  const [newDomain, setNewDomain] = useState("");

  const viewportRef = useRef<CameraViewport>({ x: 40, y: 40, zoom: 0.9 });

  // Optional ?theme=light|dark override (respects system color-scheme by default)
  useEffect(() => {
    if (themeParam === "dark" || themeParam === "light") {
      document.documentElement.dataset.theme = themeParam;
    } else {
      delete document.documentElement.dataset.theme;
    }
    return () => {
      delete document.documentElement.dataset.theme;
    };
  }, [themeParam]);

  // Load #6 head revision and active diff (pure read — never advances last_seen cursor!)
  useEffect(() => {
    let cancelled = false;
    api
      .getHead()
      .then(async (head) => {
        if (cancelled) return;
        setHeadSeq(head.seq);
        if (head.seq > 0) {
          const from = head.seq > 1 ? head.seq - 1 : "baseline";
          const d = await api.diffRevisions(from, "head");
          if (!cancelled) setDiff(d);
        } else {
          setDiff(null);
        }
      })
      .catch(() => {
        // Ignore if revision schema is not initialized yet
      });
    return () => {
      cancelled = true;
    };
  }, [graph]);

  useEffect(() => {
    if (nodeId) {
      setSelection((prev) => (prev?.kind === "node" && prev.id === nodeId ? prev : { kind: "node", id: nodeId }));
    } else if (graph) {
      setSelection((prev) => {
        if (prev) return prev;
        const scoped = mapDomain
          ? graph.nodes.filter((n) => normalizeDomain(n.domain) === normalizeDomain(mapDomain))
          : graph.nodes;
        const preferred = scoped.find((n) => n.frontier) ?? scoped[0];
        return preferred ? { kind: "node", id: preferred.id } : null;
      });
    }
  }, [nodeId, mapDomain, graph]);

  const domains = useMemo(() => [...new Set((graph?.nodes ?? []).map((n) => n.domain).filter(Boolean))].sort(), [graph]);
  const focusNode = nodeId ? graph?.nodes.find((n) => n.id === nodeId) : undefined;
  const activeDomain = isFocusMode ? (focusNode ? normalizeDomain(focusNode.domain) : null) : mapDomain;
  const path = useMemo(() => (graph && nodeId ? ancestorPath(graph, nodeId) : []), [graph, nodeId]);

  const titleOf = (id: string) => graph?.nodes.find((n) => n.id === id)?.title ?? "";
  const selectedNode = selection?.kind === "node" ? graph?.nodes.find((n) => n.id === selection.id) : undefined;

  const issueCameraCommand = useCallback((cmd: Omit<CameraCommand, "seq">) => {
    setCameraCommand((prev) => ({ ...cmd, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const captureSnapshot = useCallback(
    (label: string): NavigationContextSnapshot => ({
      camera: { ...viewportRef.current },
      semanticLevel,
      viewMode,
      activeDomain: mapDomain,
      focusId: nodeId ?? null,
      depth,
      expanded: [...expanded],
      collapsed: [...collapsed],
      selectedNodeId: selection?.kind === "node" ? selection.id : null,
      breadcrumbPath: path,
      lens,
      comparisonMode,
      label,
    }),
    [semanticLevel, viewMode, mapDomain, nodeId, depth, expanded, collapsed, selection, path, lens, comparisonMode],
  );

  const pushCurrentContext = useCallback(
    (label: string) => {
      setContextStack((prev) => pushNavigationContext(prev, captureSnapshot(label)));
    },
    [captureSnapshot],
  );

  const handleBackToContext = useCallback(() => {
    if (!graph || contextStack.length === 0) return;
    const { nextStack, recovery } = popNavigationContext(contextStack, graph, diff);
    setContextStack(nextStack);
    if (!recovery) return;

    const snap = recovery.snapshot;
    setViewMode(snap.viewMode);
    setSemanticLevel(snap.semanticLevel);
    setDepth(snap.depth);
    setExpanded(new Set(snap.expanded));
    setCollapsed(new Set(snap.collapsed));
    setLens(snap.lens);
    setComparisonMode(snap.comparisonMode);
    setSelection(recovery.recoveredSelectedNodeId ? { kind: "node", id: recovery.recoveredSelectedNodeId } : null);

    if (recovery.recoveredFocusId) {
      navigate(`/graph/${recovery.recoveredFocusId}`);
    } else if (snap.activeDomain) {
      navigate(`/map/${encodeURIComponent(snap.activeDomain)}`);
    } else {
      navigate("/map");
    }

    issueCameraCommand({ kind: "set_viewport", viewport: snap.camera });
    if (recovery.notice) setNotice(recovery.notice);
  }, [graph, contextStack, diff, navigate, issueCameraCommand, setNotice]);

  const handleFitAll = useCallback(() => {
    pushCurrentContext("Before Fit All");
    setSemanticLevel("L1_global");
    issueCameraCommand({ kind: "fit_all" });
  }, [pushCurrentContext, issueCameraCommand]);

  const handleJumpLevel = useCallback(
    (targetLevel: SemanticZoomLevel) => {
      setSemanticLevel(targetLevel);
      issueCameraCommand({ kind: "set_zoom", zoom: LEVEL_ZOOM_TARGET[targetLevel] });
    },
    [issueCameraCommand],
  );

  const centerNode = useCallback(
    (id: string) => {
      pushCurrentContext(`Before focusing ${id}`);
      setSelection({ kind: "node", id });
      if (semanticLevel === "L1_global" || semanticLevel === "L2_cluster") {
        setSemanticLevel("L3_branch");
      }
      setCenterTarget((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
    },
    [pushCurrentContext, semanticLevel],
  );

  const handleDrillCluster = useCallback(
    (domain: string, repNodeId: string) => {
      pushCurrentContext(`Overview (${domain})`);
      setSemanticLevel("L2_cluster");
      if (domain !== "Unassigned") {
        navigate(`/map/${encodeURIComponent(domain)}`);
      }
      if (repNodeId) {
        setSelection({ kind: "node", id: repNodeId });
        issueCameraCommand({ kind: "center_node", nodeId: repNodeId, zoom: LEVEL_ZOOM_TARGET.L2_cluster });
      } else {
        issueCameraCommand({ kind: "set_zoom", zoom: LEVEL_ZOOM_TARGET.L2_cluster });
      }
    },
    [pushCurrentContext, navigate, issueCameraCommand],
  );

  const handleDrillBranch = useCallback(
    (anchorNodeId: string) => {
      pushCurrentContext("Cluster view");
      setSemanticLevel("L3_branch");
      setSelection({ kind: "node", id: anchorNodeId });
      navigate(`/graph/${anchorNodeId}`);
      issueCameraCommand({ kind: "center_node", nodeId: anchorNodeId, zoom: LEVEL_ZOOM_TARGET.L3_branch });
    },
    [pushCurrentContext, navigate, issueCameraCommand],
  );

  const handleJumpPortal = useCallback(
    (targetNodeId: string) => {
      pushCurrentContext("Cross-link origin");
      setSemanticLevel("L3_branch");
      setSelection({ kind: "node", id: targetNodeId });
      navigate(`/graph/${targetNodeId}`);
      issueCameraCommand({ kind: "center_node", nodeId: targetNodeId, zoom: LEVEL_ZOOM_TARGET.L3_branch });
    },
    [pushCurrentContext, navigate, issueCameraCommand],
  );

  const focusDiffRegion = useCallback(
    (idx: number) => {
      if (!graph || diffRollup.regions.length === 0) return;
      const safeIdx = ((idx % diffRollup.regions.length) + diffRollup.regions.length) % diffRollup.regions.length;
      const region = diffRollup.regions[safeIdx]!;
      pushCurrentContext(`Before region ${safeIdx + 1}`);
      setRegionIndex(safeIdx);
      setSemanticLevel("L3_branch");

      // Expand any collapsed ancestors blocking the target node with a non-destructive notice
      const ancPath = ancestorPath(graph, region.primaryNodeId);
      const uncollapsed = ancPath.filter((anc) => collapsed.has(anc));
      if (uncollapsed.length > 0) {
        setCollapsed((prev) => {
          const next = new Set(prev);
          for (const anc of uncollapsed) next.delete(anc);
          return next;
        });
        setNotice(`Temporarily expanded ${uncollapsed.length} collapsed ancestor(s) to reveal change in ${region.domain}.`);
      }

      setSelection({ kind: "node", id: region.primaryNodeId });
      navigate(`/graph/${region.primaryNodeId}?view=diff`);
      issueCameraCommand({ kind: "center_node", nodeId: region.primaryNodeId, zoom: LEVEL_ZOOM_TARGET.L3_branch });
    },
    [graph, diffRollup.regions, collapsed, pushCurrentContext, navigate, issueCameraCommand, setNotice],
  );

  const handleSwitchView = useCallback(
    (nextView: MapViewMode) => {
      setViewMode(nextView);
      const nextParams = new URLSearchParams(searchParams);
      if (nextView === "exploration") nextParams.delete("view");
      else nextParams.set("view", nextView);
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const handleTidyBranch = useCallback(async () => {
    if (!graph) return;
    const rootId = selectedNode?.id ?? nodeId ?? graph.nodes[0]?.id;
    if (!rootId) return;
    const res = computeLayout({ graph, mode: "tidy_branch", branchRootId: rootId });
    const updates = res.changedIds
      .map((id) => {
        const p = res.positions.get(id);
        return p ? { id, x: p.x, y: p.y } : null;
      })
      .filter((u): u is { id: string; x: number; y: number } => u !== null);
    if (updates.length > 0) {
      await persistLayout(updates, true);
      setNotice(`Tidied local branch (${updates.length} unpinned nodes; pinned nodes preserved).`);
    } else {
      setNotice("Local branch is already tidy (pinned nodes held in place).");
    }
  }, [graph, selectedNode, nodeId, persistLayout, setNotice]);

  const handleTidyFullMap = useCallback(async () => {
    if (!graph) return;
    const res = computeLayout({ graph, mode: "tidy_full" });
    const updates = res.changedIds
      .map((id) => {
        const p = res.positions.get(id);
        return p ? { id, x: p.x, y: p.y } : null;
      })
      .filter((u): u is { id: string; x: number; y: number } => u !== null);
    if (updates.length > 0) {
      await persistLayout(updates, true);
      setNotice(`Tidied full map (${updates.length} unpinned nodes; all pinned nodes held fixed).`);
    } else {
      setNotice("Map layout is already tidy.");
    }
  }, [graph, persistLayout, setNotice]);

  const toggleBranch = useCallback((id: string) => {
    setCollapsed((c) => {
      if (!c.has(id)) return c;
      const next = new Set(c);
      next.delete(id);
      return next;
    });
    setExpanded((e) => new Set(e).add(id));
  }, []);

  const collapseSelected = () => {
    if (!selectedNode) return;
    setExpanded((e) => {
      const next = new Set(e);
      next.delete(selectedNode.id);
      return next;
    });
    setCollapsed((c) => new Set(c).add(selectedNode.id));
  };

  const handleExploreNext = useCallback(
    async (targetId: string) => {
      setExploring(true);
      try {
        const proposal = await api.exploreNext(targetId, aiExtraction);
        await refresh();
        navigate(`/proposals/${proposal.id}`);
      } catch (e) {
        setNotice(`Explore next failed: ${(e as Error).message}`);
      } finally {
        setExploring(false);
      }
    },
    [aiExtraction, navigate, refresh, setNotice],
  );

  const handleCreateNode = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const domainValue = newDomain.trim() || (activeDomain && activeDomain !== "Unassigned" && activeDomain !== "General" ? activeDomain : "");
    const created = await mutate(() => api.createNode({ type: newType, title: newTitle, domain: domainValue }));
    if (created) {
      setNewTitle("");
      setShowAddModal(false);
      centerNode(created.node.id);
    }
  };

  useGraphShortcuts(
    useMemo(
      () => ({
        addChild: () => document.getElementById("quick-add-title")?.focus(),
        toggleFrontier: () => {
          if (selectedNode) void mutate(() => (selectedNode.frontier ? api.clearFrontier(selectedNode.id) : api.setFrontier(selectedNode.id, {})));
        },
        open: () => selectedNode && navigate(`/graph/${selectedNode.id}`),
        remove: () => {
          if (selection?.kind === "edge") void mutate(() => api.deleteEdge(selection.id)).then(() => setSelection(null));
          else if (selectedNode && confirm(`Delete "${selectedNode.title}"?`)) {
            void mutate(() => api.deleteNode(selectedNode.id)).then(() => {
              if (nodeId && selectedNode.id === nodeId) navigate("/map");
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
      [selectedNode, selection, mutate, navigate, nodeId, isFocusMode, showAddModal, showImportModal],
    ),
  );

  if (!graph) return <main className="page"><p className="muted">Loading…</p></main>;
  if (isFocusMode && nodeId && !graph.nodes.some((n) => n.id === nodeId)) {
    return (
      <main className="page">
        <p>This node no longer exists. <Link to="/">Back to frontiers</Link></p>
      </main>
    );
  }

  const focusResult = nodeId ? focusView(graph, nodeId, { depth, expanded, collapsed }) : null;
  const exploreTargetId = selectedNode?.id ?? nodeId ?? graph.nodes[0]?.id;
  const frontierCount = graph.nodes.filter((n) => n.frontier !== null).length;

  return (
    <>
      <Workspace
        graph={graph}
        selection={selection}
        mutate={mutate}
        onSelect={setSelection}
        onCenterNode={centerNode}
        onExploreNext={(id) => void handleExploreNext(id)}
        emptyInspector={<ShortcutHelp />}
        leftSidebar={
          <MapSidebar
            graph={graph}
            sources={sources}
            activeDomain={activeDomain}
            onlyFrontiers={onlyFrontiers}
            onSelectDomain={(domain) => {
              setOnlyFrontiers(false);
              navigate(domain ? `/map/${encodeURIComponent(domain)}` : "/map");
            }}
            onSelectFrontier={(id) => {
              if (semanticLevel === "L1_global" || semanticLevel === "L2_cluster") {
                setSemanticLevel("L3_branch");
              }
              centerNode(id);
            }}
            onToggleOnlyFrontiers={() => setOnlyFrontiers((v) => !v)}
            onOpenImport={() => setShowImportModal(true)}
          />
        }
        toolbar={
          <div className="toolbar-stack">
            <div className="row grow" style={{ minWidth: 0, width: "100%" }}>
              <div className="view-switcher" role="tablist" aria-label="Map views">
                {(["exploration", "diff", "frontier", "knowledge"] as const).map((vm) => (
                  <button
                    key={vm}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === vm}
                    data-view-tab={vm}
                    className={`view-tab${viewMode === vm ? " active" : ""}`}
                    onClick={() => handleSwitchView(vm)}
                  >
                    {vm === "exploration"
                      ? "Exploration"
                      : vm === "diff"
                        ? `Diff${diffRollup.totalUnique > 0 ? ` (${diffRollup.totalUnique})` : ""}`
                        : vm === "frontier"
                          ? "Frontier"
                          : "Knowledge"}
                  </button>
                ))}
              </div>

              <div className="grow" style={{ minWidth: 0 }}>
                {isFocusMode ? (
                  <nav className="breadcrumbs" aria-label="Exploration path">
                    {path.map((id, i) => (
                      <span key={id}>
                        {i > 0 && <span className="sep">›</span>}
                        {id === nodeId ? <strong>{titleOf(id)}</strong> : <Link to={`/graph/${id}`}>{titleOf(id)}</Link>}
                      </span>
                    ))}
                  </nav>
                ) : (
                  <div className="row">
                    <strong>{mapDomain ?? "All maps"}</strong>
                    <span className="muted small">
                      {graph.nodes.length} nodes · {frontierCount} frontiers
                      {headSeq !== null ? ` · rev ${headSeq}` : ""}
                    </span>
                  </div>
                )}
              </div>

              {proposals.length > 0 && (
                <Link to={`/proposals/${proposals[0]!.id}`} className="pending-pill">
                  ✦ {proposals.length} pending →
                </Link>
              )}

              <div className="row">
                <button className="btn small" onClick={() => setShowAddModal(true)}>+ Node</button>
                {exploreTargetId && (
                  <button
                    className="btn primary small"
                    disabled={exploring}
                    onClick={() => void handleExploreNext(exploreTargetId)}
                  >
                    {exploring ? "Exploring…" : "✦ Explore"}
                  </button>
                )}
                <button className="btn ghost small" onClick={() => void handleTidyBranch()} title="Tidy local unpinned branch (respects pins)">
                  Tidy Branch
                </button>
                <button className="btn ghost small" onClick={() => void handleTidyFullMap()} title="Tidy full map (holds all pinned nodes fixed)">
                  Tidy Map
                </button>
                {selectedNode && selectedNode.id !== nodeId && (
                  <button className="btn ghost small" onClick={() => { pushCurrentContext("Before Focus"); navigate(`/graph/${selectedNode.id}`); }}>
                    Focus
                  </button>
                )}
                {selectedNode && (
                  <button className="btn ghost small" onClick={collapseSelected} title="Collapse descendants of selected node">
                    Collapse
                  </button>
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
            </div>

            {viewMode === "diff" && (
              <div className="diff-toolbar" data-diff-toolbar>
                <div className="segmented" role="group" aria-label="Comparison mode">
                  {(["before", "diff", "after"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      data-comparison-mode={m}
                      className={`seg-btn${comparisonMode === m ? " active" : ""}`}
                      onClick={() => setComparisonMode(m)}
                    >
                      {m === "before" ? "Before" : m === "diff" ? "Diff" : "After"}
                    </button>
                  ))}
                </div>
                <div className="segmented" role="group" aria-label="Graph lens">
                  {(["full", "changes_context", "changes_only"] as const).map((l) => (
                    <button
                      key={l}
                      type="button"
                      data-graph-lens={l}
                      className={`seg-btn${lens === l ? " active" : ""}`}
                      onClick={() => setLens(l)}
                    >
                      {l === "full" ? "Full Map" : l === "changes_context" ? "Changes + Context" : "Changes Only"}
                    </button>
                  ))}
                </div>
                <span className="muted small" data-diff-counts>
                  {diff ? `${diff.label} · ` : "No revisions yet · "}
                  Visible {diffRollup.visibleUnique} · Hidden {diffRollup.hiddenUnique} · Total {diffRollup.totalUnique}
                </span>
                {diffRollup.regions.length > 0 && (
                  <div className="row" style={{ marginLeft: "auto" }}>
                    <button type="button" className="btn small" data-focus-changes onClick={() => focusDiffRegion(regionIndex)}>
                      Focus Changes ({regionIndex + 1}/{diffRollup.regions.length})
                    </button>
                    <button type="button" className="btn ghost small" data-prev-region onClick={() => focusDiffRegion(regionIndex - 1)}>
                      ← Prev
                    </button>
                    <button type="button" className="btn ghost small" data-next-region onClick={() => focusDiffRegion(regionIndex + 1)}>
                      Next →
                    </button>
                  </div>
                )}
              </div>
            )}

            {viewMode === "knowledge" && (
              <div className="view-contract-banner">
                <span>
                  <strong>Knowledge View (contract active):</strong> shares the canonical graph ({graph.nodes.length} nodes, rev {headSeq ?? 0}) and selection without duplicating data. Cross-domain synthesis projection ships in a follow-up milestone.
                </span>
              </div>
            )}
          </div>
        }
        canvas={
          <div className="canvas-shell">
            <GraphCanvas
              graph={graph}
              collapsed={collapsed}
              expanded={expanded}
              activeDomain={mapDomain}
              focusId={nodeId ?? null}
              depth={depth}
              onlyFrontiers={onlyFrontiers}
              viewMode={viewMode}
              diff={diff}
              comparisonMode={comparisonMode}
              lens={lens}
              layoutModeOverride={layoutOverrideParam ?? undefined}
              selection={selection}
              centerTarget={centerTarget}
              cameraCommand={cameraCommand}
              semanticLevel={semanticLevel}
              onSemanticLevelChange={(lvl) => setSemanticLevel(lvl)}
              onViewportChange={(vp) => {
                viewportRef.current = vp;
              }}
              onDiffRollupChange={setDiffRollup}
              onSelect={setSelection}
              onOpen={(id) => {
                pushCurrentContext("Before open node");
                navigate(`/graph/${id}`);
              }}
              onConnect={(sourceId, targetId) => void mutate(() => api.createEdge({ sourceId, targetId, type: "led_to" }))}
              onNodeMove={(id, x, y) => void persistLayout([{ id, x, y }], true)}
              onBatchPersistLayout={(updates) => void persistLayout(updates, true)}
              onToggleBranch={toggleBranch}
              onDrillCluster={handleDrillCluster}
              onDrillBranch={handleDrillBranch}
              onJumpPortal={handleJumpPortal}
              hiddenBelow={focusResult?.hiddenBelow}
            />

            <div className="map-hud" role="toolbar" aria-label="Map navigation controls">
              <div className="hud-group" aria-label="Semantic zoom level">
                {(["L1_global", "L2_cluster", "L3_branch", "L4_detail"] as const).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    data-zoom-level-btn={lvl}
                    className={`hud-btn${semanticLevel === lvl ? " active" : ""}`}
                    onClick={() => handleJumpLevel(lvl)}
                    title={LEVEL_LABEL[lvl]}
                  >
                    {lvl.slice(0, 2)}
                  </button>
                ))}
              </div>
              <button type="button" className="hud-btn" data-fit-all onClick={handleFitAll} title="Fit All (Global Overview)">
                Fit All
              </button>
              {selectedNode && (
                <button type="button" className="hud-btn" data-focus-node onClick={() => centerNode(selectedNode.id)} title="Focus on selected node">
                  Focus Node
                </button>
              )}
              {diffRollup.regions.length > 0 && (
                <button type="button" className="hud-btn accent" data-hud-focus-changes onClick={() => focusDiffRegion(regionIndex)}>
                  Changes ({diffRollup.totalUnique})
                </button>
              )}
              <button
                type="button"
                className="hud-btn"
                data-back-to-context
                disabled={contextStack.length === 0}
                onClick={handleBackToContext}
                title="Return to previous camera & focus context"
              >
                ← Back{contextStack.length > 0 ? ` (${contextStack.length})` : ""}
              </button>
            </div>
          </div>
        }
      />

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
                    placeholder={activeDomain && activeDomain !== "Unassigned" ? activeDomain : "Optional"}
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
