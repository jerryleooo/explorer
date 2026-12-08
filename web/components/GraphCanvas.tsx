import dagre from "@dagrejs/dagre";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type Viewport,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DiffEntry, ExplorationEdge, ExplorationNode, Graph, GraphDiff, NodeType } from "../../src/domain/types";
import {
  breakCyclesDeterministically,
  buildSemanticProjection,
  computeLayout,
  computeOffscreenChanges,
  estimateNodeBounds,
  resolveSemanticZoomLevel,
  routeEdgeHandles,
  verifyMeasuredBounds,
  type AnchorDiffBadge,
  type BranchSummaryCapsule,
  type CameraViewport,
  type ClusterSuperNode,
  type ComparisonMode,
  type CrossLinkPortal,
  type DiffRollupSummary,
  type GraphLens,
  type HandleSide,
  type LayoutCandidateId,
  type MapViewMode,
  type NodeBounds,
  type Point,
  type RemovedGhostNode,
  type SemanticZoomLevel,
} from "../../src/layout";
import {
  EDGE_TYPE_LABEL,
  NODE_TYPE_GLYPH,
  NODE_TYPE_LABEL,
  STATUS_LABEL,
  authorshipMark,
  claimOriginMicroGlyph,
} from "../labels";

export type Selection = { kind: "node" | "edge"; id: string } | null;

export interface CameraCommand {
  kind: "center_node" | "fit_all" | "set_viewport" | "set_zoom";
  nodeId?: string;
  viewport?: CameraViewport;
  zoom?: number;
  seq: number;
}

interface CardData extends Record<string, unknown> {
  node: ExplorationNode;
  estimatedWidth: number;
  level: SemanticZoomLevel;
  isFocus: boolean;
  hiddenBelow: number;
  collapsed: boolean;
  draft: boolean;
  existing: boolean;
  dimmed: boolean;
  diffEntries: DiffEntry[];
  anchorDiffBadge: AnchorDiffBadge | null;
  onToggleBranch?: (id: string) => void;
}

interface ClusterData extends Record<string, unknown> {
  cluster: ClusterSuperNode;
  onDrillCluster?: (domain: string, repNodeId: string) => void;
}

interface SummaryData extends Record<string, unknown> {
  capsule: BranchSummaryCapsule;
  onDrillBranch?: (anchorNodeId: string) => void;
}

interface PortalData extends Record<string, unknown> {
  portal: CrossLinkPortal;
  onJumpPortal?: (targetNodeId: string) => void;
}

interface GhostData extends Record<string, unknown> {
  ghost: RemovedGhostNode;
}

type MapNodeData = CardData | ClusterData | SummaryData | PortalData | GhostData;

const MINIMAP_COLORS: Record<NodeType, string> = {
  question: "#2f6fd6",
  hypothesis: "#8250c4",
  evidence: "#12877a",
  experiment: "#b8770b",
  finding: "#2e8540",
  opportunity: "#c2417a",
};

const HANDLE_POSITIONS: ReadonlyArray<{ side: HandleSide; pos: Position }> = [
  { side: "top", pos: Position.Top },
  { side: "right", pos: Position.Right },
  { side: "bottom", pos: Position.Bottom },
  { side: "left", pos: Position.Left },
];

const CAMERA_STORAGE_KEY = "explorer.map.camera.v1";

