import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/**
 * A keyboard-navigable `menu` button. Opening, hovering or leaving it decides nothing. `Esc` closes it and returns
 * focus to the button; a click elsewhere closes it; arrows move between items.
 */
export function Menu({
  label,
  button,
  children,
  align = "right",
  direction = "down",
  className,
  buttonClassName,
  buttonLabel,
  onOpenChange,
  badge,
  testId,
}: {
  /** Accessible name of the menu itself. */
  label: string;
  button: ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  direction?: "down" | "up";
  className?: string;
  buttonClassName?: string;
  /** Overrides the button's accessible name (e.g. to carry a state). */
  buttonLabel?: string;
  onOpenChange?: (open: boolean) => void;
  badge?: boolean;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();

  const set = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    const items = root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])');
    items?.[0]?.focus();
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onOpenChange]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      set(false);
      trigger.current?.focus();
      return;
    }
    if (!open) return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      set(false);
    }
  };

  return (
    <div ref={root} className={`menu-root${className ? ` ${className}` : ""}`} onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        type="button"
        className={buttonClassName ?? "btn ghost small"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={buttonLabel ?? label}
        data-testid={testId}
        onClick={() => set(!open)}
      >
        {button}
        {badge && <span className="menu-dot" aria-hidden />}
      </button>
      {open && (
        <div id={id} role="menu" aria-label={label} className={`menu-list ${align} ${direction}`}>
          {children(() => {
            set(false);
            trigger.current?.focus();
          })}
        </div>
      )}
    </div>
  );
}
