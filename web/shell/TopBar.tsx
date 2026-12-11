import { Link, useLocation } from "react-router";
import { SOURCE_ORIGIN_LABEL } from "../../src/domain/attribution";
import { viewChanges } from "../../src/domain/diffView";
import { useEffect, useState } from "react";
import { api } from "../api";
import { SearchBox } from "../components/SearchBox";
import { useLang } from "../conversation/i18n";
import { useStore } from "../store";
import { Menu } from "./Menu";
import { useShell } from "./ShellContext";
import { listSearch, mapSearch } from "./shellState";

/** Session start/stop, Import / Export (/data, #16), shortcuts and language. Nothing was removed from the top bar, only moved here (§3.1). */
export function OverflowMenu({ direction = "down" }: { direction?: "down" | "up" }) {
  const { session, mutate, setNotice } = useStore();
  const [lang, setLang] = useLang();
  const shell = useShell();
  return (
    <Menu label="More" button={<span aria-hidden>⋯</span>} direction={direction} testId="overflow-menu">
      {(close) => (
        <>
          {session ? (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={async () => {
                close();
                const ended = await mutate(() => api.endSession(session.id));
                if (ended) setNotice(`Session ended: ${ended.summary}`);
              }}
            >
              End session <span className="muted small">· {session.title}</span>
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                const title = prompt("What are you exploring in this session?");
                if (title !== null) void mutate(() => api.startSession(title));
              }}
            >
              Start session
            </button>
          )}
          <Link role="menuitem" className="menu-item" to="/data" onClick={() => close()}>
            Import / Export
          </Link>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              close();
              shell.setShortcutsOpen(true);
            }}
          >
            Keyboard shortcuts <kbd>?</kbd>
          </button>
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitemradio" aria-checked={lang === "en"} className="menu-item" onClick={() => setLang("en")}>
            Language: English {lang === "en" && "✓"}
          </button>
          <button type="button" role="menuitemradio" aria-checked={lang === "zh"} className="menu-item" onClick={() => setLang("zh")}>
            语言：中文 {lang === "zh" && "✓"}
          </button>
        </>
      )}
    </Menu>
  );
}

export function IntentSwitch({ className, direction = "down" }: { className?: string; direction?: "down" | "up" }) {
  const shell = useShell();
  const explorePressed = (shell.surface === "map" || shell.surface === "list") && !shell.intentCapture;
  return (
    <div className={`intent-switch${className ? ` ${className}` : ""}`} role="group" aria-label="Intent" data-shell="intent-switch">
      <button type="button" className={`intent-btn${explorePressed ? " active" : ""}`} aria-pressed={explorePressed} onClick={shell.goExplore} data-testid="intent-explore">
        Explore
      </button>
      <button
        type="button"
        className={`intent-btn${shell.intentCapture ? " active" : ""}`}
        aria-pressed={shell.intentCapture}
        onClick={() => (shell.intentCapture ? shell.closeCapture() : shell.openCapture())}
        data-testid="intent-capture"
      >
        Capture
      </button>
      <ReviewMenu direction={direction} />
    </div>
  );
}

/** §4.2 Review menu: since-last-visit, every pending input, and History. Opening the menu decides nothing and writes nothing. */
function ReviewMenu({ direction }: { direction: "down" | "up" }) {
  const shell = useShell();
  const { proposals } = useStore();
  const inReview = shell.surface === "diff";
  const count = proposals.length;
  return (
    <Menu
      label="Review"
      align="left"
      direction={direction}
      buttonLabel={`Review${count > 0 ? `, ${count} pending` : ""}`}
      button={
        <>
          Review{count > 0 && <span className="intent-count" data-testid="intent-review-count"> {count}</span>}
        </>
      }
      buttonClassName={`intent-btn${inReview ? " active" : ""}`}
      testId="intent-review"
    >
      {(close) => <ReviewMenuItems close={close} />}
    </Menu>
  );
}

