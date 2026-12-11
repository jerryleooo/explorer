import { ReactFlowProvider } from "@xyflow/react";
import type { ReactNode } from "react";
import type { Graph } from "../../src/domain/types";
import { EdgeInspector, NodeInspector, type Mutate } from "./Inspector";
import type { Selection } from "./GraphCanvas";

/** Optional left sidebar + canvas in center + inspector on right. The map's own layout is the shell (web/shell, #61); this grid is the Diff workspace's. */
export function Workspace(props: {
  toolbar: ReactNode;
  leftSidebar?: ReactNode;
  canvas: ReactNode;
  aside?: ReactNode;
  graph: Graph;
  selection: Selection;
  mutate: Mutate;
  onSelect: (s: Selection) => void;
  onCenterNode?: (id: string) => void;
  onAcceptNode?: (id: string) => void;
  onExploreNext?: (id: string) => void;
  emptyInspector: ReactNode;
  /** Replaces the selection inspector, for views that decide what the side panel shows. */
  inspector?: ReactNode;
  className?: string;
}) {
  const { toolbar, leftSidebar, canvas, aside, graph, selection, mutate, onSelect, onCenterNode, onAcceptNode, onExploreNext, emptyInspector } = props;
  const node = selection?.kind === "node" ? graph.nodes.find((n) => n.id === selection.id) : undefined;
  const edge = selection?.kind === "edge" ? graph.edges.find((e) => e.id === selection.id) : undefined;
  return (
    <main
      className={`workspace${leftSidebar ? " with-sidebar" : ""}${props.className ? ` ${props.className}` : ""}`}
    >
      <div className="toolbar">{toolbar}</div>
      {leftSidebar}
      <div className="canvas">
        <ReactFlowProvider>{canvas}</ReactFlowProvider>
      </div>
      <aside className="side">
        {aside}
        {props.inspector !== undefined ? (
          props.inspector
        ) : node ? (
          <NodeInspector
            key={node.id}
            node={node}
            graph={graph}
            mutate={mutate}
            onSelectNode={(id) => onSelect({ kind: "node", id })}
            onCenterNode={onCenterNode}
            onAcceptNode={onAcceptNode}
            onExploreNext={onExploreNext}
            onDeleted={() => onSelect(null)}
          />
        ) : edge ? (
          <EdgeInspector key={edge.id} edge={edge} graph={graph} mutate={mutate} onDeleted={() => onSelect(null)} />
        ) : (
          emptyInspector
        )}
      </aside>
    </main>
  );
}
