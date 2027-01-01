import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ReactFlowProvider } from "@xyflow/react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ancestorPath, focusView } from "../../src/domain/graph";
import type { CameraContext } from "../../src/domain/mapCamera";
import { NODE_TYPES, type ExplorationNode, type Graph, type NodeType } from "../../src/domain/types";
import { filterView } from "../../src/domain/viewFilter";
import { api } from "../api";
import { GraphCanvas, type Selection } from "../components/GraphCanvas";
import { EmptyMapHint } from "../components/FirstRun";
import { ImportPanel } from "../components/ImportPanel";
import { EditAsText } from "../interchange/EditAsText";
import { MapSidebar } from "../components/MapSidebar";
import { useGraphShortcuts } from "../components/useGraphShortcuts";
import { EdgeInspector, NodeInspector, type InspectorRequest } from "../components/Inspector";
import { NodeContextMenu, type NodeMenuItem } from "../components/NodeContextMenu";
import { MapHud, type HudAction } from "../shell/MapHud";
import { useShell } from "../shell/ShellContext";
import { STORAGE } from "../shell/shellState";
import { usePersistentBool } from "../shell/useShellStorage";
import { focusPath, inputPath, watchInteraction } from "../diff/arrival";
import { ArrivalBanner } from "../diff/ArrivalBanner";
import { DiffWorkspace } from "../diff/DiffWorkspace";
import { HistoryPanel } from "../diff/HistoryPanel";
import { readCamera, useRuns, writeCamera, type RunSources } from "../diff/useRuns";
import { parseSelection, useViewState } from "../diff/useViewState";
import { WhatsChangedChip } from "../diff/WhatsChanged";
import { NODE_TYPE_LABEL } from "../labels";
import { useMessages } from "../messages";
import { usePerspective } from "../perspective";
import { useStore } from "../store";

