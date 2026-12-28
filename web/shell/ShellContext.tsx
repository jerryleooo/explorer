import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { parseViewState, serializeViewState } from "../../src/domain/viewState";
import type { ContextCandidate } from "../conversation/ConversationPanel";
import { useViewState } from "../diff/useViewState";
import {
  STORAGE,
  clampPanelWidth,
  exploreSearch,
  layoutModeFor,
  listSearch,
  mapSearch,
  panelContent,
  withoutIntent,
  PANEL_DEFAULT,
  type LayoutMode,
  type PanelContent,
} from "./shellState";
import { useMediaQuery, usePersistentBool } from "./useShellStorage";

export interface RailCounts {
  maps: number;
  frontiers: number;
  materials: number;
}

export interface ShellApi {
  mode: LayoutMode;
  /** Explore (rail, Navigator, node reader) is only meaningful on the map route outside a comparison. */
  surface: "map" | "diff" | "list" | "other";
  intentCapture: boolean;
  content: PanelContent;
  panelOpen: boolean;
  panelWidth: number;
  setPanelWidth: (w: number) => void;
  navOpen: boolean;
  setNavOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  railCounts: RailCounts | null;
  /** The map page's current selection (`node:id`), published so Map → List can open on the same entity. */
  selectionKey: string | null;
  /** DOM hosts owned by the shell; pages portal their content into them. */
  navSlot: HTMLElement | null;
  nodeSlot: HTMLElement | null;
  setNavSlot: (el: HTMLElement | null) => void;
  setNodeSlot: (el: HTMLElement | null) => void;
  contextCandidate: ContextCandidate | null;
  /** Pages publish what the shell needs to know about them. */
  publish: (info: { selectionKey?: string | null; railCounts?: RailCounts | null; contextCandidate?: ContextCandidate | null; startRun?: (() => string | undefined) | null }) => void;
  /** The map page's run starter (the same one Graph Diff's openInput uses); null when no map is mounted, e.g. on the List. */
  startRun: () => (() => string | undefined) | null;
  /** The editor registers whether it holds unsaved input (P8). */
  setDirty: (dirty: boolean) => void;
  /** Asks "Discard changes?" when the editor is dirty. Resolves true when it is fine to leave. */
  confirmLeave: () => boolean;
  openCapture: () => void;
  closeCapture: () => void;
  closeNodePanel: () => void;
  /** Selecting a node (even the one already selected) reopens a panel the user closed. */
  reopenNodePanel: () => void;
  goExplore: () => void;
  goMap: () => void;
  goList: () => void;
  /** §4.2: open a comparison in the Diff Workspace (`last_seen`, `input:<id>`) from the map or the List; carries `sel`. */
  openReview: (compare: string) => void;
  /** The Review menu's History entry: a request the map or the Diff Workspace picks up and acknowledges. */
  historyPending: boolean;
  requestHistory: () => void;
  ackHistory: () => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
}

const noop = () => undefined;
const FALLBACK: ShellApi = {
  mode: "docked",
  surface: "other",
  intentCapture: false,
  content: "none",
  panelOpen: false,
  panelWidth: PANEL_DEFAULT,
  setPanelWidth: noop,
  navOpen: false,
  setNavOpen: noop,
  railCounts: null,
  selectionKey: null,
  navSlot: null,
  nodeSlot: null,
  setNavSlot: noop,
  setNodeSlot: noop,
  contextCandidate: null,
  publish: noop,
  startRun: () => null,
  setDirty: noop,
  confirmLeave: () => true,
  openCapture: noop,
  closeCapture: noop,
  closeNodePanel: noop,
  reopenNodePanel: noop,
  goExplore: noop,
  goMap: noop,
  goList: noop,
  openReview: noop,
  historyPending: false,
  requestHistory: noop,
  ackHistory: noop,
  shortcutsOpen: false,
  setShortcutsOpen: noop,
};

const ShellContext = createContext<ShellApi | null>(null);

/** Outside the provider (tests, isolated components) the shell is inert instead of throwing. */
export function useShell(): ShellApi {
  return useContext(ShellContext) ?? FALLBACK;
}

function readWidth(): number {
  try {
    const raw = localStorage.getItem(STORAGE.panelWidth);
    return raw === null ? PANEL_DEFAULT : clampPanelWidth(Number(raw));
  } catch {
    return PANEL_DEFAULT;
  }
}

