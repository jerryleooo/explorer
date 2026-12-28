import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { NODE_TYPES, type NodeType } from "../../src/domain/types";
import type { ProjectionChange, ProjectionEntity, ProjectionResponse } from "../../src/projection/contract";
import { api } from "../api";
import { commands } from "../commands";
import { parseSelection, useViewState } from "../diff/useViewState";
import { NODE_TYPE_LABEL } from "../labels";
import { useMessages } from "../messages";
import { useStore } from "../store";
import { ChangesPane } from "./ChangesPane";
import { DetailPane } from "./DetailPane";
import { ListTree } from "./ListTree";
import { loadPresentation, savePresentation } from "./listState";
import { ReviewPanel } from "./ReviewPanel";
import { usePagedLists, useRead, type Params } from "./useProjection";

type Tab = "detail" | "changes" | "review";
const CHANGE_KINDS = ["added", "changed", "removed", "merged"] as const;

/**
 * Compact List: the second renderer over the shared read model (§8.4). It reads only
 * `GET /api/workspaces/:id/projection`, and writes only through the shared commands.
 */
export function ListPage() {
  const { workspaceId, proposals, setNotice, refresh } = useStore();
  const m = useMessages();
  const [view, update] = useViewState();
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState<Tab>("detail");
  const [nodeType, setNodeType] = useState<NodeType | "">("");
  const [kinds, setKinds] = useState<string[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const restored = useRef(false);
  const treeScroll = useRef<HTMLDivElement>(null);

  const selection = parseSelection(view.sel);
  const selectedId = selection?.kind === "node" ? selection.id : null;

  const cmp: Params = useMemo(
    () => ({
      compare: view.compare,
      layer: view.layer,
      mode: view.mode,
      part: view.part === "original" ? "proposed" : undefined,
      segment: view.segment,
    }),
    [view.compare, view.layer, view.mode, view.part, view.segment],
  );
  const filters: Params = useMemo(() => ({ nodeTypes: nodeType || undefined, changeKinds: kinds.length && tab !== "changes" ? kinds.join(",") : undefined }), [nodeType, kinds, tab]);

  const reload = useCallback(async () => {
    await refresh().catch(() => undefined);
    setVersion((v) => v + 1);
  }, [refresh]);

  const overview = useRead(workspaceId, { scope: "overview", ...cmp, ...filters }, version);
  const base = overview.data;
  const identity = base?.identity;
  const groups = base?.groups ?? [];

  // Restore this renderer's own expansion once the groups are known; drop what no longer exists.
  useEffect(() => {
    if (!workspaceId || !base || restored.current) return;
    restored.current = true;
    const saved = loadPresentation(workspaceId);
    const keys = new Set(base.groups?.map((g) => g.key));
    if (saved) {
      setExpandedGroups(new Set(saved.expandedGroups.filter((k) => keys.has(k))));
      setExpandedNodes(new Set(saved.expandedNodes));
      requestAnimationFrame(() => {
        if (treeScroll.current) treeScroll.current.scrollTop = saved.scrollTop;
      });
    } else if (base.totals.unfilteredEntities <= 40) {
      setExpandedGroups(new Set(keys));
    }
  }, [workspaceId, base]);
  useEffect(() => {
    if (!workspaceId || !restored.current) return;
    savePresentation(workspaceId, { expandedGroups: [...expandedGroups], expandedNodes: [...expandedNodes], scrollTop: treeScroll.current?.scrollTop ?? 0 });
  }, [workspaceId, expandedGroups, expandedNodes]);

  const scopeKey = JSON.stringify([cmp, filters, version]);
  const groupKeys = useMemo(() => groups.map((g) => g.key).filter((k) => expandedGroups.has(k)), [groups, expandedGroups]);
  const { lists, more } = usePagedLists<ProjectionEntity>(workspaceId, scopeKey, groupKeys, async (key, cursor) => {
    const page = await api.projection(workspaceId!, { scope: "overview", group: key, ...cmp, ...filters, limit: 60, cursor });
    return { items: page.entities, next: page.page.nextCursor };
  });
  const nodeKeys = useMemo(() => [...expandedNodes], [expandedNodes]);
  const { lists: neighbors } = usePagedLists<ProjectionResponse>(workspaceId, scopeKey, nodeKeys, async (id) => ({
    items: [await api.projection(workspaceId!, { scope: "neighborhood", focus: id, depth: 1, ...cmp })],
    next: null,
  }));
  const changeScope = JSON.stringify([cmp, kinds, version]);
  const { lists: changeLists, more: moreChanges } = usePagedLists<ProjectionChange>(workspaceId, changeScope, tab === "changes" ? ["changes"] : [], async (_key, cursor) => {
    const page = await api.projection(workspaceId!, { scope: "changes", ...cmp, changeKinds: kinds.join(",") || undefined, cursor });
    return { items: page.changes ?? [], next: page.page.nextCursor };
  });

  const known = useMemo(() => {
    const byId = new Map<string, ProjectionEntity>();
    for (const list of lists.values()) for (const e of list.items) byId.set(e.id, e);
    for (const list of neighbors.values()) for (const r of list.items) for (const e of r.entities) byId.set(e.id, e);
    return [...byId.values()];
  }, [lists, neighbors]);

  const select = useCallback((id: string | null) => update({ sel: id ? `node:${id}` : undefined, change: undefined }), [update]);
  const toggle = (set: Set<string>, setter: (s: Set<string>) => void) => (key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    setter(next);
  };

  const openChange = (change: ProjectionChange) => {
    const target = change.locations[0] ?? (change.entityType === "node" ? change.entityId : undefined);
    update({ change: view.change === change.changeId ? undefined : change.changeId, ...(target ? { sel: `node:${target}` } : {}) });
  };

  const compareValue = view.compare ?? "";
  const open = proposals.filter((p) => p.status === "open");
  const onCompare = (value: string) => {
    update({ compare: value || undefined, layer: undefined, mode: undefined, part: undefined, segment: undefined, change: undefined, op: undefined });
  };

  const [newTitle, setNewTitle] = useState("");
  const [newType, setNewType] = useState<NodeType>("question");
  const [newDomain, setNewDomain] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const comparison = identity?.comparison ?? null;
  const canCreate = identity ? identity.revisionSeq === identity.headSeq && !(comparison && identity.mode === "before") : false;
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    try {
      const { node } = await commands.createNode({ type: newType, title: newTitle, domain: newDomain });
      setNewTitle("");
      await reload();
      select(node.id);
    } catch (err) {
      setCreateError((err as Error).message);
    }
  };

  const mapHref = (id: string) =>
    view.compare
      ? `/map?view=diff&compare=${encodeURIComponent(view.compare)}${view.layer ? `&layer=${view.layer}` : ""}${view.mode ? `&mode=${view.mode}` : ""}&sel=node:${encodeURIComponent(id)}`
      : `/graph/${encodeURIComponent(id)}`;

  const review = base?.review;
  const pendingCount = review?.ops.length ?? 0;
  const changeCount = base?.totals.changes.count ?? 0;
  const empty = base && base.totals.unfilteredEntities === 0 && !overview.loading;

  if (!workspaceId) return <main className="clist"><p className="muted">{m.loading}</p></main>;

  return (
    <main className="clist" data-testid="compact-list">
      <div className="clist-toolbar row wrap">
        <strong>{m.compactList}</strong>
        <label className="row small">
          <span className="muted">{m.comparison}</span>
          <select aria-label={m.comparison} value={compareValue} onChange={(e) => onCompare(e.target.value)}>
            <option value="">{m.currentAcceptedMap}</option>
            <option value="last_seen">{m.sinceLastSeen}</option>
            {open.map((p) => <option key={p.id} value={`input:${p.id}`}>{m.inputOption(p.sourceName, Boolean(p.capture))}</option>)}
            {compareValue.startsWith("rev:") && <option value={compareValue}>{compareValue}</option>}
            {compareValue.startsWith("input:") && !open.some((p) => `input:${p.id}` === compareValue) && <option value={compareValue}>{compareValue}</option>}
          </select>
        </label>
        {comparison && (
          <div role="group" aria-label={m.beforeDiffAfter} className="row">
            {(["before", "diff", "after"] as const).map((md) => (
              <button key={md} type="button" className="chip" aria-pressed={identity?.mode === md} onClick={() => update({ mode: md })}>
                {{ before: m.modeBefore, diff: m.modeDiff, after: m.modeAfter }[md]}
              </button>
            ))}
          </div>
        )}
        {comparison?.kind === "input" && (
          <div role="group" aria-label={m.layer} className="row">
            {(["all", "accepted", "pending"] as const).map((l) => (
              <button key={l} type="button" className="chip" aria-pressed={comparison.layer === l} onClick={() => update({ layer: l })}>
                {{ all: m.layerAll, accepted: m.layerAccepted, pending: m.layerPending }[l]}
              </button>
            ))}
          </div>
        )}
        <select aria-label={m.typeFilter} value={nodeType} onChange={(e) => setNodeType(e.target.value as NodeType | "")}>
          <option value="">{m.allTypes}</option>
          {NODE_TYPES.map((t) => <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>)}
        </select>
        {comparison && (
          <button type="button" className="chip" aria-pressed={kinds.length > 0} onClick={() => setKinds(kinds.length ? [] : [...CHANGE_KINDS])}>
            {m.changedOnly}
          </button>
        )}
        <button type="button" className="btn ghost small" onClick={() => void reload()}>{m.reload}</button>
        <span className="muted small" data-testid="identity">
          {identity ? m.revHead(identity.revisionSeq, identity.revisionSeq !== identity.headSeq ? identity.headSeq : null) : ""}
          {comparison ? ` · ${comparison.label}` : ""}
        </span>
      </div>

      {base?.unavailable && <p className="notice" role="status">{m.historyUnavailable(base.unavailable.reason)}</p>}
      {overview.error && <p className="notice" role="alert">{overview.error}</p>}

      <div className="clist-body-grid">
        <section className="clist-left" aria-label={m.entities}>
          {canCreate && (
            <form className="row wrap clist-create" onSubmit={create} data-testid="create-form">
              <select aria-label={m.newNodeTypeAria} value={newType} onChange={(e) => setNewType(e.target.value as NodeType)}>
                {NODE_TYPES.map((t) => <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>)}
              </select>
              <input aria-label={m.newNodeTitleAria} placeholder={m.newNodeTitlePlain} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              <input aria-label={m.newNodeDomainAria} placeholder={m.domain} value={newDomain} onChange={(e) => setNewDomain(e.target.value)} />
              <button type="submit" className="btn primary small" disabled={!newTitle.trim()}>{m.create}</button>
            </form>
          )}
          {createError && <p className="danger-text" role="alert" data-testid="create-error">{createError}</p>}
          {empty && <p className="muted" data-testid="empty-list">{m.emptyListCreate}</p>}
          <div className="clist-scroll" ref={treeScroll} onScroll={() => workspaceId && savePresentation(workspaceId, { expandedGroups: [...expandedGroups], expandedNodes: [...expandedNodes], scrollTop: treeScroll.current?.scrollTop ?? 0 })}>
            <ListTree
              groups={groups}
              lists={lists}
              neighbors={neighbors}
              expandedGroups={expandedGroups}
              expandedNodes={expandedNodes}
              selectedId={selectedId}
              focusRow={focusRow}
              onFocusRow={setFocusRow}
              onToggleGroup={toggle(expandedGroups, setExpandedGroups)}
              onToggleNode={toggle(expandedNodes, setExpandedNodes)}
              onSelect={(id) => {
                select(id);
                setTab("detail");
              }}
              onMore={more}
            />
          </div>
        </section>

        <aside className="clist-right" aria-label={m.inspector}>
          <div role="tablist" className="row" aria-label={m.panels}>
            <button role="tab" type="button" className="chip" aria-selected={tab === "detail"} aria-pressed={tab === "detail"} onClick={() => setTab("detail")}>{m.tabDetail}</button>
            <button role="tab" type="button" className="chip" aria-selected={tab === "changes"} aria-pressed={tab === "changes"} onClick={() => setTab("changes")} disabled={!comparison}>
              {m.tabChanges}{comparison ? ` (${changeCount})` : ""}
            </button>
            {review && (
              <button role="tab" type="button" className="chip" aria-selected={tab === "review"} aria-pressed={tab === "review"} onClick={() => setTab("review")}>
                {m.tabReview} ({pendingCount})
              </button>
            )}
          </div>
          {tab === "detail" && (
            <DetailPane
              workspaceId={workspaceId}
              cmp={cmp}
              version={version}
              selectedId={selectedId}
              identity={identity}
              known={known}
              reload={reload}
              onSelect={select}
              mapHref={mapHref}
            />
          )}
          {tab === "changes" && (
            <ChangesPane
              page={changeLists.get("changes")}
              totals={base?.totals.changes}
              kinds={kinds}
              onKinds={setKinds}
              selectedChange={view.change}
              onOpen={openChange}
              onMore={() => moreChanges("changes")}
              unavailable={base?.unavailable?.reason}
            />
          )}
          {tab === "review" && review && (
            <ReviewPanel
              review={review}
              selectedOp={view.op}
              onSelectOp={(op) => update({ op })}
              onOpenEntity={(id) => select(id)}
              onDone={async (message) => {
                await reload();
                if (message) setNotice(message);
              }}
            />
          )}
        </aside>
      </div>
    </main>
  );
}