/** Arriving from the List with a selection puts keyboard focus on that node once the canvas has drawn it. */
function focusNodeWhenDrawn(id: string) {
  let tries = 0;
  const attempt = () => {
    const el = [...document.querySelectorAll<HTMLElement>(".react-flow__node")].find((n) => n.getAttribute("data-id") === id);
    // React Flow keeps a node `visibility: hidden` until it has measured it, and a hidden element cannot take focus.
    el?.focus({ preventScroll: true });
    if (el && document.activeElement === el) return;
    if (tries++ < 300) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

function urlSelectionTarget(graph: Graph, raw: string | undefined): Selection {
  const wanted = parseSelection(raw);
  if (!wanted) return null;
  const found = wanted.kind === "node" ? graph.nodes.some((n) => n.id === wanted.id) : graph.edges.some((e) => e.id === wanted.id);
  return found ? wanted : null;
}

export function GraphPage() {
  const { nodeId, domain: rawDomain } = useParams();
  const mapDomain = rawDomain ? decodeURIComponent(rawDomain) : null;
  const isFocusMode = Boolean(nodeId);

  const { graph, graphError, retryLoad, sources, aiExtraction, mutate, refresh, setNotice, setArrival } = useStore();
  const navigate = useNavigate();
  const location = useLocation();
  const [viewState, update] = useViewState();
  const isDiff = viewState.view === "diff";
  // While a comparison is in the URL, the selection lives there too, so both views share it.
  const urlSelection = isDiff || Boolean(viewState.compare);
  const { filter: perspective, setFilter: setPerspective, withPerspective } = usePerspective();

  const [depth, setDepth] = useState(2);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // Local state before #61; now remembered, because the Navigator drawer unmounts when it is closed (P11).
  const [onlyFrontiers, setOnlyFrontiers] = usePersistentBool(STORAGE.frontierOnly, false);
  const shell = useShell();
  const m = useMessages();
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
  // The Review menu's History entry (§4.2) is a request on the shell; the map answers it and clears it.
  const { historyPending, ackHistory } = shell;
  useEffect(() => {
    // In Review the Diff Workspace answers it; answering here too would reopen History after leaving Review.
    if (!historyPending || isDiff) return;
    setShowHistory(true);
    ackHistory();
  }, [historyPending, ackHistory, isDiff]);
  const [centerTarget, setCenterTarget] = useState<{ id: string; seq: number } | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [documentTarget, setDocumentTarget] = useState<{ id: string; title: string; domain: string } | null>(null);
  const [showTextModal, setShowTextModal] = useState(false);
  const [exploring, setExploring] = useState(false);
  const [nodeMenu, setNodeMenu] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const [inspectorRequest, setInspectorRequest] = useState<InspectorRequest | null>(null);
  const requestHandled = useCallback(() => setInspectorRequest(null), []);
  useEffect(() => setNodeMenu(null), [location.key]);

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
      // #61: arriving on the map selects only what the URL names (Map ↔ List carries `sel`). A selection opens the
      // Context panel, so preselecting a frontier would open it on every arrival.
      const wanted = urlSelectionTarget(graph, viewState.sel);
      setLocalSelection(wanted);
      if (wanted?.kind === "node") focusNodeWhenDrawn(wanted.id);
    }
  }, [nodeId, mapDomain]);
  // A hard load has no graph yet when the effect above runs; apply the URL's `sel` once it arrives.
  const urlSelApplied = useRef(false);
  useEffect(() => {
    if (urlSelApplied.current || !graph) return;
    urlSelApplied.current = true;
    if (nodeId) return;
    const wanted = urlSelectionTarget(graph, viewState.sel);
    if (urlSelection) {
      // The selection already lives in the URL; arriving from the List still puts focus on that node.
      if (wanted?.kind === "node") focusNodeWhenDrawn(wanted.id);
      return;
    }
    if (wanted) {
      setLocalSelection(wanted);
      if (wanted.kind === "node") focusNodeWhenDrawn(wanted.id);
    }
  }, [graph]); // eslint-disable-line react-hooks/exhaustive-deps -- once, when the graph first loads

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
        setNotice(m.exploreNextFailed((e as Error).message));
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

  // While a dialog is open the map's own shortcuts (f, Delete, …) must not reach the graph behind it.
  const modalOpen = showAddModal || showImportModal || showTextModal || documentTarget !== null;
  const closeModal = useCallback(() => {
    if (showAddModal) setShowAddModal(false);
    else if (showImportModal) setShowImportModal(false);
    else if (showTextModal) setShowTextModal(false);
    else setDocumentTarget(null);
  }, [showAddModal, showImportModal, showTextModal]);

  const toggleFrontier = useCallback(
    (node: ExplorationNode) => void mutate(() => (node.frontier ? api.clearFrontier(node.id) : api.setFrontier(node.id, {}))),
    [mutate],
  );
  const removeNode = useCallback(
    (node: ExplorationNode) => {
      if (!confirm(m.confirmDeleteNode(node.title))) return;
      void mutate(async () => {
        await api.deleteNode(node.id);
        return true;
      }).then((deleted) => {
        if (!deleted) return;
        if (node.id === nodeId) navigate(withPerspective("/map"));
        else if (selection?.kind === "node" && selection.id === node.id) setSelection(null);
      });
    },
    [mutate, m, nodeId, navigate, withPerspective, selection, setSelection],
  );

  useGraphShortcuts(
    useMemo(
      () => (isDiff ? {} : modalOpen ? { escape: closeModal } : {
        addChild: () => document.getElementById("quick-add-title")?.focus(),
        toggleFrontier: () => {
          if (selectedNode) toggleFrontier(selectedNode);
        },
        open: () => selectedNode && openNode(selectedNode.id),
        remove: () => {
          if (selection?.kind === "edge") void mutate(() => api.deleteEdge(selection.id)).then(() => setSelection(null));
          else if (selectedNode) removeNode(selectedNode);
        },
        escape: () => setSelection(null),
        deeper: () => isFocusMode && setDepth((d) => Math.min(d + 1, 8)),
        shallower: () => isFocusMode && setDepth((d) => Math.max(d - 1, 1)),
      }),
      [isDiff, selectedNode, selection, setSelection, mutate, toggleFrontier, removeNode, openNode, isFocusMode, modalOpen, closeModal],
    ),
  );

  const contextCandidate = selectedNode
    ? { key: `node:${selectedNode.id}`, label: selectedNode.title, nodeIds: [selectedNode.id], domain: selectedNode.domain || undefined }
    : activeDomain && activeDomain !== "General"
      ? { key: `domain:${activeDomain}`, label: activeDomain, domain: activeDomain }
      : null;

  // What the shell needs to know about this page: the selection (opens the node reader), rail counts, composer focus.
  const selectionKey = !isDiff && selectedNode ? `node:${selectedNode.id}` : !isDiff && selection?.kind === "edge" && graph?.edges.some((e) => e.id === selection.id) ? `edge:${selection.id}` : null;
  const domainCount = domains.length;
  const frontierTotal = graph?.nodes.filter((n) => n.frontier !== null).length ?? 0;
  const materialTotal = sources.length;
  const { publish } = shell;
  useEffect(() => publish({ selectionKey }), [publish, selectionKey]);
  useEffect(() => publish({ railCounts: graph ? { maps: domainCount + 1, frontiers: frontierTotal, materials: materialTotal } : null }), [publish, graph, domainCount, frontierTotal, materialTotal]);
  const candidateKey = contextCandidate ? `${contextCandidate.key}|${contextCandidate.label}` : "";
  useEffect(() => publish({ contextCandidate }), [publish, candidateKey]); // eslint-disable-line react-hooks/exhaustive-deps -- keyed by value, the object is rebuilt every render
  useEffect(() => publish({ startRun: runs.start }), [publish, runs.start]);
  useEffect(() => () => publish({ selectionKey: null, railCounts: null, contextCandidate: null, startRun: null }), [publish]);

  if (!graph && graphError) {
    return (
      <main className="page">
        <section role="alert" className="stack">
          <p>{m.couldNotLoadMap(graphError)}</p>
          <div className="row"><button className="btn primary" type="button" onClick={retryLoad}>{m.retry}</button></div>
        </section>
      </main>
    );
  }
  if (!graph) return <main className="page"><p className="muted">{m.loading}</p></main>;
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
      />
    );
  }
  if (isFocusMode && focusResult && focusResult.visible.size === 0) {
    return (
      <main className="page">
        <p>{m.nodeGone} <Link to="/">{m.backToFrontiers}</Link></p>
      </main>
    );
  }

  // The HUD's Explore is only for the focused node while no node is selected; a selected node has it in the reader.
  const hudExploreTargetId = !selectedNode && isFocusMode ? nodeId : undefined;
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
  const hudActions: HudAction[] = [
    // §4.2: Review (and its menu) is the way in. Only a comparison already in the URL leaves a way back to it here.
    ...(viewState.compare ? [{ id: "changes", label: m.hudChanges, ghost: true, onClick: () => update({ view: "diff" }) } satisfies HudAction] : []),
    { id: "add-node", label: m.hudAddNode, onClick: () => setShowAddModal(true) },
    { id: "edit-text", label: m.etButton, ghost: true, onClick: () => setShowTextModal(true) },
    // SD5 / §3.1: with a node selected, Explore, Focus and Collapse are Node reader actions. The HUD keeps Explore only for
    // the focused node when nothing is selected.
    ...(hudExploreTargetId
      ? [{ id: "explore-next", label: exploring ? m.hudExploring : m.hudExploreNext, primary: true, disabled: exploring, onClick: () => void handleExploreNext(hudExploreTargetId) } satisfies HudAction]
      : []),
  ];

  // Opening a form in the panel selects the node, which would drop another node's unsaved edits; ask first.
  const openForm = (id: string, form: InspectorRequest["form"]) => {
    if (selectedNode?.id !== id && !shell.confirmLeave()) return;
    setSelection({ kind: "node", id });
    if (shell.intentCapture) update({ intent: undefined });
    shell.reopenNodePanel();
    setInspectorRequest({ nodeId: id, form });
  };
  const addDocument = (id: string) => {
    const node = graph.nodes.find((n) => n.id === id);
    if (node) setDocumentTarget({ id, title: node.title, domain: node.domain });
  };
  const menuNode = nodeMenu ? graph.nodes.find((n) => n.id === nodeMenu.id) : undefined;
  const menuItems = (node: ExplorationNode): NodeMenuItem[] => {
    const draft = node.proposalId !== null;
    const unplaced = node.x == null || node.y == null;
    const folded = collapsed.has(node.id) || (focusResult?.hiddenBelow.get(node.id) ?? 0) > 0;
    const hasBranch = graph.edges.some((e) => e.sourceId === node.id);
    return [
      { id: "edit", label: m.edit, onSelect: () => openForm(node.id, "edit") },
      { id: "branch", label: m.rdAddBranch, onSelect: () => openForm(node.id, "branch") },
      // The import opens its draft for review, which would drop another node's unsaved edits; ask first.
      ...(draft ? [] : [{ id: "add-document", label: m.addDocument, onSelect: () => { if (shell.confirmLeave()) addDocument(node.id); } }]),
      ...(draft ? [] : [{ id: "explore", label: exploring ? m.hudExploring : m.hudExploreNext, disabled: exploring, onSelect: () => void handleExploreNext(node.id) }]),
      ...(node.id !== nodeId ? [{ id: "focus", label: m.rdFocus, separated: true, onSelect: () => { if (shell.confirmLeave()) openNode(node.id); } }] : []),
      ...(isFocusMode && hasBranch
        ? [folded
            ? { id: "expand", label: m.cardExpandBranch, onSelect: () => toggleBranch(node.id) }
            : { id: "collapse", label: m.rdCollapse, onSelect: () => collapseNode(node.id) }]
        : []),
      { id: "frontier", label: node.frontier ? m.rdClearFrontier : m.rdMarkFrontier, separated: true, onSelect: () => toggleFrontier(node) },
      {
        id: "lock",
        label: node.pinned ? m.unlockPosition : m.lockPosition,
        disabled: !node.pinned && unplaced,
        title: !node.pinned && unplaced ? m.lockTitle : undefined,
        onSelect: () => void mutate(() => api.updateNode(node.id, { pinned: !node.pinned })),
      },
      { id: "delete", label: draft ? m.rejectSuggestion : m.deleteNode, danger: true, separated: true, onSelect: () => removeNode(node) },
    ];
  };

  const nodeReader =
    shell.content === "node" && shell.nodeSlot
      ? createPortal(
          selectedNode ? (
            <NodeInspector
              key={selectedNode.id}
              node={selectedNode}
              graph={graph}
              mutate={mutate}
              onSelectNode={(id) => setSelection({ kind: "node", id })}
              onCenterNode={centerNode}
              onExploreNext={(id) => void handleExploreNext(id)}
              onAddDocument={addDocument}
              onFocusNode={selectedNode.id !== nodeId ? (id) => openNode(id) : undefined}
              onCollapseNode={isFocusMode ? collapseNode : undefined}
              exploreBusy={exploring}
              onDeleted={() => setSelection(null)}
              request={inspectorRequest}
              onRequestHandled={requestHandled}
            />
          ) : selection?.kind === "edge" && graph.edges.find((e) => e.id === selection.id) ? (
            <EdgeInspector key={selection.id} edge={graph.edges.find((e) => e.id === selection.id)!} graph={graph} mutate={mutate} onDeleted={() => setSelection(null)} />
          ) : null,
          shell.nodeSlot,
        )
      : null;

  const navigator =
    shell.navOpen && shell.navSlot
      ? createPortal(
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
          />,
          shell.navSlot,
        )
      : null;

  return (
    <>
      <main className="map-page">
        <div className="canvas map-canvas">
          <ReactFlowProvider>
            {graph.nodes.length === 0 && <EmptyMapHint />}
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
              onSelect={(next) => {
                setSelection(next);
                if (next) shell.reopenNodePanel();
              }}
              onOpen={openNode}
              onNodeMenu={(id, at) => setNodeMenu({ id, at })}
              onConnect={(sourceId, targetId) => void mutate(() => api.createEdge({ sourceId, targetId, type: "led_to" }))}
              onNodeMove={(id, x, y) => void mutate(() => api.updateNode(id, { x, y }))}
              onToggleBranch={isFocusMode ? toggleBranch : undefined}
            />
          </ReactFlowProvider>
          <MapHud
            scope={mapDomain ?? m.allMaps}
            breadcrumbs={isFocusMode ? path.map((id) => ({ id, title: titleOf(id), to: focusPath(id, location.search), current: id === nodeId })) : undefined}
            counts={{ shown: visibleNodes.length, total: laidOut.size, frontiers: frontierCount }}
            perspective={perspective}
            onShowAll={() => setPerspective(null)}
            onlyFrontiers={onlyFrontiers}
            depth={isFocusMode ? { value: depth, less: () => setDepth((d) => Math.max(d - 1, 1)), more: () => setDepth((d) => Math.min(d + 1, 8)) } : undefined}
            cameraSlot={runs.canBack ? <button className="btn small" onClick={goBack}>{m.backToContext}</button> : undefined}
            actions={hudActions}
          />
          <div className="canvas-notices">
            <ArrivalBanner onOpen={openWithRun} />
            <WhatsChangedChip onOpen={openWithRun} />
          </div>
        </div>
      </main>
      {navigator}
      {nodeReader}
      {nodeMenu && menuNode && (
        <NodeContextMenu
          key={menuNode.id}
          nodeId={menuNode.id}
          at={nodeMenu.at}
          label={m.rdNodeActions}
          title={menuNode.title}
          items={menuItems(menuNode)}
          onClose={() => setNodeMenu(null)}
        />
      )}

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
            <h3>{m.createNode}</h3>
            <form className="stack" onSubmit={handleCreateNode}>
              <label className="field">
                <span>{m.title}</span>
                <input autoFocus value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder={m.newNodeTitlePh} />
              </label>
              <div className="row">
                <label className="field grow">
                  <span>{m.typeField}</span>
                  <select value={newType} onChange={(e) => setNewType(e.target.value as NodeType)}>
                    {NODE_TYPES.map((t) => (
                      <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
                    ))}
                  </select>
                </label>
                <label className="field grow">
                  <span>{m.domain}</span>
                  <input
                    list="add-node-domains"
                    value={newDomain}
                    onChange={(e) => setNewDomain(e.target.value)}
                    placeholder={activeDomain && activeDomain !== "General" ? activeDomain : m.optional}
                  />
                  <datalist id="add-node-domains">
                    {domains.map((d) => (
                      <option key={d} value={d} />
                    ))}
                  </datalist>
                </label>
              </div>
              <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
                <button className="btn ghost" type="button" onClick={() => setShowAddModal(false)}>{m.cancel}</button>
                <button className="btn primary" type="submit" disabled={!newTitle.trim()}>{m.create}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showTextModal && (
        <div className="modal-backdrop" onClick={() => setShowTextModal(false)}>
          <div className="modal-card wide edit-text-card" role="dialog" aria-modal="true" aria-label={m.etTitle} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{m.etTitle}</h3>
              <button className="btn ghost small" type="button" onClick={() => setShowTextModal(false)}>×</button>
            </div>
            <EditAsText selectedNodeId={selectedNode?.id} onClose={() => setShowTextModal(false)} />
          </div>
        </div>
      )}

      {documentTarget && (
        <div className="modal-backdrop" onClick={() => setDocumentTarget(null)}>
          <div className="modal-card wide" role="dialog" aria-modal="true" aria-label={m.addDocumentTo(documentTarget.title)} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{m.addDocumentTo(documentTarget.title)}</h3>
              <button className="btn ghost small" type="button" aria-label={m.cancel} onClick={() => setDocumentTarget(null)}>×</button>
            </div>
            <ImportPanel domains={domains} showCapture={false} attachTo={documentTarget} onImported={() => setDocumentTarget(null)} />
          </div>
        </div>
      )}

      {showImportModal && (
        <div className="modal-backdrop" onClick={() => setShowImportModal(false)}>
          <div className="modal-card wide" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{m.importResearch}</h3>
              <button className="btn ghost small" type="button" onClick={() => setShowImportModal(false)}>×</button>
            </div>
            <ImportPanel domains={domains} />
          </div>
        </div>
      )}
    </>
  );
}
