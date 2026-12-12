import { useMessages } from "../messages";
import { useShell } from "./ShellContext";

/** §3.1 Rail: icon buttons with counts that open the Navigator drawer. Closed by default (D3). */
export function Rail() {
  const { navOpen, setNavOpen, railCounts } = useShell();
  const m = useMessages();
  const items: { id: string; icon: string; label: string; count: number | undefined }[] = [
    { id: "maps", icon: "◈", label: m.maps, count: railCounts?.maps },
    { id: "frontiers", icon: "↗", label: m.frontiers, count: railCounts?.frontiers },
    { id: "materials", icon: "▤", label: m.materials, count: railCounts?.materials },
  ];
  return (
    <nav className="shell-rail" data-shell="rail" aria-label={m.navigator}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`rail-btn${navOpen ? " active" : ""}`}
          aria-expanded={navOpen}
          aria-controls="navigator-drawer"
          title={item.label}
          data-testid={`rail-${item.id}`}
          onClick={() => {
            setNavOpen((v) => !v);
            if (!navOpen) requestAnimationFrame(() => document.getElementById(`nav-section-${item.id}`)?.scrollIntoView({ block: "nearest" }));
          }}
        >
          <span aria-hidden>{item.icon}</span>
          <span className="sr-only">{item.label}</span>
          {item.count !== undefined && <span className="rail-count-badge">{item.count}</span>}
        </button>
      ))}
    </nav>
  );
}
