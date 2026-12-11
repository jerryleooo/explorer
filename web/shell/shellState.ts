import { parseViewState, serializeViewState, type DiffViewState } from "../../src/domain/viewState";

/** §3.3: docked Context panel from 1280, overlay drawers from 768, full-screen panels and a bottom bar below. */
export type LayoutMode = "docked" | "overlay" | "mobile";
export const DOCKED_MIN = 1280;
export const OVERLAY_MIN = 768;

export function layoutModeFor(width: number): LayoutMode {
  if (width >= DOCKED_MIN) return "docked";
  if (width >= OVERLAY_MIN) return "overlay";
  return "mobile";
}

/** Context panel width: the existing 320–560 range, remembered. */
export const PANEL_MIN = 320;
export const PANEL_MAX = 560;
export const PANEL_DEFAULT = 360;
export const NAV_WIDTH = 240;
export const RAIL_WIDTH = 48;

export function clampPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return PANEL_DEFAULT;
  return Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(value)));
}

export type PanelContent = "none" | "node" | "capture";

/** §3.1: the Context panel hosts exactly one of Node or Capture. Capture wins; the node returns when Capture closes. */
export function panelContent(input: { intent: DiffViewState["intent"]; selectionKey: string | null; dismissedKey: string | null }): PanelContent {
  if (input.intent === "capture") return "capture";
  if (input.selectionKey && input.selectionKey !== input.dismissedKey) return "node";
  return "none";
}

/** Closing Capture removes only `intent`. */
export function withoutIntent(search: string): string {
  return serializeViewState({ ...parseViewState(search), intent: undefined });
}

/** §4.1: switching to Explore removes view, compare and intent (and the keys that only mean something with a comparison). */
export function exploreSearch(search: string): string {
  const s = parseViewState(search);
  return serializeViewState({
    view: "map",
    sel: s.sel,
    perspective: s.perspective,
    ctx: s.ctx,
  });
}

/** P9: Map → List passes the comparison reference and the selected canonical ID. */
export function listSearch(search: string, selection: string | null): string {
  const s = parseViewState(search);
  return serializeViewState({
    view: "map",
    compare: s.compare,
    from: s.from,
    to: s.to,
    layer: s.layer,
    mode: s.mode,
    sel: s.sel ?? selection ?? undefined,
    perspective: s.perspective,
  });
}

/** P9: List → Map. A comparison opens the map's Diff Workspace's own URL; otherwise the selection is carried as `sel`. */
export function mapSearch(search: string): string {
  const s = parseViewState(search);
  return serializeViewState({
    view: "map",
    compare: s.compare,
    from: s.from,
    to: s.to,
    layer: s.layer,
    mode: s.mode,
    sel: s.sel,
    perspective: s.perspective,
  });
}

export const STORAGE = {
  panelWidth: "explorer.shell.panel.width",
  navOpen: "explorer.shell.nav.open",
  frontierOnly: "explorer.nav.frontierOnly",
} as const;
