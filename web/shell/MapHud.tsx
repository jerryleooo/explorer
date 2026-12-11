import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { PERSPECTIVE_BUCKETS, PERSPECTIVE_SHORT_LABEL, type PerspectiveFilter } from "../../src/domain/attribution";
import { Menu } from "./Menu";
import { useMediaQuery } from "./useShellStorage";

export interface HudAction {
  id: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  ghost?: boolean;
}

export interface MapHudProps {
  scope: string;
  breadcrumbs?: { id: string; title: string; to: string; current: boolean }[];
  counts: { shown: number; total: number; frontiers: number };
  perspective: PerspectiveFilter;
  onShowAll: () => void;
  onlyFrontiers: boolean;
  depth?: { value: number; less: () => void; more: () => void };
  /** The camera slot (§3.1). Until 8D merges it holds today's "← Back to context"; 8D owns its content afterwards. */
  cameraSlot?: ReactNode;
  pending?: { count: number; open: () => void } | null;
  /** In priority order: the ones that do not fit move into "Map actions ⋯" from the right. */
  actions: HudAction[];
}

const GAP = 8;
const MENU_BUTTON_WIDTH = 112;
const CONTEXT_MIN = 110;

function actionClass(a: HudAction) {
  return `btn small${a.primary ? " primary" : a.ghost ? " ghost" : ""}`;
}

/**
 * §3.1 Map HUD: a pure-DOM overlay over the top of the canvas container, a sibling of the canvas element. One row, at
 * most 40 px high, never wrapping. The row measures itself; actions that do not fit move, from the right, into "Map
 * actions ⋯" in the same order with the same labels and handlers. The pending pill and the camera slot never move.
 */
