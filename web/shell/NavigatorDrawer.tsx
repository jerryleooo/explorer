import { useRef } from "react";
import { useMessages } from "../messages";
import { useOverlay } from "./useOverlay";
import { useShell } from "./ShellContext";

/**
 * The Navigator drawer (today's MapSidebar content). Docked beside the canvas from 1280 px, an overlay `dialog` below.
 * The page portals the content into `slot`, so the drawer chrome belongs to the shell and the content to the map page.
 */
export function NavigatorDrawer() {
  const { navOpen, setNavOpen, setNavSlot, mode } = useShell();
  const ref = useRef<HTMLElement>(null);
  const m = useMessages();
  const overlay = mode !== "docked";
  useOverlay(ref, navOpen && overlay, () => setNavOpen(false));
  if (!navOpen) return null;
  return (
    <section
      ref={ref}
      id="navigator-drawer"
      className={`shell-drawer${overlay ? " overlay" : ""}${mode === "mobile" ? " mobile" : ""}`}
      data-shell="navigator"
      role={overlay ? "dialog" : "region"}
      aria-modal={overlay ? "true" : undefined}
      aria-label={m.navigator}
      tabIndex={-1}
    >
      <header className="shell-drawer-head">
        <strong>{mode === "mobile" ? m.navigator : m.maps}</strong>
        <button type="button" className="btn ghost small" onClick={() => setNavOpen(false)} aria-label={mode === "mobile" ? m.backToMapAria : m.closeNavigator}>
          {mode === "mobile" ? m.backToMap : "×"}
        </button>
      </header>
      <div className="shell-drawer-body" ref={setNavSlot} />
    </section>
  );
}
