import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface NodeMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  /** Draws a separator above this item. */
  separated?: boolean;
}

const MARGIN = 8;

/**
 * The menu a right-click (or the keyboard's menu key) opens on a map node. It acts on that node without selecting it.
 * `Esc`, Tab, a press elsewhere, a zoom or a resize closes it; arrows move between items.
 */
export function NodeContextMenu({ nodeId, at, label, title, items, onClose }: {
  nodeId: string;
  at: { x: number; y: number };
  label: string;
  title: string;
  items: NodeMenuItem[];
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(at);
  const close = useRef(onClose);
  close.current = onClose;

  // Keep the whole menu on screen, then move focus into it.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    setPosition({
      x: Math.max(MARGIN, Math.min(at.x, window.innerWidth - el.offsetWidth - MARGIN)),
      y: Math.max(MARGIN, Math.min(at.y, window.innerHeight - el.offsetHeight - MARGIN)),
    });
    el.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
  }, [at]);

  useEffect(() => {
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) close.current();
    };
    const dismiss = () => close.current();
    // Capture phase: the canvas stops these events from bubbling to the document.
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("wheel", outside, { capture: true, passive: true });
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("wheel", outside, true);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  const focusNode = () =>
    [...document.querySelectorAll<HTMLElement>(".react-flow__node")].find((n) => n.getAttribute("data-id") === nodeId)?.focus({ preventScroll: true });

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The map's single-key shortcuts act on the selected node, which may be a different one.
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      onClose();
      focusNode();
      return;
    }
    const buttons = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown" ? (index + 1) % buttons.length
      : e.key === "ArrowUp" ? (Math.max(index, 0) - 1 + buttons.length) % buttons.length
      : e.key === "Home" ? 0
      : e.key === "End" ? buttons.length - 1
      : null;
    if (next === null) return;
    e.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <div
      ref={root}
      role="menu"
      aria-label={label}
      className="menu-list node-menu"
      data-testid="node-menu"
      style={{ left: position.x, top: position.y }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="node-menu-title muted small truncate" title={title}>{title}</div>
      {items.map((item) => (
        <div key={item.id} role="none">
          {item.separated && <div className="menu-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={`menu-item${item.danger ? " danger-text" : ""}`}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              onClose();
              // Focus returns to the node first, so an action that moves focus (Edit, Add branch) has the last word.
              focusNode();
              item.onSelect();
            }}
          >
            {item.label}
          </button>
        </div>
      ))}
    </div>
  );
}
