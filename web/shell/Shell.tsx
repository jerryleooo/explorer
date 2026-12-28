import { useEffect, useRef } from "react";
import { Outlet } from "react-router";
import { isEditingText } from "../labels";
import { ContextPanel } from "./ContextPanel";
import { NavigatorDrawer } from "./NavigatorDrawer";
import { Rail } from "./Rail";
import { useShell } from "./ShellContext";
import { useMessages } from "../messages";
import { IntentSwitch, OverflowMenu } from "./TopBar";
import { ShortcutSheet } from "./ShortcutSheet";

/** The phone's bottom bar (§3.3): Explore · Capture · Navigator · overflow. */
function BottomBar() {
  const shell = useShell();
  const m = useMessages();
  return (
    <nav className="shell-bottombar" data-shell="bottombar" aria-label={m.primary}>
      <IntentSwitch className="bottom-intents" direction="up" />
      {shell.surface === "map" && (
        <button
          type="button"
          className={`btn ghost small${shell.navOpen ? " active" : ""}`}
          aria-expanded={shell.navOpen}
          aria-controls="navigator-drawer"
          onClick={() => shell.setNavOpen((v) => !v)}
          data-testid="bottom-navigator"
        >
          {m.navigator}
        </button>
      )}
      <OverflowMenu direction="up" />
    </nav>
  );
}

/**
 * Layout route for `/map`, `/map/:domain`, `/graph/:nodeId` and `/list`: rail, Navigator drawer, the page, and the ONE
 * Context panel. Because this element stays mounted across those routes, the composer inside the panel is mounted once
 * and Map ↔ List never remounts it (P6).
 */
export function Shell() {
  const shell = useShell();
  const showRail = shell.surface === "map" && shell.mode !== "mobile";
  const showNav = shell.surface === "map";
  const docked = shell.mode === "docked";
  const seq = useRef<string>("");

  // `G E` / `G C` switch intent; `?` opens the shortcut sheet. Never while typing.
  useEffect(() => {
    let armedAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditingText(e.target)) return;
      if (e.key === "?") {
        e.preventDefault();
        shell.setShortcutsOpen(true);
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "g") {
        seq.current = "g";
        armedAt = Date.now();
        return;
      }
      if (seq.current === "g" && Date.now() - armedAt < 1500) {
        seq.current = "";
        if (key === "e") {
          e.preventDefault();
          shell.goExplore();
        } else if (key === "c") {
          e.preventDefault();
          if (shell.intentCapture) shell.closeCapture();
          else shell.openCapture();
        } else if (key === "r") {
          // §4.2 step 1: `G` then `R` opens the Review menu, wherever the Review button is (top bar or phone bottom bar).
          e.preventDefault();
          const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="intent-review"]')];
          buttons.find((b) => b.offsetParent !== null)?.click();
        }
        return;
      }
      seq.current = "";
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shell]);

  return (
    <div
      className="shell-workspace"
      data-shell-workspace
      data-mode={shell.mode}
      data-surface={shell.surface}
      data-panel={shell.panelOpen ? shell.content : "closed"}
    >
      {showRail && <Rail />}
      {showNav && <NavigatorDrawer />}
      <div className={`shell-main${docked ? "" : " not-docked"}`}>
        <Outlet />
      </div>
      <ContextPanel />
      {shell.mode === "mobile" && <BottomBar />}
      <ShortcutSheet />
    </div>
  );
}
