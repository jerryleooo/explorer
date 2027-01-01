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
  useStore as useFlowStore,
  type Edge,
  type Node,
  type NodeProps,
  type Viewport,
} from "@xyflow/react";
import { useEffect, useMemo, useRef, type MutableRefObject, type ReactNode } from "react";
import type { ExplorationEdge, ExplorationNode, Graph, NodeType } from "../../src/domain/types";
import { EDGE_TYPE_LABEL, NODE_TYPE_LABEL, STATUS_LABEL, authorshipMark } from "../labels";
import { getMessages, useMessages } from "../messages";

export type Selection = { kind: "node" | "edge"; id: string } | null;

interface CardData extends Record<string, unknown> {
  node: ExplorationNode;
  isFocus: boolean;
  hiddenBelow: number;
  collapsed: boolean;
  /** Draft nodes of a proposal render dashed until accepted. */
  draft: boolean;
  /** Long-term nodes shown inside a proposal for context. */
  existing: boolean;
  onToggleBranch?: (id: string) => void;
  diff?: NodeDecoration;
}

/** How a node reads inside a comparison. Words and glyphs carry the meaning; colour only reinforces it. */
export interface NodeDecoration {
  /** e.g. "+ Added", "Δ Draft", "− Removed"; empty for unchanged context. */
  badge: string;
  /** Space-separated state classes: added, changed, removed, merged, frontier, draft, ghost, unchanged. */
  tone: string;
  /** Extra frontier or source words shown beside the badge. */
  extra?: string[];
  alsoChanged?: number[];
  /** Hidden changes beneath a collapsed branch, e.g. "+3 · Δ1 · −1". */
  aggregate?: string;
  /** Connections elided by the Changes Only lens. */
  elided?: number;
  readOnly: boolean;
}

export interface EdgeDecoration {
  badge: string;
  tone: string;
}

export interface CameraHandle {
  getViewport(): Viewport;
  setViewport(viewport: Viewport, duration: number): void;
  size(): { width: number; height: number };
}

const NODE_WIDTH = 240;
const NODE_HEIGHT = 92;

const MINIMAP_COLORS: Record<NodeType, string> = {
  question: "#2f6fd6",
  hypothesis: "#8250c4",
  evidence: "#12877a",
  experiment: "#b8770b",
  finding: "#2e8540",
  opportunity: "#c2417a",
};

function layout(nodes: ExplorationNode[], edges: ExplorationEdge[]): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 90 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const e of edges) g.setEdge(e.sourceId, e.targetId);
  dagre.layout(g);
  return new Map(
    nodes.map((n) => {
      const p = g.node(n.id);
      return [n.id, { x: Math.round((p.x - NODE_WIDTH / 2) / 4) * 4, y: Math.round((p.y - NODE_HEIGHT / 2) / 4) * 4 }];
    }),
  );
}

function NodeCard({ data, selected }: NodeProps<Node<CardData>>) {
  const { node, isFocus, hiddenBelow, collapsed, draft, existing, onToggleBranch, diff } = data;
  // Semantic zoom: far out, only the title remains, larger.
  const compact = useFlowStore((s) => s.transform[2] < 0.55);
  const m = getMessages();
  const mark = authorshipMark(node.authorship);
  const classes = ["card", `type-${node.type}`, `status-${node.status}`];
  if (isFocus) classes.push("focus");
  if (selected) classes.push("selected");
  if (draft) classes.push("draft");
  if (node.frontier) classes.push("frontier");
  if (node.pinned) classes.push("pinned");
  if (compact) classes.push("compact");
  if (diff) classes.push(...diff.tone.split(" ").map((tone) => `diff-${tone}`));
  const description = diff ? [node.title, diff.badge || m.cardUnchanged, ...(diff.extra ?? []), diff.aggregate ? m.cardHiddenBelow(diff.aggregate) : ""].filter(Boolean).join(", ") : undefined;

  return (
    <div className={classes.join(" ")} aria-label={description} role={diff ? "group" : undefined}>
      <Handle type="target" position={Position.Left} isConnectable={!diff?.readOnly} />
      {diff && (diff.badge || diff.extra?.length) ? (
        <div className="diff-badges">
          {diff.badge && <span className="diff-badge">{diff.badge}</span>}
          {diff.extra?.map((word) => <span key={word} className="diff-badge extra">{word}</span>)}
        </div>
      ) : null}
      {diff?.alsoChanged?.length ? <span className="diff-also">↻ rev {diff.alsoChanged.join(", ")}</span> : null}
      {!compact && (
        <div className="card-meta">
          <span className="type-dot" />
          <span>{NODE_TYPE_LABEL[node.type]}</span>
          {mark && <span className="ai-mark" title={node.authorship === "ai" ? m.cardAiGenerated : m.cardHumanAi}>{mark}</span>}
          {existing && <span className="tag">{m.cardExisting}</span>}
          {node.status !== "open" && <span className={`status status-${node.status}`}>{STATUS_LABEL[node.status]}</span>}
          {node.frontier && <span className="frontier-pill">{m.cardFrontier}</span>}
          {node.pinned && <span className="pin-badge" title={m.cardPositionLocked}>⌖</span>}
        </div>
      )}
      <div className="card-title">{node.title}</div>
      {!compact && node.frontier?.nextAction && <div className="card-sub">→ {node.frontier.nextAction}</div>}
      {onToggleBranch && (hiddenBelow > 0 || collapsed) && (
        <button
          className="branch-toggle nodrag"
          onClick={(e) => {
            e.stopPropagation();
            onToggleBranch(node.id);
          }}
          title={collapsed ? m.cardExpandBranch : m.cardShowHidden}
        >
          {m.cardMoreNodes(hiddenBelow)}
          {diff?.aggregate && <span className="branch-changes"> · {diff.aggregate}</span>}
        </button>
      )}
      {diff?.elided ? <span className="diff-elided">⋯ {diff.elided} hidden {diff.elided === 1 ? "link" : "links"}</span> : null}
      <Handle type="source" position={Position.Right} isConnectable={!diff?.readOnly} />
    </div>
  );
}

