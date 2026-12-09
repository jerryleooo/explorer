import { useCallback, useMemo } from "react";
import { useLocation, useNavigate } from "react-router";
import { formatPerspectiveFilter, parsePerspectiveFilter, type PerspectiveFilter } from "../src/domain/attribution";

const PARAM = "perspective";

/** The perspective filter lives only in the URL: it survives reload and sharing, and is never saved on the server. */
export function usePerspective() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const value = formatPerspectiveFilter(parsePerspectiveFilter(new URLSearchParams(search).get(PARAM)));
  const filter = useMemo(() => parsePerspectiveFilter(value), [value]);

  const setFilter = useCallback(
    (next: PerspectiveFilter) => {
      const params = new URLSearchParams(search);
      params.delete(PARAM);
      const rest = params.toString();
      const own = next ? `${PARAM}=${formatPerspectiveFilter(next)}` : "";
      const query = [rest, own].filter(Boolean).join("&");
      navigate({ pathname, search: query ? `?${query}` : "" }, { replace: true });
    },
    [navigate, pathname, search],
  );

  /** Carries the active filter to another map view. */
  const withPerspective = useCallback((path: string) => (value ? `${path}${path.includes("?") ? "&" : "?"}${PARAM}=${value}` : path), [value]);

  return { filter, setFilter, withPerspective };
}
