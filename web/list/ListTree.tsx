import { useMemo, useRef, type KeyboardEvent } from "react";
import type { ProjectionEdge, ProjectionEntity, ProjectionGroup, ProjectionResponse } from "../../src/projection/contract";
import { EDGE_TYPE_LABEL, NODE_TYPE_LABEL } from "../labels";
import { useMessages } from "../messages";
import type { Paged } from "./useProjection";

type Row =
  | { kind: "group"; id: string; level: 1; group: ProjectionGroup; expanded: boolean }
  | { kind: "entity"; id: string; level: 2; entity: ProjectionEntity; groupKey: string; expanded: boolean }
  | { kind: "link"; id: string; level: 3; parentId: string; edge: ProjectionEdge; otherId: string; otherTitle: string; direction: "in" | "out" }
  | { kind: "more"; id: string; level: 2; groupKey: string; loading: boolean }
  | { kind: "wait"; id: string; level: 2 | 3; text: string };

export interface ListTreeProps {
  groups: ProjectionGroup[];
  lists: Map<string, Paged<ProjectionEntity>>;
  neighbors: Map<string, Paged<ProjectionResponse>>;
  expandedGroups: ReadonlySet<string>;
  expandedNodes: ReadonlySet<string>;
  selectedId: string | null;
  focusRow: string | null;
  onFocusRow: (id: string) => void;
  onToggleGroup: (key: string) => void;
  onToggleNode: (id: string) => void;
  onSelect: (id: string) => void;
  onMore: (groupKey: string) => void;
}

const CHANGE_GLYPH: Record<string, string> = { added: "＋", changed: "±", removed: "−", merged: "⇢", "merged-away": "⇢", "frontier-transition": "◎" };