const nodeTypes = { card: NodeCard };

export interface GraphCanvasProps {
  graph: Graph;
  visible?: ReadonlySet<string>;
  /** Nodes to compute positions over, when some are hidden by a view filter that must not move the others. */
  laidOut?: ReadonlySet<string>;
  hiddenBelow?: ReadonlyMap<string, number>;
  collapsed?: ReadonlySet<string>;
  focusId?: string;
  selection: Selection;
  centerTarget?: { id: string; seq: number } | null;
  onSelect: (selection: Selection) => void;
  onOpen?: (nodeId: string) => void;
  /** Right-click or the keyboard's menu key on a node, in client coordinates. Without it the browser's own menu shows. */
  onNodeMenu?: (nodeId: string, at: { x: number; y: number }) => void;
  onConnect: (sourceId: string, targetId: string) => void;
  onNodeMove?: (nodeId: string, x: number, y: number) => void;
  onToggleBranch?: (nodeId: string) => void;
  /** Placement decided outside the canvas (comparisons), so filtering never moves a node. */
  positions?: ReadonlyMap<string, { x: number; y: number }>;
  decorations?: { nodes: ReadonlyMap<string, NodeDecoration>; edges: ReadonlyMap<string, EdgeDecoration> };
  /** Restore this camera instead of fitting; `autoFit: false` leaves the camera to the owner. */
  initialViewport?: Viewport;
  autoFit?: boolean;
  camera?: MutableRefObject<CameraHandle | null>;
  onReady?: () => void;
  onCameraChange?: (viewport: Viewport, byUser: boolean) => void;
  children?: ReactNode;
}