function loadSavedCamera(): CameraViewport | null {
  try {
    const raw = window.localStorage.getItem(CAMERA_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CameraViewport>;
    if (
      typeof parsed.x === "number" &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === "number" &&
      Number.isFinite(parsed.y) &&
      typeof parsed.zoom === "number" &&
      Number.isFinite(parsed.zoom) &&
      parsed.zoom > 0
    ) {
      return { x: parsed.x, y: parsed.y, zoom: parsed.zoom };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveCamera(vp: CameraViewport) {
  try {
    window.localStorage.setItem(CAMERA_STORAGE_KEY, JSON.stringify(vp));
  } catch {
    // ignore storage errors
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

function legacyDagreLayout(nodes: ExplorationNode[], edges: ExplorationEdge[]): Map<string, Point> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 90 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: 240, height: 92 });
  for (const e of edges) g.setEdge(e.sourceId, e.targetId);
  dagre.layout(g);
  return new Map(
    nodes.map((n) => {
      const p = g.node(n.id);
      return [n.id, { x: Math.round((p.x - 120) / 4) * 4, y: Math.round((p.y - 46) / 4) * 4 }];
    }),
  );
}

function diffBadgeSummary(entries: DiffEntry[]): { kind: string; label: string } | null {
  if (entries.length === 0) return null;
  if (entries.some((e) => e.kind === "node_added")) return { kind: "added", label: "+ added" };
  if (entries.some((e) => e.kind === "frontier_transition")) return { kind: "frontier", label: "◎ frontier" };
  if (entries.some((e) => e.kind === "node_merged")) return { kind: "merged", label: "⇄ merged" };
  if (entries.some((e) => e.kind === "node_changed" || e.kind === "source_attached")) return { kind: "changed", label: "~ updated" };
  return null;
}

function NodeCard({ data, selected }: NodeProps<Node<CardData>>) {
  const { node, estimatedWidth, level, isFocus, hiddenBelow, collapsed, draft, existing, dimmed, diffEntries, anchorDiffBadge, onToggleBranch } = data;
  const mark = authorshipMark(node.authorship);
  const claimCue = claimOriginMicroGlyph(node.claimAttribution.origin);
  const diffBadge = diffBadgeSummary(diffEntries);
  const isDetail = level === "L4_detail";

  const classes = ["card", "natural-card", `type-${node.type}`, `status-${node.status}`];
  if (isFocus) classes.push("focus");
  if (selected) classes.push("selected");
  if (draft) classes.push("draft");
  if (node.frontier) classes.push("frontier");
  if (node.pinned) classes.push("pinned");
  if (dimmed) classes.push("dimmed");
  if (diffBadge) classes.push(`diff-node-${diffBadge.kind}`);
  if (isDetail) classes.push("detail-zoom");

  return (
    <div
      className={classes.join(" ")}
      style={{ width: estimatedWidth }}
      data-node-id={node.id}
      data-node-type={node.type}
      data-pinned={node.pinned ? "true" : "false"}
    >
      {HANDLE_POSITIONS.map(({ side, pos }) => (
        <span key={side}>
          <Handle id={`t-${side}`} type="target" position={pos} className="perimeter-handle" />
          <Handle id={`s-${side}`} type="source" position={pos} className="perimeter-handle" />
        </span>
      ))}

      <div className="card-header">
        <span className="type-glyph" title={NODE_TYPE_LABEL[node.type]} aria-label={NODE_TYPE_LABEL[node.type]}>
          {NODE_TYPE_GLYPH[node.type]}
        </span>
        {node.frontier && (
          <span className="frontier-beacon" title="Open frontier">
            ◎
          </span>
        )}
        {node.status !== "open" && (
          <span className={`status-micro status-${node.status}`} title={STATUS_LABEL[node.status]}>
            {node.status === "validated" ? "✓" : node.status === "blocked" ? "!" : STATUS_LABEL[node.status]}
          </span>
        )}
        {claimCue && (
          <span className="claim-micro" title={claimCue.title}>
            {claimCue.glyph}
          </span>
        )}
        {!claimCue && mark && (
          <span className="ai-mark" title={node.authorship === "ai" ? "AI generated" : "Human + AI"}>
            {mark}
          </span>
        )}
        {existing && <span className="tag">existing</span>}
        {draft && <span className="draft-micro">draft</span>}
        {diffBadge && <span className={`diff-micro diff-micro-${diffBadge.kind}`}>{diffBadge.label}</span>}
        {node.pinned && (
          <span className="pin-badge" title="Position locked">
            ⌖
          </span>
        )}
      </div>

      <div className="card-title">{node.title}</div>

      {isDetail && node.frontier?.nextAction && (
        <div className="card-detail-line">→ {node.frontier.nextAction}</div>
      )}
      {isDetail && node.frontier?.blockedBy && (
        <div className="card-detail-line blocked-line">! Blocked: {node.frontier.blockedBy}</div>
      )}
      {isDetail && node.status !== "open" && node.stopNote && (
        <div className="card-detail-line stop-line">■ {node.stopNote}</div>
      )}

      {onToggleBranch && (hiddenBelow > 0 || collapsed) && (
        <button
          className="branch-toggle nodrag"
          data-branch-toggle={node.id}
          onClick={(e) => {
            e.stopPropagation();
            onToggleBranch(node.id);
          }}
          title={collapsed ? "Expand branch" : "Show hidden nodes"}
        >
          <span>+{hiddenBelow} {hiddenBelow === 1 ? "node" : "nodes"}</span>
          {anchorDiffBadge && anchorDiffBadge.hiddenChangeIds.size > 0 && (
            <span className="branch-diff-pill" title={anchorDiffBadge.hasSharedBranch ? "Includes shared multi-parent change" : "Hidden changes inside branch"}>
              {anchorDiffBadge.hasSharedBranch ? "⇄ " : ""}
              Δ{anchorDiffBadge.hiddenChangeIds.size}
            </span>
          )}
        </button>
      )}
    </div>
  );
}

function ClusterCard({ data }: NodeProps<Node<ClusterData>>) {
  const { cluster, onDrillCluster } = data;
  const badge = cluster.diffBadge;
  const primaryChanges = badge?.changeIds.size ?? 0;
  const crossChanges = badge?.crossClusterChangeIds.size ?? 0;

  return (
    <div
      className={`cluster-card${primaryChanges > 0 || crossChanges > 0 ? " has-diff" : ""}`}
      data-cluster-domain={cluster.domain}
      onClick={() => onDrillCluster?.(cluster.domain, cluster.representativeNodeId)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onDrillCluster?.(cluster.domain, cluster.representativeNodeId);
        }
      }}
    >
      {HANDLE_POSITIONS.map(({ side, pos }) => (
        <span key={side}>
          <Handle id={`t-${side}`} type="target" position={pos} className="perimeter-handle" />
          <Handle id={`s-${side}`} type="source" position={pos} className="perimeter-handle" />
        </span>
      ))}
      <div className="cluster-head">
        <strong className="cluster-title">{cluster.domain}</strong>
        <span className="cluster-count">{cluster.nodeCount} nodes</span>
      </div>
      <div className="cluster-preview">{cluster.topPreviewTitle}</div>
      <div className="cluster-footer">
        {cluster.frontierCount > 0 && <span className="frontier-pill">◎ {cluster.frontierCount} frontiers</span>}
        {primaryChanges > 0 && (
          <span className="cluster-diff-pill" data-cluster-diff-count={primaryChanges}>
            Δ {primaryChanges} {primaryChanges === 1 ? "change" : "changes"}
          </span>
        )}
        {crossChanges > 0 && (
          <span className="cluster-cross-pill" title="Cross-domain link changes touching this cluster">
            ↗ {crossChanges} cross-link
          </span>
        )}
      </div>
    </div>
  );
}

function SummaryCapsuleCard({ data }: NodeProps<Node<SummaryData>>) {
  const { capsule, onDrillBranch } = data;
  return (
    <button
      type="button"
      className={`summary-capsule nodrag${capsule.diffCount > 0 ? " has-diff" : ""}`}
      data-summary-anchor={capsule.anchorNodeId}
      onClick={() => onDrillBranch?.(capsule.anchorNodeId)}
    >
      <Handle id="t-left" type="target" position={Position.Left} className="perimeter-handle" />
      <span>+{capsule.hiddenNodeCount} nodes</span>
      {capsule.hiddenFrontierCount > 0 && <span className="frontier-pill">◎{capsule.hiddenFrontierCount}</span>}
      {capsule.diffCount > 0 && (
        <span className="branch-diff-pill">
          {capsule.hasSharedBranch ? "⇄ " : ""}Δ{capsule.diffCount}
        </span>
      )}
    </button>
  );
}

function PortalCard({ data }: NodeProps<Node<PortalData>>) {
  const { portal, onJumpPortal } = data;
  return (
    <button
      type="button"
      className="portal-card nodrag"
      data-portal-target={portal.targetNodeId}
      onClick={() => onJumpPortal?.(portal.targetNodeId)}
      title={`Jump to ${portal.targetDomain}: ${portal.targetTitle}`}
    >
      <Handle id="t-left" type="target" position={Position.Left} className="perimeter-handle" />
      <Handle id="s-right" type="source" position={Position.Right} className="perimeter-handle" />
      <span className="portal-dir">{portal.direction === "outgoing" ? "↗" : "↙"}</span>
      <span className="portal-body">
        <span className="portal-domain">{portal.targetDomain}</span>
        <span className="portal-title">{portal.targetTitle}</span>
      </span>
    </button>
  );
}

function GhostCard({ data }: NodeProps<Node<GhostData>>) {
  const { ghost } = data;
  return (
    <div className="ghost-card" data-ghost-id={ghost.id}>
      <Handle id="t-left" type="target" position={Position.Left} className="perimeter-handle" />
      <Handle id="s-right" type="source" position={Position.Right} className="perimeter-handle" />
      <div className="ghost-head">− Removed · {NODE_TYPE_LABEL[ghost.before.type]}</div>
      <div className="ghost-title">{ghost.before.title}</div>
    </div>
  );
}

const nodeTypes = {
  card: NodeCard,
  cluster: ClusterCard,
  summary: SummaryCapsuleCard,
  portal: PortalCard,
  ghost: GhostCard,
};

export interface GraphCanvasProps {
  graph: Graph;
  /** Optional explicit visible set (used by ProposalPage and legacy callers). */
  visible?: ReadonlySet<string>;
  hiddenBelow?: ReadonlyMap<string, number>;
  collapsed?: ReadonlySet<string>;
  expanded?: ReadonlySet<string>;
  activeDomain?: string | null;
  focusId?: string | null;
  depth?: number;
  onlyFrontiers?: boolean;
  viewMode?: MapViewMode;
  diff?: GraphDiff | null;
  comparisonMode?: ComparisonMode;
  lens?: GraphLens;
  /** Optional layout algorithm override for side-by-side comparison screenshots (AC4). */
  layoutModeOverride?: "hybrid_spine" | "radial_sector" | "dagre_legacy";
  selection: Selection;
  centerTarget?: { id: string; seq: number } | null;
  cameraCommand?: CameraCommand | null;
  semanticLevel?: SemanticZoomLevel;
  onSemanticLevelChange?: (level: SemanticZoomLevel, zoom: number) => void;
  onViewportChange?: (viewport: CameraViewport) => void;
  onDiffRollupChange?: (rollup: DiffRollupSummary) => void;
  onSelect: (selection: Selection) => void;
  onOpen?: (nodeId: string) => void;
  onConnect: (sourceId: string, targetId: string) => void;
  onNodeMove?: (nodeId: string, x: number, y: number) => void;
  onBatchPersistLayout?: (updates: Array<{ id: string; x: number; y: number }>) => void;
  onToggleBranch?: (nodeId: string) => void;
  onDrillCluster?: (domain: string, repNodeId: string) => void;
  onDrillBranch?: (anchorNodeId: string) => void;
  onJumpPortal?: (targetNodeId: string) => void;
  /** Disable semantic zoom aggregation (e.g. inside ProposalPage). */
  disableSemanticZoom?: boolean;
}

export function GraphCanvas(props: GraphCanvasProps) {
  const {
    graph,
    collapsed = new Set<string>(),
    expanded = new Set<string>(),
    activeDomain = null,
    focusId = null,
    depth = 2,
    onlyFrontiers = false,
    viewMode = "exploration",
    diff = null,
    comparisonMode = "diff",
    lens = "full",
    layoutModeOverride,
    selection,
    centerTarget,
    cameraCommand,
    semanticLevel: controlledLevel,
    onSemanticLevelChange,
    onViewportChange,
    onDiffRollupChange,
    onSelect,
    onOpen,
    onConnect,
    onNodeMove,
    onBatchPersistLayout,
    onToggleBranch,
    onDrillCluster,
    onDrillBranch,
    onJumpPortal,
    disableSemanticZoom = false,
  } = props;

  const { setCenter, fitView, setViewport, getViewport, getNode } = useReactFlow();
  const [internalLevel, setInternalLevel] = useState<SemanticZoomLevel>("L3_branch");
  const level = disableSemanticZoom ? "L3_branch" : (controlledLevel ?? internalLevel);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [viewport, setLocalViewport] = useState<CameraViewport>(() => loadSavedCamera() ?? { x: 40, y: 40, zoom: 0.92 });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initialCameraAppliedRef = useRef(false);
  const persistedBatchKeyRef = useRef<string>("");
  const verifiedPostMeasureRef = useRef<Set<string>>(new Set());
  const programmaticMoveUntilRef = useRef<number>(0);

  const callbacksRef = useRef({
    onSemanticLevelChange,
    onViewportChange,
    onDiffRollupChange,
    onBatchPersistLayout,
    onToggleBranch,
    onDrillCluster,
    onDrillBranch,
    onJumpPortal,
  });
  callbacksRef.current = {
    onSemanticLevelChange,
    onViewportChange,
    onDiffRollupChange,
    onBatchPersistLayout,
    onToggleBranch,
    onDrillCluster,
    onDrillBranch,
    onJumpPortal,
  };

  const stableToggleBranch = useCallback((id: string) => callbacksRef.current.onToggleBranch?.(id), []);
  const stableDrillCluster = useCallback((domain: string, repId: string) => callbacksRef.current.onDrillCluster?.(domain, repId), []);
  const stableDrillBranch = useCallback((anchorId: string) => callbacksRef.current.onDrillBranch?.(anchorId), []);
  const stableJumpPortal = useCallback((targetId: string) => callbacksRef.current.onJumpPortal?.(targetId), []);

  // Compute deterministic incremental layout over the canonical graph (never mutates persisted coords).
  const layoutResult = useMemo(() => {
    if (layoutModeOverride === "dagre_legacy") {
      return {
        positions: legacyDagreLayout(graph.nodes, graph.edges),
        changedIds: [] as string[],
        spineEdgeIds: new Set<string>(),
      };
    }
    const candidate: LayoutCandidateId = layoutModeOverride === "radial_sector" ? "radial_sector" : "hybrid_spine";
    return computeLayout({
      graph,
      mode: layoutModeOverride ? "tidy_full" : "incremental",
      candidate,
    });
  }, [graph, layoutModeOverride]);

  // Persist newly auto-placed unpositioned nodes in a single batch (zero #6 revisions)
  useEffect(() => {
    if (layoutModeOverride || !callbacksRef.current.onBatchPersistLayout || layoutResult.changedIds.length === 0) return;
    const key = layoutResult.changedIds.join(",");
    if (persistedBatchKeyRef.current === key) return;
    persistedBatchKeyRef.current = key;

    const updates = layoutResult.changedIds
      .map((id) => {
        const p = layoutResult.positions.get(id);
        return p ? { id, x: p.x, y: p.y } : null;
      })
      .filter((u): u is { id: string; x: number; y: number } => u !== null);

    if (updates.length > 0) {
      callbacksRef.current.onBatchPersistLayout(updates);
    }
  }, [layoutResult, layoutModeOverride]);

  // Build bounded semantic projection for the current zoom level
  const projection = useMemo(
    () =>
      buildSemanticProjection({
        graph,
        positions: layoutResult.positions,
        level,
        viewMode,
        activeDomain,
        focusId,
        depth,
        expanded,
        collapsed,
        onlyFrontiers,
        diff,
        comparisonMode,
        lens,
      }),
    [graph, layoutResult.positions, level, viewMode, activeDomain, focusId, depth, expanded, collapsed, onlyFrontiers, diff, comparisonMode, lens],
  );

  useEffect(() => {
    callbacksRef.current.onDiffRollupChange?.(projection.diffRollup);
  }, [projection.diffRollup]);

  const { backEdgeIds } = useMemo(
    () => breakCyclesDeterministically(projection.mountedNodes, projection.mountedEdges),
    [projection.mountedNodes, projection.mountedEdges],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<MapNodeData>>([]);

  // Sync React Flow nodes from bounded projection
  useEffect(() => {
    const hasDrafts = graph.nodes.some((n) => n.proposalId !== null);
    const showDiffVisuals = viewMode === "diff";
    const nextNodes: Node<MapNodeData>[] = [];

    if (projection.level === "L1_global") {
      for (const cluster of projection.clusters) {
        nextNodes.push({
          id: cluster.id,
          type: "cluster",
          draggable: false,
          position: cluster.position,
          data: { cluster, onDrillCluster: stableDrillCluster },
        });
      }
    } else {
      for (const node of projection.mountedNodes) {
        const bounds = estimateNodeBounds(node, projection.level);
        const pos =
          !layoutModeOverride && node.x != null && node.y != null
            ? { x: node.x, y: node.y }
            : (layoutResult.positions.get(node.id) ?? { x: 0, y: 0 });
        nextNodes.push({
          id: node.id,
          type: "card",
          draggable: !node.pinned,
          position: pos,
          selected: selection?.kind === "node" && selection.id === node.id,
          data: {
            node,
            estimatedWidth: bounds.width,
            level: projection.level,
            isFocus: node.id === focusId,
            hiddenBelow: projection.hiddenBelow.get(node.id) ?? 0,
            collapsed: collapsed.has(node.id),
            draft: node.proposalId !== null,
            existing: Boolean(hasDrafts && node.proposalId === null),
            dimmed: projection.dimmedNodeIds.has(node.id),
            diffEntries: showDiffVisuals ? (projection.diffRollup.byNodeId.get(node.id) ?? []) : [],
            anchorDiffBadge: projection.diffRollup.byCollapsedAnchor.get(node.id) ?? null,
            onToggleBranch: onToggleBranch ? stableToggleBranch : undefined,
          },
        });
      }

      for (const capsule of projection.summaryCapsules) {
        nextNodes.push({
          id: capsule.id,
          type: "summary",
          draggable: false,
          position: capsule.position,
          data: { capsule, onDrillBranch: stableDrillBranch },
        });
      }

      for (const portal of projection.portals) {
        nextNodes.push({
          id: portal.id,
          type: "portal",
          draggable: false,
          position: portal.position,
          data: { portal, onJumpPortal: stableJumpPortal },
        });
      }

      for (const ghost of projection.ghosts) {
        nextNodes.push({
          id: ghost.id,
          type: "ghost",
          draggable: false,
          position: ghost.position,
          data: { ghost },
        });
      }
    }

    setNodes(nextNodes);
  }, [
    projection,
    viewMode,
    layoutResult.positions,
    layoutModeOverride,
    selection,
    focusId,
    collapsed,
    graph.nodes,
    onToggleBranch,
    stableToggleBranch,
    stableDrillCluster,
    stableDrillBranch,
    stableJumpPortal,
    setNodes,
  ]);

  // Single-shot post-measure verification for newly placed unpositioned nodes (Spec §4.2)
  useEffect(() => {
    if (layoutModeOverride || projection.level === "L1_global" || layoutResult.changedIds.length === 0) return;
    const unverified = layoutResult.changedIds.filter((id) => !verifiedPostMeasureRef.current.has(id));
    if (unverified.length === 0) return;

    const measuredMap = new Map<string, NodeBounds>();
    let allMeasured = true;
    for (const rfNode of nodes) {
      if (rfNode.type !== "card") continue;
      if (rfNode.measured?.width && rfNode.measured?.height) {
        measuredMap.set(rfNode.id, { width: rfNode.measured.width, height: rfNode.measured.height });
      } else if (unverified.includes(rfNode.id)) {
        allMeasured = false;
      }
    }
    if (!allMeasured || measuredMap.size === 0) return;

    for (const id of unverified) verifiedPostMeasureRef.current.add(id);

    const { positions: verifiedPositions, nudgedIds } = verifyMeasuredBounds(
      graph,
      layoutResult.positions,
      measuredMap,
      new Set(unverified),
    );
    if (nudgedIds.length > 0 && onBatchPersistLayout) {
      const updates = nudgedIds
        .map((id) => {
          const p = verifiedPositions.get(id);
          return p ? { id, x: p.x, y: p.y } : null;
        })
        .filter((u): u is { id: string; x: number; y: number } => u !== null);
      if (updates.length > 0) onBatchPersistLayout(updates);
    }
  }, [nodes, graph, layoutResult, layoutModeOverride, projection.level, onBatchPersistLayout]);

  // Initial camera setup (only ONCE per mount — never auto-fits on subsequent mutations!)
  useEffect(() => {
    if (initialCameraAppliedRef.current || graph.nodes.length === 0) return;
    initialCameraAppliedRef.current = true;

    const saved = loadSavedCamera();
    if (saved) {
      void setViewport(saved, { duration: 0 });
      setLocalViewport(saved);
      if (!disableSemanticZoom) {
        const lvl = resolveSemanticZoomLevel(saved.zoom, level);
        setInternalLevel(lvl);
        onSemanticLevelChange?.(lvl, saved.zoom);
      }
      return;
    }

    // Default entry frames a focused readable neighborhood (never a giant global hairball).
    const targetNode =
      (focusId ? graph.nodes.find((n) => n.id === focusId) : undefined) ??
      graph.nodes.find((n) => n.frontier) ??
      graph.nodes[0];
    if (targetNode) {
      const p = layoutResult.positions.get(targetNode.id) ?? { x: targetNode.x ?? 0, y: targetNode.y ?? 0 };
      const initialZoom = graph.nodes.length >= 160 ? 0.28 : 0.88;
      if (graph.nodes.length >= 160 && !focusId && !disableSemanticZoom) {
        setInternalLevel("L1_global");
        onSemanticLevelChange?.("L1_global", initialZoom);
        void setViewport({ x: 80, y: 80, zoom: initialZoom }, { duration: 0 });
      } else {
        void setCenter(p.x + 120, p.y + 40, { zoom: 0.9, duration: 0 });
      }
    }
  }, [graph.nodes, focusId, layoutResult.positions, setViewport, setCenter, disableSemanticZoom, level, onSemanticLevelChange]);

  // Intentional center target (from sidebar / search / inspector)
  useEffect(() => {
    if (!centerTarget) return;
    const duration = prefersReducedMotion() ? 0 : 240;
    const rfNode = getNode(centerTarget.id);
    const pos = rfNode?.position ?? layoutResult.positions.get(centerTarget.id);
    if (!pos) return;
    programmaticMoveUntilRef.current = Date.now() + duration + 120;
    const targetZoom = Math.max(getViewport().zoom, 0.85);
    void setCenter(pos.x + 110, pos.y + 40, { zoom: targetZoom, duration });
  }, [centerTarget, getNode, layoutResult.positions, getViewport, setCenter]);

  // Intentional camera commands (Fit All, Focus on Node, Restore Viewport, Explicit Zoom Level)
  useEffect(() => {
    if (!cameraCommand) return;
    const duration = prefersReducedMotion() ? 0 : 240;
    programmaticMoveUntilRef.current = Date.now() + duration + 120;

    if (cameraCommand.kind === "fit_all") {
      void fitView({ padding: 0.16, duration, minZoom: 0.14, maxZoom: 1.0 });
    } else if (cameraCommand.kind === "set_viewport" && cameraCommand.viewport) {
      void setViewport(cameraCommand.viewport, { duration });
      setLocalViewport(cameraCommand.viewport);
      saveCamera(cameraCommand.viewport);
    } else if (cameraCommand.kind === "center_node" && cameraCommand.nodeId) {
      const rfNode = getNode(cameraCommand.nodeId);
      const pos = rfNode?.position ?? layoutResult.positions.get(cameraCommand.nodeId);
      if (pos) {
        void setCenter(pos.x + 110, pos.y + 40, { zoom: cameraCommand.zoom ?? 0.92, duration });
      }
    } else if (cameraCommand.kind === "set_zoom" && cameraCommand.zoom !== undefined) {
      const vp = getViewport();
      const next = { ...vp, zoom: cameraCommand.zoom };
      void setViewport(next, { duration });
      setLocalViewport(next);
      saveCamera(next);
    }
  }, [cameraCommand, fitView, setViewport, setCenter, getNode, getViewport, layoutResult.positions]);

  const handleMove = useCallback(
    (_: unknown, vp: Viewport) => {
      const next: CameraViewport = { x: vp.x, y: vp.y, zoom: vp.zoom };
      setLocalViewport(next);
      callbacksRef.current.onViewportChange?.(next);
      if (!disableSemanticZoom && Date.now() >= programmaticMoveUntilRef.current) {
        const nextLevel = resolveSemanticZoomLevel(vp.zoom, level);
        if (nextLevel !== level) {
          setInternalLevel(nextLevel);
          callbacksRef.current.onSemanticLevelChange?.(nextLevel, vp.zoom);
        }
      }
    },
    [disableSemanticZoom, level],
  );

  const handleMoveEnd = useCallback(
    (_: unknown, vp: Viewport) => {
      const next: CameraViewport = { x: vp.x, y: vp.y, zoom: vp.zoom };
      setLocalViewport(next);
      saveCamera(next);
      callbacksRef.current.onViewportChange?.(next);
      if (!disableSemanticZoom && Date.now() >= programmaticMoveUntilRef.current) {
        const nextLevel = resolveSemanticZoomLevel(vp.zoom, level);
        if (nextLevel !== level) {
          setInternalLevel(nextLevel);
          callbacksRef.current.onSemanticLevelChange?.(nextLevel, vp.zoom);
        }
      }
    },
    [disableSemanticZoom, level],
  );

  // Build React Flow edges with perimeter routing, spine vs cross-link classes, and progressive labels
  const edges: Edge[] = useMemo(() => {
    if (projection.level === "L1_global") {
      return projection.clusterEdges.map((ce) => ({
        id: ce.id,
        source: ce.sourceClusterId,
        target: ce.targetClusterId,
        sourceHandle: "s-right",
        targetHandle: "t-left",
        label: `${ce.edgeCount}`,
        className: `edge-cluster-link${ce.hasDiffChange ? " edge-diff-changed" : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
      }));
    }

    const nodeById = new Map(projection.mountedNodes.map((n) => [n.id, n]));
    const incomingCount = new Map<string, number>();
    for (const e of projection.mountedEdges) {
      incomingCount.set(e.targetId, (incomingCount.get(e.targetId) ?? 0) + 1);
    }

    const activeNodeId = hoveredNodeId ?? (selection?.kind === "node" ? selection.id : null);
    const out: Edge[] = [];

    for (const e of projection.mountedEdges) {
      const sNode = nodeById.get(e.sourceId);
      const tNode = nodeById.get(e.targetId);
      const sPos = !layoutModeOverride && sNode?.x != null && sNode?.y != null
        ? { x: sNode.x, y: sNode.y }
        : (layoutResult.positions.get(e.sourceId) ?? { x: 0, y: 0 });
      const tPos = !layoutModeOverride && tNode?.x != null && tNode?.y != null
        ? { x: tNode.x, y: tNode.y }
        : (layoutResult.positions.get(e.targetId) ?? { x: 0, y: 0 });
      const sBounds = sNode ? estimateNodeBounds(sNode, projection.level) : { width: 200, height: 68 };
      const tBounds = tNode ? estimateNodeBounds(tNode, projection.level) : { width: 200, height: 68 };

      const routing = routeEdgeHandles(
        e,
        sNode,
        tNode,
        sPos,
        tPos,
        sBounds,
        tBounds,
        layoutResult.spineEdgeIds,
        backEdgeIds,
        incomingCount.get(e.targetId) ?? 1,
      );

      const isSelected = selection?.kind === "edge" && selection.id === e.id;
      const isHovered = hoveredEdgeId === e.id;
      const isIncidentToActive = activeNodeId !== null && (e.sourceId === activeNodeId || e.targetId === activeNodeId);
      const isDiffEdge = viewMode === "diff" && projection.diffRollup.byEdgeId.has(e.id);

      // Progressive edge labels (Spec §5.1): hidden at L1/L2 and resting L3; shown on hover, select, incident, diff, or L4.
      const showLabel =
        projection.level === "L4_detail" ||
        isSelected ||
        isHovered ||
        isIncidentToActive ||
        isDiffEdge;

      const mark = authorshipMark(e.authorship);
      const classes = [`edge-${e.type}`];
      if (e.proposalId) classes.push("edge-draft");
      if (routing.isPrimarySpine) classes.push("edge-spine");
      else classes.push("edge-cross");
      if (routing.isCrossDomain) classes.push("edge-cross-domain");
      if (routing.isBackEdge) classes.push("edge-back");
      if (routing.isSecondaryParent) classes.push("edge-secondary");
      if (isIncidentToActive || isHovered) classes.push("edge-highlighted");
      if (isDiffEdge) classes.push("edge-diff-changed");

      out.push({
        id: e.id,
        source: e.sourceId,
        target: e.targetId,
        sourceHandle: `s-${routing.sourceSide}`,
        targetHandle: `t-${routing.targetSide}`,
        label: showLabel ? `${EDGE_TYPE_LABEL[e.type]}${mark ? ` ${mark}` : ""}` : undefined,
        className: classes.join(" "),
        selected: isSelected,
        markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15 },
      });
    }

    // Connect L2 summary capsules to their anchor nodes
    for (const cap of projection.summaryCapsules) {
      out.push({
        id: `cap-edge:${cap.id}`,
        source: cap.anchorNodeId,
        target: cap.id,
        sourceHandle: "s-right",
        targetHandle: "t-left",
        className: "edge-capsule",
      });
    }

    // Connect cross-link portals to their visible endpoints
    for (const portal of projection.portals) {
      out.push({
        id: `portal-edge:${portal.id}`,
        source: portal.direction === "outgoing" ? portal.connectedVisibleId : portal.id,
        target: portal.direction === "outgoing" ? portal.id : portal.connectedVisibleId,
        sourceHandle: "s-right",
        targetHandle: "t-left",
        className: "edge-portal",
      });
    }

    // Connect removed ghosts to their surviving historical neighbors in Diff/Before view
    for (const ghost of projection.ghosts) {
      if (ghost.anchorNeighborId) {
        out.push({
          id: `ghost-edge:${ghost.id}`,
          source: ghost.anchorNeighborId,
          target: ghost.id,
          sourceHandle: "s-right",
          targetHandle: "t-left",
          label: "removed",
          className: "edge-ghost",
        });
      }
    }

    return out;
  }, [projection, layoutResult, layoutModeOverride, backEdgeIds, selection, hoveredEdgeId, hoveredNodeId]);

  // Compute directional offscreen change indicators when Diff view is active at L3/L4
  const offscreenIndicators = useMemo(() => {
    if (viewMode !== "diff" || !diff || projection.level === "L1_global" || projection.mountedNodes.length === 0) return [];
    const changedMountedIds = new Set<string>();
    const posMap = new Map<string, Point>();
    const titleMap = new Map<string, string>();
    for (const n of projection.mountedNodes) {
      if (projection.diffRollup.byNodeId.has(n.id)) changedMountedIds.add(n.id);
      posMap.set(n.id, n.x != null && n.y != null ? { x: n.x, y: n.y } : (layoutResult.positions.get(n.id) ?? { x: 0, y: 0 }));
      titleMap.set(n.id, n.title);
    }
    const rect = containerRef.current?.getBoundingClientRect();
    const size = rect ? { width: rect.width, height: rect.height } : { width: 960, height: 640 };
    return computeOffscreenChanges(changedMountedIds, posMap, titleMap, viewport, size);
  }, [diff, projection, layoutResult.positions, viewport]);

  return (
    <div ref={containerRef} className="canvas-inner" data-semantic-level={projection.level} data-view-mode={viewMode}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onMove={handleMove}
        onMoveEnd={handleMoveEnd}
        onNodeMouseEnter={(_, n) => n.type === "card" && setHoveredNodeId(n.id)}
        onNodeMouseLeave={() => setHoveredNodeId(null)}
        onEdgeMouseEnter={(_, e) => setHoveredEdgeId(e.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        onNodeClick={(_, n) => {
          if (n.type === "card") onSelect({ kind: "node", id: n.id });
        }}
        onNodeDoubleClick={(_, n) => {
          if (n.type === "card") onOpen?.(n.id);
        }}
        onNodeDragStop={(_, n) => {
          if (n.type !== "card") return;
          const domainNode = (n.data as CardData).node;
          if (domainNode.pinned || !onNodeMove) return;
          const x = Math.round(n.position.x / 4) * 4;
          const y = Math.round(n.position.y / 4) * 4;
          if (domainNode.x !== x || domainNode.y !== y) {
            onNodeMove(n.id, x, y);
          }
        }}
        onEdgeClick={(_, e) => {
          if (!e.id.startsWith("clink:") && !e.id.startsWith("cap-edge:") && !e.id.startsWith("portal-edge:") && !e.id.startsWith("ghost-edge:")) {
            onSelect({ kind: "edge", id: e.id });
          }
        }}
        onPaneClick={() => onSelect(null)}
        onConnect={(c) => c.source && c.target && onConnect(c.source, c.target)}
        minZoom={0.14}
        maxZoom={2.2}
        deleteKeyCode={null}
        colorMode="system"
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={(n) => {
            if (n.type === "cluster") return "#2f5bd3";
            if (n.type === "ghost") return "#b4372f";
            if (n.type !== "card") return "#8f8a80";
            const data = n.data as CardData;
            const color = MINIMAP_COLORS[data.node.type] ?? "#8f8a80";
            return data.draft ? `${color}77` : color;
          }}
          maskColor="var(--minimap-mask, rgba(0, 0, 0, 0.08))"
        />
      </ReactFlow>

      {offscreenIndicators.length > 0 && (
        <div className="offscreen-indicators" aria-label="Offscreen changed nodes">
          {offscreenIndicators.map((ind) => (
            <button
              key={ind.edge}
              type="button"
              className={`offscreen-pill offscreen-${ind.edge}`}
              data-offscreen-edge={ind.edge}
              onClick={() => {
                onSelect({ kind: "node", id: ind.nodeId });
                const pos = layoutResult.positions.get(ind.nodeId);
                if (pos) void setCenter(pos.x + 110, pos.y + 40, { zoom: Math.max(viewport.zoom, 0.85), duration: prefersReducedMotion() ? 0 : 240 });
              }}
            >
              {ind.edge === "left" ? "←" : ind.edge === "right" ? "→" : ind.edge === "top" ? "↑" : "↓"} {ind.count}{" "}
              {ind.count === 1 ? "change" : "changes"} offscreen
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
