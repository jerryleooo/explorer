import { useCallback, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { historyMode, parseViewState, serializeViewState, type DiffViewState } from "../../src/domain/viewState";

export type UpdateViewState = (patch: Partial<DiffViewState>, options?: { push?: boolean; path?: string }) => void;

/** The URL is the view state. Updates made in one tick compose instead of overwriting each other. */
export function useViewState(): [DiffViewState, UpdateViewState] {
  const location = useLocation();
  const navigate = useNavigate();
  const latest = useRef({ pathname: location.pathname, search: location.search });
  const rendered = useRef(location);
  if (rendered.current !== location) {
    rendered.current = location;
    latest.current = { pathname: location.pathname, search: location.search };
  }
  const state = useMemo(() => parseViewState(location.search), [location.search]);
  const update = useCallback<UpdateViewState>(
    (patch, options = {}) => {
      const current = parseViewState(latest.current.search);
      const next = { ...current, ...patch };
      const pathname = options.path ?? latest.current.pathname;
      const search = serializeViewState(next);
      if (search === latest.current.search && pathname === latest.current.pathname) return;
      const push =
        options.push ??
        (Object.keys(patch) as (keyof DiffViewState)[]).some((key) => current[key] !== next[key] && historyMode(key) === "push");
      latest.current = { pathname, search };
      navigate({ pathname, search }, { replace: !push });
    },
    [navigate],
  );
  return [state, update];
}

export function parseSelection(raw: string | undefined): { kind: "node" | "edge"; id: string } | null {
  const match = /^(node|edge):(.+)$/.exec(raw ?? "");
  return match ? { kind: match[1] as "node" | "edge", id: match[2]! } : null;
}
