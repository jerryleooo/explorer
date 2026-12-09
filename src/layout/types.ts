/**
 * Pure layout contracts (docs/spec-natural-exploration-map.md §8.2).
 * Nothing under src/layout may depend on React, React Flow, storage or the Worker.
 */
import type { EdgeType } from "../domain/types";

export interface Point {
  x: number;
  y: number;
}

export interface NodeBounds {
  width: number;
  height: number;
}

/** Top-left anchored, like React Flow node positions. */
export interface Box extends Point, NodeBounds {
  id: string;
}

export interface TopologyNode {
  id: string;
  domain: string;
  createdAt: string;
}

export interface TopologyEdge {
  id: string;
  sourceId: string;
  targetId: string;
  type: EdgeType;
}

export interface LayoutTopology {
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
}

export interface NodePlacement {
  x: number | null;
  y: number | null;
  pinned: boolean;
  /** Saved outer envelope; bounds what the renderer may occupy (§4.2). */
  width?: number | null;
  height?: number | null;
}

export type LayoutMode = "incremental" | "tidy_branch" | "tidy_full";

export interface LayoutInput {
  graph: LayoutTopology;
  /** Every placed entry is an obstacle unless it is movable; the caller decides eligibility. */
  placements: ReadonlyMap<string, NodePlacement>;
  /** Measured envelopes: required for movable nodes and for placed nodes without a saved envelope. */
  measuredBounds: ReadonlyMap<string, NodeBounds>;
  /** pending_settle cohort or unpinned Tidy scope. Pinned (and, when incremental, placed) ids are held. */
  movableIds: ReadonlySet<string>;
  mode: LayoutMode;
  branchRootId?: string;
}

export interface LayoutResult {
  /** Movable nodes only: finite, 4px aligned, clear of every obstacle and of each other. */
  positions: Map<string, Point>;
  /** Subset of movableIds whose position differs from the prior placement. */
  movedIds: string[];
  spineEdgeIds: Set<string>;
}

export interface LayoutEngine {
  readonly name: string;
  layout(input: LayoutInput): LayoutResult;
}

/** An internal bug or an unusable input; callers must write nothing. */
export class LayoutInvariantError extends Error {
  override name = "LayoutInvariantError";
}

/** A required envelope is unavailable; the cohort stays pending (§4.2). */
export class MissingMeasurementError extends Error {
  override name = "MissingMeasurementError";
  constructor(readonly nodeIds: string[]) {
    super(`Missing measured bounds for ${nodeIds.length} node(s): ${nodeIds.slice(0, 5).join(", ")}`);
  }
}
