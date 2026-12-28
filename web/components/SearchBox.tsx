import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { perspectiveBucket } from "../../src/domain/attribution";
import { PERSPECTIVE_LABEL } from "../labels";
import { searchNodes } from "../../src/domain/viewFilter";
import { focusPath } from "../diff/arrival";
import { NODE_TYPE_LABEL, isEditingText } from "../labels";
import { useMessages } from "../messages";
import { usePerspective } from "../perspective";
import { useStore } from "../store";

export function SearchBox() {
  const { graph } = useStore();
  const m = useMessages();
  const navigate = useNavigate();
  const location = useLocation();
  const { filter, setFilter } = usePerspective();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !isEditingText(e.target)) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const { results, outsideFilter } = useMemo(() => searchNodes(graph?.nodes ?? [], query, filter), [graph, query, filter]);
  // The "more outside the filter" row is the last option, reachable by keyboard too.
  const options = results.length + (outsideFilter > 0 ? 1 : 0);

  const showOutside = () => {
    setFilter(null);
    setActive(0);
  };

  const go = (id: string) => {
    setQuery("");
    input.current?.blur();
    navigate(focusPath(id, location.search));
  };

  return (
    <div className="search">
      <input
        ref={input}
        value={query}
        placeholder={m.searchPlaceholder}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.max(0, Math.min(a + 1, options - 1)));
          if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          if (e.key === "Enter") {
            if (results[active]) go(results[active].id);
            else if (outsideFilter > 0 && active === results.length) showOutside();
          }
          if (e.key === "Escape") setQuery("");
        }}
        aria-label={m.search}
      />
      {options > 0 && (
        <ul className="search-results" role="listbox">
          {results.map((n, i) => (
            <li key={n.id} className={i === active ? "active" : ""} onMouseDown={() => go(n.id)} role="option" aria-selected={i === active}>
              <span className={`type-chip type-${n.type}`}>{NODE_TYPE_LABEL[n.type]}</span>
              <span className="grow">{n.title}</span>
              {n.domain && <span className="muted small">{n.domain}</span>}
              <span className="muted small nowrap">{PERSPECTIVE_LABEL[perspectiveBucket(n.claimAttribution)]}</span>
            </li>
          ))}
          {outsideFilter > 0 && (
            <li
              className={active === results.length ? "active" : ""}
              // preventDefault keeps focus in the input, so the widened results stay open.
              onMouseDown={(e) => {
                e.preventDefault();
                showOutside();
              }}
              role="option"
              aria-selected={active === results.length}
            >
              <span className="muted small">{m.moreOutsideFilter(outsideFilter)}</span>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
