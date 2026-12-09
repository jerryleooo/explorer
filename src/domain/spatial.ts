import { ConflictError, UnprocessableError, ValidationError } from "./repository";
import type { ExplorationNode } from "./types";

/** The only first-party view with persisted geometry so far; its rows mirror `nodes.x/y/pinned` (invariant M1). */
export const HYBRID_MAP = "hybrid-map";
export const KNOWN_VIEWS: readonly string[] = [HYBRID_MAP];

export type LayoutMode = "incremental" | "tidy_branch" | "tidy_full";
export const LAYOUT_MODES: readonly LayoutMode[] = ["incremental", "tidy_branch", "tidy_full"];

/** Normalized spatial state of one node: both coordinates or neither, and a pin only on a positioned node. */
export interface SpatialState {
  x: number | null;
  y: number | null;
  pinned: boolean;
}

/** A deliberate single-node edit. `x` and `y` come together. */
export interface SpatialChange {
  x?: number;
  y?: number;
  pinned?: boolean;
}

export function normalizeSpatial(raw: { x: number | null; y: number | null; pinned: boolean }): SpatialState {
  const placed = raw.x != null && raw.y != null;
  return { x: placed ? raw.x : null, y: placed ? raw.y : null, pinned: placed && raw.pinned };
}

export function spatialOf(node: Pick<ExplorationNode, "x" | "y" | "pinned">): SpatialState {
  return normalizeSpatial(node);
}

export function sameSpatial(a: SpatialState, b: SpatialState): boolean {
  return a.x === b.x && a.y === b.y && a.pinned === b.pinned;
}

export interface LayoutTarget {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  expectX: number | null;
  expectY: number | null;
}

export interface LayoutEnvelope {
  id: string;
  width: number;
  height: number;
}

export interface LayoutBatchInput {
  viewId: string;
  snapshotToken: string;
  mode: LayoutMode;
  targets: LayoutTarget[];
  /** Measured outer boxes for settled obstacles that have none yet; filled without moving or unpinning them. */
  envelopes: LayoutEnvelope[];
}

export interface LayoutBatchResult {
  updatedIds: string[];
  layoutVersion: number;
}

export interface PlacementItem {
  id: string;
  x: number | null;
  y: number | null;
  pinned: boolean;
  width: number | null;
  height: number | null;
  /** Content from the same read point, so the client measures the card that these coordinates describe. */
  node: ExplorationNode;
}

export interface PlacementPage {
  viewId: string;
  snapshotToken: string;
  layoutVersion: number;
  headSeq: number;
  items: PlacementItem[];
  nextCursor: string | null;
}

export interface PlacementQuery {
  viewId: string;
  /** The open proposal whose draft nodes are previewed on the map. */
  proposalId?: string;
  cursor?: string;
  limit?: number;
}

export interface NodeLayoutInput {
  change: SpatialChange;
  /** Required on the manual route; legacy callers get the state the server read. */
  expect: SpatialState;
}

export interface NodeLayoutResult {
  node: ExplorationNode;
  layoutVersion: number;
}

export function staleLayout(current: SpatialState | null, extra: Record<string, unknown> = {}): ConflictError {
  return new ConflictError("the layout changed since it was read", "STALE_LAYOUT", { current, ...extra });
}

/**
 * The single-node state machine of spec §8.1. Returns the state to write, or `null` when the request is already
 * satisfied (an idempotent success that writes nothing).
 */
export function planNodeLayout(current: SpatialState, change: SpatialChange, expect: SpatialState): SpatialState | null {
  if ((change.x === undefined) !== (change.y === undefined)) throw new ValidationError("x and y must be provided together");
  if (change.x === undefined && change.pinned === undefined) throw new ValidationError("nothing to change: provide x and y, or pinned");
  if (!sameSpatial(current, expect)) throw staleLayout(current);

  let next: SpatialState;
  if (change.x !== undefined && change.y !== undefined) {
    if (change.pinned === false) {
      // Unpin and move in one request is only for a node the caller saw pinned.
      if (!current.pinned) throw staleLayout(current);
      next = { x: change.x, y: change.y, pinned: false };
    } else if (current.pinned) {
      if (change.pinned === true && current.x === change.x && current.y === change.y) return null;
      throw new ConflictError("the node is pinned; unpin it before moving it", "NODE_PINNED", { current });
    } else {
      next = { x: change.x, y: change.y, pinned: change.pinned === true };
    }
  } else if (change.pinned) {
    if (current.x === null) throw new UnprocessableError("a node without a position cannot be pinned", "CANNOT_PIN_UNPOSITIONED", { current });
    next = { ...current, pinned: true };
  } else {
    next = { ...current, pinned: false };
  }
  return sameSpatial(next, current) ? null : next;
}