export function MapHud(props: MapHudProps) {
  const { scope, breadcrumbs, counts, perspective, onShowAll, onlyFrontiers, depth, cameraSlot, pending, actions } = props;
  const narrow = useMediaQuery("(max-width: 767px)");
  const row = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(actions.length);

  const filters: string[] = [];
  if (perspective) filters.push("perspective");
  if (onlyFrontiers) filters.push("frontier only");
  const filtered = filters.length > 0;
  const perspectiveText = perspective
    ? `Showing ${counts.shown} of ${counts.total} nodes · Perspective: ${PERSPECTIVE_BUCKETS.filter((b) => perspective.has(b)).map((b) => PERSPECTIVE_SHORT_LABEL[b]).join(", ")}`
    : null;
  const countsText = `${counts.shown} nodes · ${counts.frontiers} frontiers`;
  const actionsKey = actions.map((a) => `${a.id}:${a.label}`).join("|");

  // Measure natural widths from a hidden clone, then keep the longest prefix that fits next to the fixed parts.
  useLayoutEffect(() => {
    const rowEl = row.current;
    const measureEl = measure.current;
    if (!rowEl || !measureEl) return;
    const compute = () => {
      if (narrow) {
        setFit(0);
        return;
      }
      const widths = [...measureEl.children].map((c) => (c as HTMLElement).offsetWidth);
      const camera = rowEl.querySelector<HTMLElement>("[data-hud-camera]")?.offsetWidth ?? 0;
      const pill = rowEl.querySelector<HTMLElement>("[data-hud-pill]")?.offsetWidth ?? 0;
      const available = rowEl.clientWidth - CONTEXT_MIN - camera - pill - MENU_BUTTON_WIDTH - GAP * 4;
      let used = 0;
      let count = 0;
      for (const w of widths) {
        if (used + w + GAP > available) break;
        used += w + GAP;
        count++;
      }
      // "Map actions ⋯" always stays in the row, so its width is always reserved.
      setFit(count);
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(rowEl);
    return () => observer.disconnect();
  }, [narrow, actionsKey, Boolean(pending), Boolean(cameraSlot)]); // eslint-disable-line react-hooks/exhaustive-deps -- recompute when the set of actions changes, not on every render

  const inline = actions.slice(0, narrow ? 0 : fit);
  const overflow = actions.slice(narrow ? 0 : fit);
  // "Map actions ⋯" always stays in the row (§3.1), even when every action fits.
  const needsMenu = true;
  const menuLabel = filtered ? `Map actions, Filtered: ${filters.join(", ")}` : "Map actions";
  const describedBy = "hud-scope-desc";

  const scopeLabel = useMemo(
    () =>
      breadcrumbs ? (
        <nav className="breadcrumbs hud-breadcrumbs" aria-label="Exploration path">
          {breadcrumbs.map((b, i) => (
            <span key={b.id} className="hud-crumb">
              {i > 0 && <span className="sep">›</span>}
              {b.current ? <strong>{b.title}</strong> : <Link to={b.to}>{b.title}</Link>}
            </span>
          ))}
        </nav>
      ) : (
        <strong className="truncate hud-scope" aria-describedby={describedBy}>
          {scope}
          {filtered && <span className="hud-filtered"> · Filtered</span>}
        </strong>
      ),
    [breadcrumbs, scope, filtered],
  );

  return (
    <div className="map-hud" data-shell="map-hud" ref={row}>
      <div className="hud-group hud-context">
        {scopeLabel}
        {breadcrumbs && filtered && <span className="hud-filtered">Filtered</span>}
        {/* Narrow: counts and perspective become the scope label's description; the live region stays for announcements. */}
        <span id={describedBy} className="sr-only">
          {perspectiveText ?? countsText}
        </span>
        {!narrow &&
          (perspectiveText ? (
            <span className="muted small hud-status" role="status">
              {perspectiveText} ·{" "}
              <button className="link" onClick={onShowAll}>Show all</button>
            </span>
          ) : (
            <span className="muted small hud-status">{countsText}</span>
          ))}
        {narrow && perspectiveText && <span className="sr-only" role="status">{perspectiveText}</span>}
        <span className="sr-only" role="status" data-testid="frontier-announce">{onlyFrontiers ? "Frontier only is on" : ""}</span>
        {!narrow && depth && (
          <span className="hud-depth row">
            <span className="muted small">Depth</span>
            <button className="btn ghost small" onClick={depth.less} aria-label="Less depth">−</button>
            <span>{depth.value}</span>
            <button className="btn ghost small" onClick={depth.more} aria-label="More depth">+</button>
          </span>
        )}
        {cameraSlot && <span className="hud-camera" data-hud-camera data-shell="camera-slot">{cameraSlot}</span>}
      </div>
      <div className="hud-group hud-actions">
        {pending && (
          <button type="button" onClick={pending.open} className="pending-pill" data-hud-pill aria-label={`✦ ${pending.count} pending review →`}>
            {narrow ? `✦ ${pending.count}` : `✦ ${pending.count} pending review →`}
          </button>
        )}
        {inline.map((a) => (
          <button key={a.id} type="button" className={actionClass(a)} disabled={a.disabled} onClick={a.onClick}>
            {a.label}
          </button>
        ))}
        {needsMenu && (
          <Menu label="Map actions" buttonLabel={menuLabel} button={<>Map actions <span aria-hidden>⋯</span></>} testId="hud-menu" badge={filtered} buttonClassName="btn small ghost">
            {(close) => (
              <>
                {narrow && (
                  <div className="menu-text muted small" role="presentation">
                    {perspectiveText ?? countsText}
                    {perspective && (
                      <button type="button" role="menuitem" className="menu-item" onClick={() => { close(); onShowAll(); }}>Show all</button>
                    )}
                  </div>
                )}
                {narrow && depth && (
                  <div className="menu-item menu-depth" role="group" aria-label="Depth">
                    <span className="muted small">Depth</span>
                    <button type="button" role="menuitem" className="btn ghost small" onClick={depth.less} aria-label="Less depth">−</button>
                    <span>{depth.value}</span>
                    <button type="button" role="menuitem" className="btn ghost small" onClick={depth.more} aria-label="More depth">+</button>
                  </div>
                )}
                {overflow.map((a) => (
                  <button key={a.id} type="button" role="menuitem" className="menu-item" disabled={a.disabled} onClick={() => { close(); a.onClick(); }}>
                    {a.label}
                  </button>
                ))}
              </>
            )}
          </Menu>
        )}
      </div>
      {/* Hidden clone used only to measure each action's natural width. */}
      <div className="hud-measure" ref={measure} aria-hidden inert>
        {actions.map((a) => (
          <button key={a.id} type="button" tabIndex={-1} className={actionClass(a)}>{a.label}</button>
        ))}
      </div>
    </div>
  );
}