export function GraphCanvas(props: GraphCanvasProps) {
  const { graph, visible, laidOut = visible, hiddenBelow, collapsed, focusId, selection, centerTarget, onSelect, onOpen, onNodeMenu, onConnect, onNodeMove, onToggleBranch } = props;
  const { positions: providedPositions, decorations, initialViewport, autoFit = true, camera, onReady, onCameraChange } = props;
  const { setCenter, getNode, getViewport, setViewport } = useReactFlow();
  const width = useFlowStore((s) => s.width);
  const height = useFlowStore((s) => s.height);

  useEffect(() => {
    if (!camera) return;
    camera.current = {
      getViewport,
      setViewport: (viewport, duration) => void setViewport(viewport, { duration }),
      size: () => ({ width, height }),
    };
    return () => {
      camera.current = null;
    };
  }, [camera, getViewport, setViewport, width, height]);

  const measured = width > 0 && height > 0;
  useEffect(() => {
    if (measured) onReady?.();
    // Once per mounted canvas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measured]);
  const shownNodes = useMemo(() => graph.nodes.filter((n) => !visible || visible.has(n.id)), [graph.nodes, visible]);
  const shownIds = useMemo(() => new Set(shownNodes.map((n) => n.id)), [shownNodes]);
  const shownEdges = useMemo(
    () => graph.edges.filter((e) => shownIds.has(e.sourceId) && shownIds.has(e.targetId)),
    [graph.edges, shownIds],
  );
  const layoutNodes = useMemo(() => graph.nodes.filter((n) => !laidOut || laidOut.has(n.id)), [graph.nodes, laidOut]);
  const positions = useMemo(() => {
    if (providedPositions) return new Map<string, { x: number; y: number }>();
    const ids = new Set(layoutNodes.map((n) => n.id));
    return layout(layoutNodes, graph.edges.filter((e) => ids.has(e.sourceId) && ids.has(e.targetId)));
  }, [providedPositions, layoutNodes, graph.edges]);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<CardData>>([]);
  // Where each laid-out node sits, including ones a view filter currently hides.
  const cachedPositions = useRef(new Map<string, { x: number; y: number }>());

  useEffect(() => {
    setNodes((previous) => {
      const prior = new Map(cachedPositions.current);
      for (const n of previous) prior.set(n.id, n.position);
      cachedPositions.current = new Map(layoutNodes.flatMap((node) => {
        const position = prior.get(node.id) ?? positions.get(node.id);
        return position ? [[node.id, position]] : [];
      }));
      const existingContext = !decorations && graph.nodes.some((n) => n.proposalId);
      return shownNodes.map((node) => ({
        id: node.id,
        type: "card",
        draggable: !node.pinned && !decorations?.nodes.get(node.id)?.readOnly,
        position:
          providedPositions?.get(node.id) ??
          (node.x != null && node.y != null
            ? { x: node.x, y: node.y }
            : (cachedPositions.current.get(node.id) ?? { x: 0, y: 0 })),
        selected: selection?.kind === "node" && selection.id === node.id,
        data: {
          node,
          isFocus: node.id === focusId,
          hiddenBelow: hiddenBelow?.get(node.id) ?? 0,
          collapsed: collapsed?.has(node.id) ?? false,
          draft: !decorations && node.proposalId !== null,
          existing: existingContext && node.proposalId === null,
          onToggleBranch,
          diff: decorations?.nodes.get(node.id),
        },
      }));
    });
  }, [shownNodes, layoutNodes, positions, providedPositions, decorations, selection, focusId, hiddenBelow, collapsed, graph.nodes, onToggleBranch, setNodes]);

  useEffect(() => {
    if (!centerTarget) return;
    const rfNode = getNode(centerTarget.id);
    if (!rfNode) return;
    void setCenter(rfNode.position.x + NODE_WIDTH / 2, rfNode.position.y + NODE_HEIGHT / 2, { zoom: 1, duration: 280 });
  }, [centerTarget, getNode, setCenter]);

  // The edge labels bake in the active language, so a language change must rebuild them.
  const language = useMessages();
  const edges: Edge[] = useMemo(
    () =>
      shownEdges.map((e) => {
        const mark = authorshipMark(e.authorship);
        const diff = decorations?.edges.get(e.id);
        const relation = `${EDGE_TYPE_LABEL[e.type]}${mark ? ` ${mark}` : ""}`;
        const tones = diff ? ` ${diff.tone.split(" ").map((tone) => `diff-edge-${tone}`).join(" ")}` : "";
        return {
          id: e.id,
          source: e.sourceId,
          target: e.targetId,
          label: diff?.badge ? `${diff.badge} · ${relation}` : relation,
          ariaLabel: diff ? getMessages().edgeAria(relation, diff.badge || getMessages().unchangedLower) : undefined,
          className: `edge-${e.type}${e.proposalId && !decorations ? " edge-draft" : ""}${tones}`,
          selected: selection?.kind === "edge" && selection.id === e.id,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        };
      }),
    [shownEdges, selection, decorations, language],
  );

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onNodeClick={(_, n) => onSelect({ kind: "node", id: n.id })}
      onNodeDoubleClick={(_, n) => onOpen?.(n.id)}
      onNodeContextMenu={
        onNodeMenu &&
        ((e, n) => {
          e.preventDefault();
          // A keyboard-opened menu may carry no pointer position; use the card itself.
          const box = e.currentTarget.getBoundingClientRect();
          onNodeMenu(n.id, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: box.left + 16, y: box.top + 16 });
        })
      }
      onNodeDragStop={(_, n) => {
        const domainNode = (n.data as CardData).node;
        if (domainNode.pinned || !onNodeMove) return;
        const x = Math.round(n.position.x / 4) * 4;
        const y = Math.round(n.position.y / 4) * 4;
        if (domainNode.x !== x || domainNode.y !== y) {
          onNodeMove(n.id, x, y);
        }
      }}
      onEdgeClick={(_, e) => onSelect({ kind: "edge", id: e.id })}
      onPaneClick={() => onSelect(null)}
      onConnect={(c) => c.source && c.target && onConnect(c.source, c.target)}
      fitView={autoFit && !initialViewport}
      fitViewOptions={{ padding: 0.2, maxZoom: 1.1 }}
      defaultViewport={initialViewport}
      onMoveEnd={(event, viewport) => onCameraChange?.(viewport, event !== null)}
      minZoom={0.15}
      deleteKeyCode={null}
      colorMode="system"
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={24} size={1} />
      <Controls
        showInteractive={false}
        onZoomIn={() => onCameraChange?.(getViewport(), true)}
        onZoomOut={() => onCameraChange?.(getViewport(), true)}
        onFitView={() => onCameraChange?.(getViewport(), true)}
      />
      <MiniMap
        pannable
        zoomable
        nodeColor={(n) => {
          const data = n.data as CardData | undefined;
          if (!data) return "#8f8a80";
          const color = MINIMAP_COLORS[data.node.type] ?? "#8f8a80";
          return data.draft ? `${color}77` : color;
        }}
        maskColor="var(--minimap-mask, rgba(0, 0, 0, 0.08))"
      />
      {props.children}
    </ReactFlow>
  );
}