/** The tree of domains, entities and their typed links. Pure view over what the read model returned. */
export function ListTree(props: ListTreeProps) {
  const { groups, lists, neighbors, expandedGroups, expandedNodes, selectedId, focusRow, onFocusRow } = props;
  const m = useMessages();
  const refs = useRef(new Map<string, HTMLElement>());

  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const group of groups) {
      const open = expandedGroups.has(group.key);
      out.push({ kind: "group", id: `g:${group.key}`, level: 1, group, expanded: open });
      if (!open) continue;
      const list = lists.get(group.key);
      if (!list || (list.loading && list.items.length === 0)) out.push({ kind: "wait", id: `w:${group.key}`, level: 2, text: m.loading });
      for (const entity of list?.items ?? []) {
        const id = `n:${group.key}:${entity.id}`;
        const isOpen = expandedNodes.has(entity.id);
        out.push({ kind: "entity", id, level: 2, entity, groupKey: group.key, expanded: isOpen });
        if (!isOpen) continue;
        const loaded = neighbors.get(entity.id);
        const response = loaded?.items[0];
        if (!response) {
          out.push({ kind: "wait", id: `w:${id}`, level: 3, text: loaded?.error ?? m.loadingLinks });
          continue;
        }
        const titles = new Map<string, string>([...response.entities, ...response.stubs].map((e) => [e.id, e.title]));
        const edges = [...response.edges].sort((a, b) => a.id.localeCompare(b.id));
        if (edges.length === 0) out.push({ kind: "wait", id: `w:${id}`, level: 3, text: m.noLinks });
        for (const edge of edges) {
          const direction = edge.sourceId === entity.id ? "out" : "in";
          const otherId = direction === "out" ? edge.targetId : edge.sourceId;
          out.push({ kind: "link", id: `l:${id}:${edge.id}`, level: 3, parentId: id, edge, otherId, otherTitle: titles.get(otherId) ?? otherId, direction });
        }
      }
      if (list?.next) out.push({ kind: "more", id: `m:${group.key}`, level: 2, groupKey: group.key, loading: list.loading });
      if (list?.error) out.push({ kind: "wait", id: `e:${group.key}`, level: 2, text: list.error });
    }
    return out;
  }, [groups, lists, neighbors, expandedGroups, expandedNodes, m]);

  const rovingId = rows.some((r) => r.id === focusRow) ? focusRow : (rows.find((r) => r.kind !== "wait")?.id ?? null);

  const focusAt = (id: string | undefined) => {
    if (!id) return;
    onFocusRow(id);
    refs.current.get(id)?.focus();
  };
  const navigable = rows.filter((r) => r.kind !== "wait");

  const onKeyDown = (event: KeyboardEvent, row: Row) => {
    const at = navigable.findIndex((r) => r.id === row.id);
    const key = event.key;
    const handled = () => event.preventDefault();
    if (key === "ArrowDown") (handled(), focusAt(navigable[at + 1]?.id));
    else if (key === "ArrowUp") (handled(), focusAt(navigable[at - 1]?.id));
    else if (key === "Home") (handled(), focusAt(navigable[0]?.id));
    else if (key === "End") (handled(), focusAt(navigable.at(-1)?.id));
    else if (key === "ArrowRight") {
      handled();
      if (row.kind === "group") row.expanded ? focusAt(navigable[at + 1]?.id) : props.onToggleGroup(row.group.key);
      else if (row.kind === "entity") row.expanded ? focusAt(navigable[at + 1]?.id) : props.onToggleNode(row.entity.id);
    } else if (key === "ArrowLeft") {
      handled();
      if (row.kind === "group" && row.expanded) props.onToggleGroup(row.group.key);
      else if (row.kind === "entity" && row.expanded) props.onToggleNode(row.entity.id);
      else if (row.kind === "entity") focusAt(`g:${row.groupKey}`);
      else if (row.kind === "link") focusAt(row.parentId);
    } else if (key === "Enter" || key === " ") {
      handled();
      if (row.kind === "group") props.onToggleGroup(row.group.key);
      else if (row.kind === "entity") props.onSelect(row.entity.id);
      else if (row.kind === "link") props.onSelect(row.otherId);
      else if (row.kind === "more") props.onMore(row.groupKey);
    }
  };

  return (
    <div className="clist-tree" role="tree" aria-label={m.entitiesByDomain} data-testid="list-tree">
      {rows.map((row) => {
        const common = {
          ref: (el: HTMLElement | null) => {
            if (el) refs.current.set(row.id, el);
            else refs.current.delete(row.id);
          },
          style: { paddingLeft: `${(row.level - 1) * 18 + 8}px` },
        };
        if (row.kind === "wait") {
          return (
            <div key={row.id} role="none" className="clist-wait muted small" style={common.style}>
              {row.text}
            </div>
          );
        }
        const tab = row.id === rovingId ? 0 : -1;
        if (row.kind === "group") {
          const { group } = row;
          const changed = group.changes.total;
          return (
            <div
              key={row.id}
              {...common}
              role="treeitem"
              aria-level={1}
              aria-expanded={row.expanded}
              tabIndex={tab}
              className="clist-row clist-group"
              data-testid={`group-${group.key}`}
              onFocus={() => onFocusRow(row.id)}
              onClick={() => props.onToggleGroup(group.key)}
              onKeyDown={(e) => onKeyDown(e, row)}
            >
              <span aria-hidden className="clist-caret">{row.expanded ? "▾" : "▸"}</span>
              <strong>{group.label}</strong>
              <span className="muted small">
                {m.entityCount(group.entityCount)}
                {group.crossEdgeCount ? m.crossLinks(group.crossEdgeCount) : ""}
                {group.frontierCount ? m.frontiersCount(group.frontierCount) : ""}
              </span>
              {changed > 0 && <span className="clist-badge" title={m.changesInGroup}>Δ {changed}</span>}
            </div>
          );
        }
        if (row.kind === "entity") {
          const { entity } = row;
          return (
            <div
              key={row.id}
              {...common}
              role="treeitem"
              aria-level={2}
              aria-expanded={row.expanded}
              aria-selected={selectedId === entity.id}
              tabIndex={tab}
              className={`clist-row clist-entity state-${entity.state}${selectedId === entity.id ? " selected" : ""}`}
              data-testid={`entity-${entity.id}`}
              onFocus={() => onFocusRow(row.id)}
              onClick={() => props.onSelect(entity.id)}
              onKeyDown={(e) => onKeyDown(e, row)}
            >
              <button
                type="button"
                className="clist-caret-btn"
                tabIndex={-1}
                aria-label={row.expanded ? m.hideLinksOf(entity.title) : m.showLinksOf(entity.title)}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onToggleNode(entity.id);
                }}
              >
                {row.expanded ? "▾" : "▸"}
              </button>
              <span className="clist-type" style={{ color: `var(--t-${entity.type})` }} title={NODE_TYPE_LABEL[entity.type]}>
                ● {NODE_TYPE_LABEL[entity.type]}
              </span>
              <span className="clist-title">{entity.title}</span>
              {entity.state !== "accepted" && <span className={`clist-badge state-${entity.state}`}>{entity.state === "draft" ? m.stateDraft : m.stateHistorical}</span>}
              {entity.change && (
                <span className="clist-badge change" title={`${entity.change.status}${entity.change.draft ? m.pendingParen : ""}`}>
                  {CHANGE_GLYPH[entity.change.status] ?? "Δ"} {entity.change.status}
                </span>
              )}
              {entity.frontier && <span className="clist-badge" title={m.openFrontier}>◎</span>}
              <span className="muted small">↙{entity.inDegree} ↗{entity.outDegree}</span>
            </div>
          );
        }
        if (row.kind === "link") {
          return (
            <div
              key={row.id}
              {...common}
              role="treeitem"
              aria-level={3}
              tabIndex={tab}
              className="clist-row clist-link"
              data-testid={`link-${row.edge.id}`}
              onFocus={() => onFocusRow(row.id)}
              onClick={() => props.onSelect(row.otherId)}
              onKeyDown={(e) => onKeyDown(e, row)}
            >
              <span aria-hidden>{row.direction === "out" ? "→" : "←"}</span>
              <em>{EDGE_TYPE_LABEL[row.edge.type]}</em>
              <span className="clist-title">{row.otherTitle}</span>
              {row.edge.state !== "accepted" && <span className={`clist-badge state-${row.edge.state}`}>{row.edge.state === "draft" ? m.stateDraft : m.stateHistorical}</span>}
            </div>
          );
        }
        return (
          <div key={row.id} {...common} role="treeitem" aria-level={2} tabIndex={tab} className="clist-row clist-more" onFocus={() => onFocusRow(row.id)} onClick={() => props.onMore(row.groupKey)} onKeyDown={(e) => onKeyDown(e, row)}>
            {row.loading ? m.loading : m.loadMore}
          </div>
        );
      })}
    </div>
  );
}
