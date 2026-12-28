import { useMemo } from "react";
import { Link } from "react-router";
import { PERSPECTIVE_BUCKETS, perspectiveBucket, sourcePerspectiveBucket, togglePerspective, type PerspectiveFilter } from "../../src/domain/attribution";
import { PERSPECTIVE_LABEL, PERSPECTIVE_LEGEND, SOURCE_ORIGIN_LABEL } from "../labels";
import { useMessages } from "../messages";
import type { ExplorationNode, Graph, Source } from "../../src/domain/types";

export interface MapSidebarProps {
  graph: Graph;
  sources: Source[];
  activeDomain: string | null;
  onlyFrontiers: boolean;
  perspective: PerspectiveFilter;
  onPerspectiveChange: (next: PerspectiveFilter) => void;
  onSelectDomain: (domain: string | null) => void;
  onSelectFrontier: (nodeId: string) => void;
  onToggleOnlyFrontiers: () => void;
  onOpenImport: () => void;
}

export function MapSidebar(props: MapSidebarProps) {
  const { graph, sources, activeDomain, onlyFrontiers, onSelectDomain, onSelectFrontier, onToggleOnlyFrontiers, onOpenImport } = props;
  const { perspective, onPerspectiveChange } = props;
  const m = useMessages();

  const domainCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of graph.nodes) {
      const key = n.domain || "General";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [graph.nodes]);

  const scopedNodes = useMemo(
    () => (activeDomain === null ? graph.nodes : graph.nodes.filter((n) => (n.domain || "General") === activeDomain)),
    [graph.nodes, activeDomain],
  );

  const frontiers = useMemo<ExplorationNode[]>(
    () => scopedNodes.filter((n) => n.frontier !== null),
    [scopedNodes],
  );

  const scopedSources = useMemo(() => {
    const referenced = new Set<string>();
    for (const n of scopedNodes) {
      if (n.provenance.sourceId) referenced.add(n.provenance.sourceId);
      for (const id of n.sourceRefs) referenced.add(id);
    }
    const inDomain = activeDomain === null ? sources : sources.filter((s) => referenced.has(s.id));
    return perspective ? inDomain.filter((s) => perspective.has(sourcePerspectiveBucket(s.origin))) : inDomain;
  }, [scopedNodes, sources, activeDomain, perspective]);

  return (
    <aside className="left-sidebar">
      <div className="sidebar-section">
        <div className="sidebar-title">{m.sidebarMaps}</div>
        <button className={`sidebar-nav${activeDomain === null ? " active" : ""}`} onClick={() => onSelectDomain(null)}>
          <span>{m.allMapsRow}</span>
          <span className="sidebar-count">{graph.nodes.length}</span>
        </button>
        {domainCounts.map(([domain, count]) => (
          <button
            key={domain}
            className={`sidebar-nav${activeDomain === domain ? " active" : ""}`}
            onClick={() => onSelectDomain(domain)}
          >
            <span className="truncate">◇ {domain}</span>
            <span className="sidebar-count">{count}</span>
          </button>
        ))}
      </div>

      <div className="sidebar-section">
        <div className="sidebar-title">{m.sidebarFrontier(frontiers.length)}</div>
        {frontiers.length === 0 ? (
          <p className="muted small">{m.noOpenFrontiersMap}</p>
        ) : (
          <div className="sidebar-list">
            {frontiers.map((n) => (
              <button key={n.id} className="sidebar-card" onClick={() => onSelectFrontier(n.id)}>
                <strong className="sidebar-card-title">↗ {n.title}</strong>
                <span className="muted small">{n.frontier?.nextAction || m.continueExploringArrow}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="sidebar-section">
        <div className="sidebar-title">{m.sidebarMaterials(scopedSources.length)}</div>
        {scopedSources.length === 0 ? (
          <p className="muted small">{perspective ? m.noMaterialsMatch : m.noMaterials}</p>
        ) : (
          <div className="sidebar-list">
            {scopedSources.map((s) => (
              <Link key={s.id} to={`/sources/${s.id}`} className="sidebar-doc">
                <span className="doc-badge">{s.kind === "markdown" ? "MD" : s.kind === "conversation" ? "CHAT" : "TXT"}</span>
                <span className="doc-text">
                  <span className="truncate">{s.name}</span>
                  <span className="muted truncate">{SOURCE_ORIGIN_LABEL[s.origin]}</span>
                </span>
              </Link>
            ))}
          </div>
        )}
        <button className="btn ghost small sidebar-add" onClick={onOpenImport}>
          {m.importMaterial}
        </button>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-title">{m.sidebarView}</div>
        <button className={`sidebar-nav${onlyFrontiers ? " active" : ""}`} onClick={onToggleOnlyFrontiers}>
          <span>{m.frontierOnlyRow}</span>
        </button>
      </div>

      <div className="sidebar-section" role="group" aria-label={m.perspectiveHeading}>
        <div className="sidebar-title">{m.perspectiveHeading}</div>
        {PERSPECTIVE_BUCKETS.map((bucket) => {
          const pressed = perspective?.has(bucket) ?? false;
          return (
            <button
              key={bucket}
              className={`sidebar-nav perspective-toggle${pressed ? " active" : ""}`}
              aria-pressed={pressed}
              onClick={() => onPerspectiveChange(togglePerspective(perspective, bucket))}
            >
              <span className="doc-text">
                <span>{PERSPECTIVE_LABEL[bucket]}</span>
                <span className="perspective-legend">{PERSPECTIVE_LEGEND[bucket]}</span>
              </span>
              <span className="sidebar-count">{scopedNodes.filter((n) => perspectiveBucket(n.claimAttribution) === bucket).length}</span>
            </button>
          );
        })}
        <button className="btn ghost small sidebar-add" disabled={!perspective} onClick={() => onPerspectiveChange(null)}>
          {m.showAll}
        </button>
      </div>
    </aside>
  );
}
