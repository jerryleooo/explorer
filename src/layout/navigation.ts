import type { Graph, GraphDiff } from "../domain/types";
import type { ComparisonMode, GraphLens, MapViewMode, Point, SemanticZoomLevel } from "./types";

export interface CameraViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface NavigationContextSnapshot {
  camera: CameraViewport;
  semanticLevel: SemanticZoomLevel;
  viewMode: MapViewMode;
  activeDomain: string | null;
  focusId: string | null;
  depth: number;
  expanded: string[];
  collapsed: string[];
  selectedNodeId: string | null;
  breadcrumbPath: string[];
  lens: GraphLens;
  comparisonMode: ComparisonMode;
  label: string;
}

export interface NavigationRecoveryResult {
  snapshot: NavigationContextSnapshot;
  recoveredFocusId: string | null;
  recoveredSelectedNodeId: string | null;
  notice: string | null;
}

const MAX_CONTEXT_STACK = 32;

export function pushNavigationContext(
  stack: ReadonlyArray<NavigationContextSnapshot>,
  snapshot: NavigationContextSnapshot,
): NavigationContextSnapshot[] {
  const next = [...stack, snapshot];
  if (next.length > MAX_CONTEXT_STACK) {
    return next.slice(next.length - MAX_CONTEXT_STACK);
  }
  return next;
}

/**
 * Pops the top saved navigation context and recovers deterministically if the saved
 * focus or selected entity was deleted, merged, or discarded since the snapshot was taken.
 *
 * Resolution order (Spec §7):
 * 1. Exact entity if still present in canonical graph.
 * 2. `#6` `mergedIntoId` target if merged in active diff.
 * 3. Nearest surviving ancestor in saved `breadcrumbPath`.
 * 4. Saved `{ x, y, zoom }` camera viewport with explicit explanatory notice.
 */
export function popNavigationContext(
  stack: ReadonlyArray<NavigationContextSnapshot>,
  graph: Graph,
  diff?: GraphDiff | null,
): { nextStack: NavigationContextSnapshot[]; recovery: NavigationRecoveryResult | null } {
  if (stack.length === 0) return { nextStack: [], recovery: null };
  const nextStack = stack.slice(0, -1);
  const top = stack[stack.length - 1]!;
  const nodeIds = new Set(graph.nodes.map((n) => n.id));

  const mergedInto = new Map<string, string>();
  if (diff) {
    for (const entry of diff.entries) {
      if (entry.kind === "node_merged") {
        mergedInto.set(entry.entityId, entry.mergedIntoId);
      }
    }
  }

  const resolveEntity = (id: string | null): { id: string | null; reason: string | null } => {
    if (!id) return { id: null, reason: null };
    if (nodeIds.has(id)) return { id, reason: null };

    const mergedTarget = mergedInto.get(id);
    if (mergedTarget && nodeIds.has(mergedTarget)) {
      const targetNode = graph.nodes.find((n) => n.id === mergedTarget);
      return {
        id: mergedTarget,
        reason: `Previous node was merged; restored context at "${targetNode?.title ?? mergedTarget}".`,
      };
    }

    // Walk backward up saved breadcrumbPath to find nearest surviving ancestor
    for (let i = top.breadcrumbPath.length - 1; i >= 0; i--) {
      const anc = top.breadcrumbPath[i]!;
      if (anc !== id && nodeIds.has(anc)) {
        const ancNode = graph.nodes.find((n) => n.id === anc);
        return {
          id: anc,
          reason: `Previous node no longer exists; restored nearest surviving ancestor "${ancNode?.title ?? anc}".`,
        };
      }
    }

    return {
      id: null,
      reason: "Previous node was removed or discarded; restored prior viewport coordinates.",
    };
  };

  const focusRes = resolveEntity(top.focusId);
  const selRes = resolveEntity(top.selectedNodeId);

  return {
    nextStack,
    recovery: {
      snapshot: top,
      recoveredFocusId: focusRes.id,
      recoveredSelectedNodeId: selRes.id,
      notice: focusRes.reason ?? selRes.reason,
    },
  };
}

export interface OffscreenChangeIndicator {
  nodeId: string;
  title: string;
  edge: "left" | "right" | "top" | "bottom";
  count: number;
}

/**
 * Computes directional offscreen change indicators for mounted changed nodes that
 * currently sit outside the visible camera frustum.
 */
export function computeOffscreenChanges(
  changedNodeIds: ReadonlySet<string>,
  positions: ReadonlyMap<string, Point>,
  titles: ReadonlyMap<string, string>,
  viewport: CameraViewport,
  canvasSize: { width: number; height: number },
): OffscreenChangeIndicator[] {
  if (changedNodeIds.size === 0 || canvasSize.width <= 0 || canvasSize.height <= 0 || viewport.zoom <= 0) {
    return [];
  }

  const viewMinX = -viewport.x / viewport.zoom;
  const viewMinY = -viewport.y / viewport.zoom;
  const viewMaxX = viewMinX + canvasSize.width / viewport.zoom;
  const viewMaxY = viewMinY + canvasSize.height / viewport.zoom;
  const centerX = (viewMinX + viewMaxX) / 2;
  const centerY = (viewMinY + viewMaxY) / 2;

  const buckets: Record<"left" | "right" | "top" | "bottom", { nodeId: string; title: string; count: number } | null> = {
    left: null,
    right: null,
    top: null,
    bottom: null,
  };

  for (const id of changedNodeIds) {
    const p = positions.get(id);
    if (!p) continue;
    const isInside = p.x >= viewMinX - 180 && p.x <= viewMaxX + 40 && p.y >= viewMinY - 90 && p.y <= viewMaxY + 40;
    if (isInside) continue;

    const dx = p.x - centerX;
    const dy = p.y - centerY;
    const edge: "left" | "right" | "top" | "bottom" =
      Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "top" : "bottom";

    const existing = buckets[edge];
    if (existing) {
      existing.count++;
    } else {
      buckets[edge] = { nodeId: id, title: titles.get(id) ?? id, count: 1 };
    }
  }

  const out: OffscreenChangeIndicator[] = [];
  for (const edge of ["left", "right", "top", "bottom"] as const) {
    const b = buckets[edge];
    if (b) out.push({ edge, ...b });
  }
  return out;
}
