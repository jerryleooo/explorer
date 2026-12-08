import { startTransition, useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { useLocation, useNavigate } from "react-router";
import { backToContext, beginRun, loadRun, type CameraContext } from "../../src/domain/mapCamera";
import { parseViewState, serializeViewState } from "../../src/domain/viewState";
import type { CameraHandle, Selection } from "../components/GraphCanvas";

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

const cameraKey = (key: string) => `explorer.cam.${key}`;

export function readCamera(key: string): Viewport | undefined {
  try {
    return (JSON.parse(sessionStorage.getItem(cameraKey(key)) ?? "null") as Viewport | null) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeCamera(key: string, viewport: Viewport): void {
  sessionStorage.setItem(cameraKey(key), JSON.stringify(viewport));
}

export interface RunSources {
  selection: Selection;
  focusId: string | null;
  collapsed: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  revealed: ReadonlySet<string>;
  selectionTitle?: string;
  selectionAncestors?: string[];
}

export interface Runs {
  camera: MutableRefObject<CameraHandle | null>;
  userMoved: MutableRefObject<boolean>;
  /** Viewport the next mounted canvas must take, set by Back to Context. */
  restore: MutableRefObject<Viewport | null>;
  restoreSeq: number;
  start: () => string | undefined;
  back: (exists: (selection: { kind: "node" | "edge"; id: string }) => boolean) => { context: CameraContext; notice: string | null } | null;
  canBack: boolean;
}

const withoutRun = (pathname: string, search: string) => pathname + serializeViewState({ ...parseViewState(search), ctx: undefined });

/** Navigation runs shared by the Exploration and Diff views of the map (§4.5). */
export function useRuns(sources: MutableRefObject<RunSources>, onRestore: (context: CameraContext) => void): Runs {
  const location = useLocation();
  const navigate = useNavigate();
  const camera = useRef<CameraHandle | null>(null);
  const userMoved = useRef(false);
  const restore = useRef<Viewport | null>(null);
  const [restoreSeq, setRestoreSeq] = useState(0);
  // A run started earlier in this tick, before the URL shows it.
  const active = useRef<string | undefined>(parseViewState(location.search).ctx);
  useEffect(() => {
    active.current = parseViewState(location.search).ctx;
  }, [location.search]);

  const start = useCallback(() => {
    const handle = camera.current;
    if (!handle) return active.current;
    const id = beginRun(sessionStorage, {
      activeId: active.current,
      userMoved: userMoved.current,
      current: { ...handle.getViewport(), ...snapshot(sources.current), path: withoutRun(location.pathname, location.search) },
      newId: () => crypto.randomUUID().slice(0, 8),
    });
    userMoved.current = false;
    active.current = id;
    return id;
  }, [location.pathname, location.search, sources]);

  const back = useCallback<Runs["back"]>(
    (exists) => {
      const result = backToContext(sessionStorage, active.current, exists);
      if (!result) return null;
      const { context } = result;
      onRestore(context);
      active.current = undefined;
      userMoved.current = false;
      restore.current = { x: context.x, y: context.y, zoom: context.zoom };
      // Same transition as the navigation: an urgent update would remount the canvas
      // being left, which would take the viewport meant for the one returned to.
      startTransition(() => setRestoreSeq((n) => n + 1));
      const url = new URL(context.path, window.location.origin);
      const state = parseViewState(url.search);
      if (state.compare) state.sel = context.selection ? `${context.selection.kind}:${context.selection.id}` : undefined;
      navigate(url.pathname + serializeViewState(state), { replace: true });
      return result;
    },
    [navigate, onRestore],
  );

  const ctx = parseViewState(location.search).ctx;
  return { camera, userMoved, restore, restoreSeq, start, back, canBack: Boolean(loadRun(sessionStorage, ctx)) };
}

function snapshot(sources: RunSources) {
  return {
    selection: sources.selection,
    focusId: sources.focusId,
    collapsed: [...sources.collapsed],
    expanded: [...sources.expanded],
    revealed: [...sources.revealed],
    selectionTitle: sources.selectionTitle,
    selectionAncestors: sources.selectionAncestors,
  };
}