/** Rendered only while the menu is open, so the since-last-visit count is a GET made on demand (it never moves the cursor). */
function ReviewMenuItems({ close }: { close: () => void }) {
  const shell = useShell();
  const { proposals } = useStore();
  // null while loading: the row is offered (without a count) so the first item never jumps; zero removes it.
  const [changes, setChanges] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    api.comparisonView("compare=last_seen").then(
      (result) => live && setChanges("available" in result ? 0 : viewChanges(result).length),
      () => live && setChanges(null),
    );
    return () => {
      live = false;
    };
  }, []);
  const nothing = proposals.length === 0 && changes === 0;
  return (
    <>
      {changes !== 0 && (
        <button type="button" role="menuitem" className="menu-item" onClick={() => { close(); shell.openReview("last_seen"); }}>
          Since last visit{changes !== null && ` · ${changes} ${changes === 1 ? "change" : "changes"}`}
        </button>
      )}
      {proposals.map((p) => {
        // The list payload carries only open inputs; partly accepted / stale / no-op need the per-input diff (not read here).
        const state = "pending";
        const origin = p.capture ? `from agent capture${p.capture.clientName ? ` (${p.capture.clientName})` : ""}` : SOURCE_ORIGIN_LABEL[p.sourceOrigin];
        return (
          <button key={p.id} type="button" role="menuitem" className="menu-item" onClick={() => { close(); shell.openReview(`input:${p.id}`); }}>
            <span className="menu-item-title">Pending: {p.sourceName}</span>
            <span className="menu-item-meta muted small"> {state} · {origin}</span>
          </button>
        );
      })}
      {nothing && <p className="menu-empty muted small" role="status">Nothing to review</p>}
      <div className="menu-sep" role="separator" />
      <button type="button" role="menuitem" className="menu-item" onClick={() => { close(); shell.requestHistory(); }}>
        History
      </button>
    </>
  );
}

/** D5: Map | List lives in the top bar and carries the comparison and the selection both ways (P9). */
export function ViewSwitch() {
  const shell = useShell();
  const location = useLocation();
  const onList = shell.surface === "list";
  const onMap = shell.surface === "map" || shell.surface === "diff";
  return (
    <nav className="view-switch" aria-label="View" data-shell="view-switch">
      <Link
        to={{ pathname: "/map", search: mapSearch(location.search) }}
        className={`view-btn${onMap ? " active" : ""}`}
        aria-current={onMap ? "page" : undefined}
        onClick={(e) => {
          if (!shell.confirmLeave()) e.preventDefault();
        }}
      >
        Map
      </Link>
      <Link
        to={{ pathname: "/list", search: listSearch(location.search, shell.selectionKey) }}
        className={`view-btn${onList ? " active" : ""}`}
        aria-current={onList ? "page" : undefined}
        onClick={(e) => {
          if (!shell.confirmLeave()) e.preventDefault();
        }}
      >
        List
      </Link>
    </nav>
  );
}

/** An active exploration session stays visible in the bar; Start and End live in the overflow menu. */
function SessionChip() {
  const { session, sessionChanges } = useStore();
  if (!session) return null;
  return (
    <span className="session session-chip" title={session.title}>
      <span className="live-dot" aria-hidden />
      <span className="session-title">{session.title}</span>
      <span className="muted small">{sessionChanges} changes</span>
    </span>
  );
}

/** §3.1 Top bar: brand, intent switch, Search, Map | List, overflow. On a phone the intent switch and overflow move to the bottom bar. */
export function TopBar() {
  const shell = useShell();
  const bottomBar = shell.mode === "mobile" && shell.surface !== "other";
  return (
    <header className="topbar shell-topbar" data-shell="topbar">
      <Link
        to="/"
        className="brand"
        onClick={(e) => {
          if (!shell.confirmLeave()) e.preventDefault();
        }}
      >
        <span className="brand-mark" aria-hidden>◇</span> Explorer
      </Link>
      {!bottomBar && <IntentSwitch />}
      <SearchBox />
      <ViewSwitch />
      <SessionChip />
      {!bottomBar && (
        <div className="topbar-right">
          <OverflowMenu />
        </div>
      )}
    </header>
  );
}
