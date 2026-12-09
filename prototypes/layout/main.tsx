/**
 * §4.1 prototype comparison inside React Flow. Cards are measured in the real DOM, then laid out.
 * ?layout=dagre|a|b &fixture=42|120|appended-before|appended
 */
import dagre from "@dagrejs/dagre";
import { Background, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ExplorationNode, Graph } from "../../src/domain/types";
import {
  analyzeTopology,
  createLayoutEngine,
  directionalSpine,
  radialSector,
  type NodeBounds,
  type NodePlacement,
  type Point,
} from "../../src/layout";
import { buildGraph, extended, representative } from "../../tests/fixtures/bilingualExplorationFixtures";
import "./styles.css";

const params = new URLSearchParams(location.search);
const layout = params.get("layout") ?? "a";
const fixture = params.get("fixture") ?? "42";

const LAYOUT_NAMES: Record<string, string> = {
  dagre: "Current: global Dagre LR, uniform 240×92",
  a: directionalSpine.name,
  b: radialSector.name,
};

/** Twelve bilingual nodes appended around an existing branch. */
function withAppended(base: Graph): Graph {
  const titles = [
    "追加",
    "A follow-up question that wraps over several lines because it is deliberately long and detailed",
    "新的证据：多行中文标题需要完整显示，不能被裁剪，也不能压住已经摆好的卡片",
    "Short follow-up",
  ];
  const parents = ["i4", "i4", "i4", "i4", "n00", "n01", "i7", "i9", "n07", "i2", "i2", "n10"];
  const extra = buildGraph(
    parents.map((_, i) => [`n${String(i).padStart(2, "0")}`, "evidence", `${titles[i % 4]!} ${i}`, base.nodes[0]!.domain]),
    [],
  );
  return {
    nodes: [...base.nodes, ...extra.nodes.map((n) => ({ ...n, createdAt: "2026-02-01T00:00:00.000Z" }))],
    edges: [...base.edges, ...extra.nodes.map((n, i) => ({ ...base.edges[0]!, id: `new-${n.id}`, sourceId: parents[i]!, targetId: n.id }))],
  };
}

const base = fixture === "120" ? extended() : representative();
const graph = fixture === "appended" ? withAppended(base) : base;
const PINNED = fixture.startsWith("appended") ? new Set(["i12", "i13"]) : new Set<string>();
const isNew = (id: string) => fixture === "appended" && id.startsWith("n");

function Card({ node, size }: { node: ExplorationNode; size?: NodeBounds }) {
  const classes = ["proto-card", `type-${node.type}`, layout === "dagre" ? "uniform" : "", isNew(node.id) ? "new" : ""];
  return (
    <div className={classes.join(" ")} style={size} data-node={node.id}>
      <div className="proto-meta">
        {node.type}
        {PINNED.has(node.id) ? " · ⌖ pinned" : ""}
        {node.frontier ? " · ◎" : ""}
      </div>
      <div className="proto-title">{node.title}</div>
    </div>
  );
}

const SIDES = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom };

function CardNode({ data }: NodeProps<Node<{ node: ExplorationNode; size?: NodeBounds }>>) {
  return (
    <>
      {Object.entries(SIDES).map(([id, position]) => (
        <span key={id}>
          <Handle type="source" id={`s-${id}`} position={position} />
          <Handle type="target" id={`t-${id}`} position={position} />
        </span>
      ))}
      <Card node={data.node} size={data.size} />
    </>
  );
}

const nodeTypes = { card: CardNode };

function dagrePositions(g: Graph): Map<string, Point> {
  const d = new dagre.graphlib.Graph();
  d.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 90 });
  d.setDefaultEdgeLabel(() => ({}));
  for (const n of g.nodes) d.setNode(n.id, { width: 240, height: 92 });
  for (const e of g.edges) d.setEdge(e.sourceId, e.targetId);
  dagre.layout(d);
  return new Map(g.nodes.map((n) => [n.id, { x: d.node(n.id).x - 120, y: d.node(n.id).y - 46 }]));
}

function place(sizes: Map<string, NodeBounds>): Map<string, Point> {
  if (layout === "dagre") return dagrePositions(graph);
  const engine = createLayoutEngine(layout === "b" ? radialSector : directionalSpine);
  const settle = (g: Graph, placements: Map<string, NodePlacement>) =>
    engine.layout({ graph: g, placements, measuredBounds: sizes, movableIds: new Set(g.nodes.map((n) => n.id)), mode: "incremental" })
      .positions;
  if (!fixture.startsWith("appended")) return settle(graph, new Map());
  // Settle the base map, pin two cards, then append on top of it.
  const settled = settle(base, new Map());
  if (fixture === "appended-before") return settled;
  const placements = new Map<string, NodePlacement>(
    [...settled].map(([id, p]) => [id, { ...p, ...sizes.get(id)!, pinned: PINNED.has(id) }]),
  );
  return new Map([...settled, ...settle(graph, placements)]);
}

type Side = keyof typeof SIDES;

/** Attach to the side facing the other card. */
function sides(a: Point & NodeBounds, b: Point & NodeBounds): [Side, Side] {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ["right", "left"] : ["left", "right"];
  return dy >= 0 ? ["bottom", "top"] : ["top", "bottom"];
}

function App() {
  const surface = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ nodes: Node[]; edges: Edge[] } | null>(null);

  useLayoutEffect(() => {
    void document.fonts.ready.then(() =>
      requestAnimationFrame(() => {
        const sizes = new Map<string, NodeBounds>();
        for (const el of surface.current!.querySelectorAll<HTMLElement>("[data-node]")) {
          // offsetWidth rounds down and re-wraps the text; the envelope must round outward.
          const rect = el.getBoundingClientRect();
          sizes.set(el.dataset.node!, { width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
        }
        const positions = place(sizes);
        const shown = graph.nodes.filter((n) => positions.has(n.id));
        const box = (id: string) => ({ ...positions.get(id)!, ...sizes.get(id)! });
        const { spineEdgeIds } = analyzeTopology(graph);
        setPlaced({
          nodes: shown.map((node) => ({
            id: node.id,
            type: "card",
            position: positions.get(node.id)!,
            data: { node, size: sizes.get(node.id) },
          })),
          edges: graph.edges
            .filter((e) => positions.has(e.sourceId) && positions.has(e.targetId))
            .map((e) => {
              const spine = layout === "dagre" || spineEdgeIds.has(e.id);
              const [from, to] = layout === "dagre" ? (["right", "left"] as const) : sides(box(e.sourceId), box(e.targetId));
              return {
                id: e.id,
                source: e.sourceId,
                target: e.targetId,
                sourceHandle: `s-${from}`,
                targetHandle: `t-${to}`,
                label: layout === "dagre" ? e.type.replace("_", " ") : undefined,
                className: `${spine ? "spine" : "cross"} edge-${e.type}`,
                markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
              };
            }),
        });
      }),
    );
  }, []);

  return (
    <>
      <header>
        {LAYOUT_NAMES[layout]} · {fixture} fixture
      </header>
      <div className="measure" ref={surface} aria-hidden>
        {!placed && graph.nodes.map((n) => <Card key={n.id} node={n} />)}
      </div>
      {placed && (
        <main data-ready>
          <ReactFlow
            nodes={placed.nodes}
            edges={placed.edges}
            nodeTypes={nodeTypes}
            colorMode="system"
            fitView
            fitViewOptions={{ padding: 0.04 }}
            minZoom={0.02}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={24} size={1} />
          </ReactFlow>
        </main>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
