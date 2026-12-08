import type { ExplorationEdge, ExplorationNode, Graph } from "../domain/types";

export type SemanticZoomLevel = "L1_global" | "L2_cluster" | "L3_branch" | "L4_detail";
export type MapViewMode = "exploration" | "diff" | "frontier" | "knowledge";
export type GraphLens = "full" | "changes_context" | "changes_only";
export type ComparisonMode = "before" | "diff" | "after";
export type LayoutCandidateId = "hybrid_spine" | "radial_sector";

export interface Point {
  x: number;
  y: number;
}

export interface NodeBounds {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutInput {
  graph: Graph;
  measuredBounds?: ReadonlyMap<string, NodeBounds>;
  mode: "incremental" | "tidy_branch" | "tidy_full";
  branchRootId?: string;
  candidate?: LayoutCandidateId;
}

export interface LayoutResult {
  positions: Map<string, Point>;
  changedIds: string[];
  spineEdgeIds: Set<string>;
}

export interface LayoutMetrics {
  candidate: string;
  nodeCount: number;
  edgeCount: number;
  overlapCount: number;
  edgeCrossingCount: number;
  maxDisplacementExisting: number;
  computeMs: number;
  boundingWidth: number;
  boundingHeight: number;
}

export type HandleSide = "top" | "right" | "bottom" | "left";

export interface EdgeRoutingResult {
  sourceSide: HandleSide;
  targetSide: HandleSide;
  isPrimarySpine: boolean;
  isCrossDomain: boolean;
  isBackEdge: boolean;
  isSecondaryParent: boolean;
}

export function normalizeDomain(domain: string | null | undefined): string {
  const trimmed = (domain ?? "").trim();
  return trimmed.length > 0 ? trimmed : "Unassigned";
}

export function snap4(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v / 4) * 4;
}

export function stableNodeCompare(a: Pick<ExplorationNode, "id" | "createdAt">, b: Pick<ExplorationNode, "id" | "createdAt">): number {
  if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
  return a.id.localeCompare(b.id);
}

export function stableEdgeCompare(a: Pick<ExplorationEdge, "id" | "createdAt">, b: Pick<ExplorationEdge, "id" | "createdAt">): number {
  if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
  return a.id.localeCompare(b.id);
}
