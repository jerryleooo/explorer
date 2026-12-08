/**
 * Navigation runs and Back to Context (§4.5). Renderer-neutral so #8 can supply
 * its own camera host with the same signatures.
 */
export interface CameraContext {
  /** Route path plus view-state query, without the run id. */
  path: string;
  x: number;
  y: number;
  zoom: number;
  selection: { kind: "node" | "edge"; id: string } | null;
  focusId: string | null;
  collapsed: string[];
  expanded: string[];
  revealed: string[];
  /** Title and ancestors of the selection, for a substitute if it disappears. */
  selectionTitle?: string;
  selectionAncestors?: string[];
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface RestoreResult {
  context: CameraContext;
  /** Set when the origin's selection no longer exists in this comparison. */
  notice: string | null;
}

export const runKey = (id: string) => `explorer.ctx.${id}`;

export function loadRun(store: KeyValueStore, id: string | undefined): CameraContext | null {
  if (!id) return null;
  const raw = store.getItem(runKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CameraContext;
  } catch {
    return null;
  }
}

/** Idempotent within a run: an existing, still-current run keeps its origin. */
export function beginRun(
  store: KeyValueStore,
  options: { activeId?: string; userMoved: boolean; current: CameraContext; newId: () => string },
): string {
  if (options.activeId && !options.userMoved && loadRun(store, options.activeId)) return options.activeId;
  const id = options.newId();
  store.setItem(runKey(id), JSON.stringify(options.current));
  if (options.activeId) store.removeItem(runKey(options.activeId));
  return id;
}

export function backToContext(
  store: KeyValueStore,
  id: string | undefined,
  exists: (selection: { kind: "node" | "edge"; id: string }) => boolean,
): RestoreResult | null {
  const origin = loadRun(store, id);
  if (!origin || !id) return null;
  store.removeItem(runKey(id));
  const selection = origin.selection;
  if (!selection || exists(selection)) return { context: origin, notice: null };
  const survivor = (origin.selectionAncestors ?? []).find((nodeId) => exists({ kind: "node", id: nodeId }));
  const name = origin.selectionTitle ?? selection.id;
  return {
    context: {
      ...origin,
      selection: survivor ? { kind: "node", id: survivor } : null,
      focusId: origin.focusId && exists({ kind: "node", id: origin.focusId }) ? origin.focusId : (survivor ?? null),
    },
    notice: `'${name}' no longer exists in this comparison; restored nearby context`,
  };
}

/** Region-only fit: never zooms past `maxZoom`, so one node is not blown up to fill the canvas. */
export function fitBounds(
  points: ReadonlyArray<{ x: number; y: number }>,
  card: { width: number; height: number },
  size: { width: number; height: number },
  options: { padding?: number; maxZoom?: number; minZoom?: number } = {},
): { x: number; y: number; zoom: number } | null {
  if (points.length === 0 || size.width <= 0 || size.height <= 0) return null;
  const { padding = 120, maxZoom = 1, minZoom = 0.35 } = options;
  const left = Math.min(...points.map((p) => p.x)) - padding;
  const top = Math.min(...points.map((p) => p.y)) - padding;
  const right = Math.max(...points.map((p) => p.x)) + card.width + padding;
  const bottom = Math.max(...points.map((p) => p.y)) + card.height + padding;
  const zoom = Math.min(maxZoom, Math.max(minZoom, Math.min(size.width / (right - left), size.height / (bottom - top))));
  return { x: size.width / 2 - ((left + right) / 2) * zoom, y: size.height / 2 - ((top + bottom) / 2) * zoom, zoom };
}
