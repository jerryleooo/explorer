import { useRef } from "react";
import { useShell } from "./ShellContext";
import { useOverlay } from "./useOverlay";

/** The shortcut help moved out of the always-on Inspector column (§6): `?` or the overflow menu opens it. */
export function ShortcutSheet() {
  const { shortcutsOpen, setShortcutsOpen } = useShell();
  const ref = useRef<HTMLDivElement>(null);
  useOverlay(ref, shortcutsOpen, () => setShortcutsOpen(false));
  if (!shortcutsOpen) return null;
  return (
    <div className="modal-backdrop" onClick={() => setShortcutsOpen(false)}>
      <div ref={ref} className="modal-card" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()} tabIndex={-1}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>Keyboard shortcuts</h3>
          <button className="btn ghost small" type="button" onClick={() => setShortcutsOpen(false)} aria-label="Close shortcuts">×</button>
        </div>
        <p className="muted small">Click a node to read it. Drag nodes to arrange them; drag from a node's right edge to another node to connect them.</p>
        <ul className="plain kbd-list">
          <li><kbd>N</kbd> add branch</li>
          <li><kbd>F</kbd> toggle frontier</li>
          <li><kbd>↵</kbd> focus selected</li>
          <li><kbd>⌫</kbd> delete selected</li>
          <li><kbd>[</kbd> <kbd>]</kbd> depth</li>
          <li><kbd>/</kbd> search</li>
          <li><kbd>G</kbd> <kbd>E</kbd> Explore</li>
          <li><kbd>G</kbd> <kbd>C</kbd> Capture</li>
          <li><kbd>G</kbd> <kbd>R</kbd> Review menu</li>
          <li><kbd>Esc</kbd> close the open drawer, panel or menu</li>
          <li><kbd>?</kbd> this sheet</li>
        </ul>
      </div>
    </div>
  );
}