export function ShellProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [view, update] = useViewState();
  const wide = useMediaQuery("(min-width: 1280px)");
  const medium = useMediaQuery("(min-width: 768px)");
  const mode = layoutModeFor(wide ? 1280 : medium ? 768 : 0);

  const surface: ShellApi["surface"] =
    location.pathname === "/list"
      ? "list"
      : /^\/(map|graph)(\/|$)/.test(location.pathname)
        ? view.view === "diff"
          ? "diff"
          : "map"
        : "other";

  const [navOpen, setNavOpen] = usePersistentBool(STORAGE.navOpen, false);
  const [panelWidth, setWidthState] = useState(readWidth);
  const setPanelWidth = useCallback((w: number) => {
    const next = clampPanelWidth(w);
    setWidthState(next);
    try {
      localStorage.setItem(STORAGE.panelWidth, String(next));
    } catch {
      /* ignore */
    }
  }, []);

  const [navSlot, setNavSlot] = useState<HTMLElement | null>(null);
  const [nodeSlot, setNodeSlot] = useState<HTMLElement | null>(null);
  const [selectionKey, setSelectionKey] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [railCounts, setRailCounts] = useState<RailCounts | null>(null);
  const [contextCandidate, setContextCandidate] = useState<ContextCandidate | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const dirty = useRef(false);

  const startRunRef = useRef<(() => string | undefined) | null>(null);
  const startRun = useCallback(() => startRunRef.current, []);
  const publish = useCallback<ShellApi["publish"]>((info) => {
    if ("startRun" in info) startRunRef.current = info.startRun ?? null;
    if ("selectionKey" in info) setSelectionKey(info.selectionKey ?? null);
    if ("railCounts" in info) setRailCounts(info.railCounts ?? null);
    if ("contextCandidate" in info) setContextCandidate(info.contextCandidate ?? null);
  }, []);

  const setDirty = useCallback((next: boolean) => {
    dirty.current = next;
  }, []);
  const confirmLeave = useCallback(() => {
    if (!dirty.current) return true;
    const ok = window.confirm("Discard changes?");
    if (ok) dirty.current = false;
    return ok;
  }, []);

  // The node reader is a map-Explore thing. In Review and on the List the panel holds only Capture.
  const intentCapture = view.intent === "capture";
  const content = panelContent({
    intent: view.intent,
    selectionKey: surface === "map" ? selectionKey : null,
    dismissedKey,
  });
  const panelOpen = content !== "none";

  // A new selection (or none) forgets an earlier dismissal.
  useEffect(() => {
    if (selectionKey === null || selectionKey !== dismissedKey) setDismissedKey((d) => (d !== null && d !== selectionKey ? null : d));
  }, [selectionKey, dismissedKey]);

  const openCapture = useCallback(() => {
    if (!confirmLeave()) return;
    if (/^\/(map|graph|list)(\/|$)/.test(location.pathname)) update({ intent: "capture" });
    else navigate({ pathname: "/map", search: serializeViewState({ view: "map", intent: "capture" }) });
  }, [confirmLeave, location.pathname, navigate, update]);

  const closeCapture = useCallback(() => update({ intent: undefined }), [update]);

  const closeNodePanel = useCallback(() => {
    if (!confirmLeave()) return;
    setDismissedKey(selectionKey);
  }, [confirmLeave, selectionKey]);

  const reopenNodePanel = useCallback(() => setDismissedKey(null), []);

  const goExplore = useCallback(() => {
    if (!confirmLeave()) return;
    const onMapPath = /^\/(map|graph)(\/|$)/.test(location.pathname);
    navigate({ pathname: onMapPath ? location.pathname : "/map", search: exploreSearch(location.search) });
  }, [confirmLeave, location.pathname, location.search, navigate]);

  const goMap = useCallback(() => {
    if (!confirmLeave()) return;
    navigate({ pathname: "/map", search: mapSearch(location.search) });
  }, [confirmLeave, location.search, navigate]);

  const goList = useCallback(() => {
    if (!confirmLeave()) return;
    // Plain Explore keeps its selection locally; the page publishes it so the List can open on the same entity.
    navigate({ pathname: "/list", search: listSearch(location.search, selectionKey) });
  }, [confirmLeave, location.search, navigate, selectionKey]);

  const [historyPending, setHistoryPending] = useState(false);
  const requestHistory = useCallback(() => {
    if (!confirmLeave()) return;
    setHistoryPending(true);
    if (!/^\/(map|graph)(\/|$)/.test(location.pathname)) navigate({ pathname: "/map", search: exploreSearch(location.search) });
  }, [confirmLeave, location.pathname, location.search, navigate]);
  const ackHistory = useCallback(() => setHistoryPending(false), []);

  const openReview = useCallback(
    (compare: string) => {
      if (!confirmLeave()) return;
      const current = parseViewState(location.search);
      // On the map the run starts here (Back to context); from the List there is no map camera to come back to.
      const ctx = startRunRef.current?.();
      const fromDiff = surface === "diff";
      navigate({
        pathname: "/map",
        search: serializeViewState({
          view: "diff",
          compare,
          layer: fromDiff || compare === "last_seen" ? undefined : "all",
          mode: fromDiff || compare === "last_seen" ? undefined : "diff",
          sel: current.sel ?? selectionKey ?? undefined,
          perspective: current.perspective,
          intent: current.intent,
          ctx,
        }),
      });
    },
    [confirmLeave, location.search, navigate, selectionKey, surface],
  );

  // Leaving the map for another surface forgets what the map published.
  useEffect(() => {
    if (surface !== "map" && surface !== "diff") {
      setSelectionKey(null);
      setRailCounts(null);
      setContextCandidate(null);
    }
  }, [surface]);

  const api = useMemo<ShellApi>(
    () => ({
      mode,
      surface,
      intentCapture,
      content,
      panelOpen,
      panelWidth,
      setPanelWidth,
      navOpen,
      setNavOpen,
      railCounts,
      selectionKey,
      navSlot,
      nodeSlot,
      setNavSlot,
      setNodeSlot,
      contextCandidate,
      publish,
      startRun,
      setDirty,
      confirmLeave,
      openCapture,
      closeCapture,
      closeNodePanel,
      reopenNodePanel,
      goExplore,
      goMap,
      goList,
      openReview,
      historyPending,
      requestHistory,
      ackHistory,
      shortcutsOpen,
      setShortcutsOpen,
    }),
    [mode, surface, intentCapture, content, panelOpen, panelWidth, setPanelWidth, navOpen, setNavOpen, railCounts, selectionKey, navSlot, nodeSlot, contextCandidate, publish, startRun, setDirty, confirmLeave, openCapture, closeCapture, closeNodePanel, reopenNodePanel, goExplore, goMap, goList, openReview, historyPending, requestHistory, ackHistory, shortcutsOpen],
  );

  return <ShellContext.Provider value={api}>{children}</ShellContext.Provider>;
}

/** Marks the node editor dirty for the whole shell (P8). Safe to call outside a provider. */
export function useDirtyGuard(dirty: boolean) {
  const { setDirty } = useShell();
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);
}

export { withoutIntent, parseViewState };
