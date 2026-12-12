import { useRef } from "react";
import { useMessages } from "../messages";
import { useShell } from "./ShellContext";
import { useOverlay } from "./useOverlay";

/** The shortcut help moved out of the always-on Inspector column (§6): `?` or the overflow menu opens it. */
export function ShortcutSheet() {
  const { shortcutsOpen, setShortcutsOpen } = useShell();
  const ref = useRef<HTMLDivElement>(null);
  const m = useMessages();
  useOverlay(ref, shortcutsOpen, () => setShortcutsOpen(false));
  if (!shortcutsOpen) return null;
  return (
    <div className="modal-backdrop" onClick={() => setShortcutsOpen(false)}>
      <div ref={ref} className="modal-card" role="dialog" aria-modal="true" aria-label={m.keyboardShortcuts} onClick={(e) => e.stopPropagation()} tabIndex={-1}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>{m.keyboardShortcuts}</h3>
          <button className="btn ghost small" type="button" onClick={() => setShortcutsOpen(false)} aria-label={m.closeShortcuts}>×</button>
        </div>
        <p className="muted small">{m.shortcutsIntro}</p>
        <ul className="plain kbd-list">
          <li><kbd>N</kbd> {m.scAddBranch}</li>
          <li><kbd>F</kbd> {m.scToggleFrontier}</li>
          <li><kbd>↵</kbd> {m.scFocus}</li>
          <li><kbd>⌫</kbd> {m.scDelete}</li>
          <li><kbd>[</kbd> <kbd>]</kbd> {m.scDepth}</li>
          <li><kbd>/</kbd> {m.scSearch}</li>
          <li><kbd>G</kbd> <kbd>E</kbd> {m.scExplore}</li>
          <li><kbd>G</kbd> <kbd>C</kbd> {m.scCapture}</li>
          <li><kbd>G</kbd> <kbd>R</kbd> {m.scReviewMenu}</li>
          <li><kbd>Esc</kbd> {m.scEsc}</li>
          <li><kbd>?</kbd> {m.scThisSheet}</li>
        </ul>
      </div>
    </div>
  );
}
