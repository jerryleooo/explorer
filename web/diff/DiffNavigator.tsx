import { useEffect, useRef, type KeyboardEvent } from "react";
import type { DiffRegion } from "../../src/domain/diffRegions";
import type { DiffViewModel, LayeredChange } from "../../src/domain/diffView";
import type { Visibility } from "../../src/domain/diffVisibility";
import { getMessages, useMessages } from "../messages";
import { CaptureBadge } from "./CaptureBadge";
import { changeMeta, changeSubject, layerWord, type ReviewOp } from "./format";

function hiddenWord(visibility: Visibility | undefined): string | null {
  if (!visibility || visibility.state === "visible") return null;
  const m = getMessages();
  if (visibility.state === "offscreen") return m.hidOffscreen;
  if (visibility.state === "collapsed") return m.hidCollapsed;
  return visibility.by === "mode" ? m.hidNotInMode : m.hidBy(visibility.by);
}

export function DiffNavigator(props: {
  model: DiffViewModel;
  regions: DiffRegion[];
  visibility: Map<string, Visibility>;
  currentChange: string | undefined;
  currentOp: string | undefined;
  visited: Set<string>;
  ops: ReviewOp[];
  /** Whether the displayed view includes the input's pending changes. */
  showsPending: boolean;
  selectedOps: Set<string>;
  onToggleOps: (opIds: string[]) => void;
  onSelectChange: (changeId: string) => void;
  onSelectRegion: (region: DiffRegion) => void;
  onStepChange: (delta: 1 | -1) => void;
  onStepRegion: (delta: 1 | -1) => void;
  onSelectBlocked: (opId: string) => void;
  domains: Array<[string, number]>;
  domain: string | undefined;
  onDomain: (domain: string | undefined) => void;
  /** Other inputs still awaiting review: links, never counted as changes. */
  awaiting: Array<{ id: string; name: string; capture?: { clientName: string | null } }>;
  onOpenInput: (proposalId: string) => void;
}) {
  const m = useMessages();
  const { model, regions, visibility, currentChange, visited, ops, selectedOps } = props;
  const byId = new Map(model.changes.map((c) => [c.change.changeId, c]));
  const approvable = new Set(ops.filter((o) => !o.blocked).map((o) => o.op.id));
  const blocked = ops.filter((o) => o.blocked);
  // An operation the preview folds into another change (or leaves without one) must still be selectable.
  const listed = new Set(model.changes.filter((c) => c.layer === "pending").flatMap((c) => c.change.opIds));
  const unlisted = props.showsPending ? ops.filter((o) => !o.blocked && !listed.has(o.op.id)) : [];
  const list = useRef<HTMLDivElement>(null);
  const order = regions.flatMap((r) => r.changeIds);
  const tabbable = currentChange && order.includes(currentChange) ? currentChange : order[0];

  // Keyboard focus follows the current change while it is inside the list.
  useEffect(() => {
    if (!currentChange || !list.current?.contains(document.activeElement)) return;
    list.current.querySelector<HTMLElement>(`[data-change-id="${CSS.escape(currentChange)}"]`)?.focus();
  }, [currentChange]);

  const reviewable = (item: LayeredChange) => (item.layer === "pending" ? item.change.opIds.filter((id) => approvable.has(id)) : []);

  const onKeyDown = (e: KeyboardEvent) => {
    const id = (e.target as HTMLElement).dataset.changeId;
    const key = e.key.toLowerCase();
    if (key === "arrowdown" || key === "arrowup") {
      e.preventDefault();
      e.stopPropagation();
      props.onStepChange(key === "arrowdown" ? 1 : -1);
    } else if (e.key === "Enter" && id) {
      e.preventDefault();
      e.stopPropagation();
      props.onSelectChange(id);
    } else if (e.key === " " && id) {
      e.preventDefault();
      e.stopPropagation();
      const item = byId.get(id);
      if (item) props.onToggleOps(reviewable(item));
    }
  };

  return (
    <aside className="left-sidebar diff-navigator" aria-label={m.diffNavigator}>
      {props.domains.length > 1 && (
        <div className="sidebar-section">
          <div className="sidebar-title">{m.domains}</div>
          <div className="row wrap" role="group" aria-label={m.filterByDomain}>
            <button type="button" className="chip" aria-pressed={!props.domain} onClick={() => props.onDomain(undefined)}>{m.filterAll}</button>
            {props.domains.map(([name, count]) => (
              <button key={name} type="button" className="chip" aria-pressed={props.domain === name} onClick={() => props.onDomain(name)}>
                {name} · {count}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="sidebar-section">
        <div className="sidebar-title">{m.regionsHeading(regions.filter((r) => r.changeIds.length).length)}</div>
        <div className="row wrap">
          <button type="button" className="btn small" onClick={() => props.onStepRegion(-1)} aria-label={m.prevRegion}>{m.prevRegionBtn}</button>
          <button type="button" className="btn small" onClick={() => props.onStepRegion(1)} aria-label={m.nextRegion}>{m.nextRegionBtn}</button>
          <button type="button" className="btn small" onClick={() => props.onStepChange(-1)} aria-label={m.prevChange}>{m.prevChangeBtn}</button>
          <button type="button" className="btn small" onClick={() => props.onStepChange(1)} aria-label={m.nextChange}>{m.nextChangeBtn}</button>
        </div>
        <ul className="plain region-list" aria-label={m.changeRegions}>
          {regions.map((region) => (
            <li key={region.id}>
              <button
                type="button"
                className="sidebar-card"
                data-region-id={region.id}
                aria-current={currentChange && region.changeIds.includes(currentChange) ? "true" : undefined}
                onClick={() => props.onSelectRegion(region)}
              >
                <strong className="sidebar-card-title">{region.anchorTitle}</strong>
                <span className="muted small">
                  {m.regionChanges(region.domain, region.changeIds.length)}
                  {region.crossReferenceIds.length > 0 && m.crossRegion(region.crossReferenceIds.length)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-title">{m.changesHeading(order.length)}</div>
        <p className="muted small">{m.navKeysHint}</p>
        {order.length > 0 && (
          <div role="listbox" aria-label={m.changesList} aria-multiselectable="true" className="change-list" ref={list} onKeyDown={onKeyDown}>
            {regions
              .filter((region) => region.changeIds.length)
              .map((region) => (
                <div role="group" aria-label={`${region.anchorTitle} (${region.domain})`} key={region.id}>
                  <div className="change-group" aria-hidden="true">{region.anchorTitle}</div>
                  {region.changeIds.map((changeId) => {
                    const item = byId.get(changeId);
                    if (!item) return null;
                    const meta = changeMeta(item);
                    const opIds = reviewable(item);
                    const checked = opIds.length > 0 && opIds.every((id) => selectedOps.has(id));
                    const hidden = hiddenWord(visibility.get(changeId));
                    return (
                      <div
                        key={changeId}
                        role="option"
                        tabIndex={changeId === tabbable ? 0 : -1}
                        aria-selected={opIds.length ? checked : changeId === currentChange}
                        aria-current={changeId === currentChange ? "true" : undefined}
                        data-change-id={changeId}
                        data-change-type={meta.type}
                        className={`change-row tone-${meta.type.split("-")[0]} kind-${item.change.kind}${item.draft ? " draft" : ""}`}
                        onClick={() => props.onSelectChange(changeId)}
                      >
                        {opIds.length > 0 && (
                          <span
                            className="check"
                            aria-hidden="true"
                            title={m.selectForReview}
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onToggleOps(opIds);
                            }}
                          >
                            {checked ? "☑" : "☐"}
                          </span>
                        )}
                        <span className="glyph" aria-hidden="true">{meta.glyph}</span>
                        <span className="grow">
                          <span className="change-kind">{meta.label}</span> <span className="change-subject">{changeSubject(model, item)}</span>
                          <span className="change-flags">
                            <span className={item.draft ? "draft-badge" : "tag"}>{layerWord(item)}</span>
                            {visited.has(changeId) && <span className="tag">{m.visitedTag}</span>}
                            {hidden && <span className="tag">{hidden}</span>}
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))}
          </div>
        )}
      </div>

      {unlisted.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-title">{m.opsWithoutChange(unlisted.length)}</div>
          <ul className="plain" aria-label={m.opsWithoutChangeAria}>
            {unlisted.map(({ op, label }) => (
              <li key={op.id}>
                <label className="blocked-row plain-op" data-op-id={op.id}>
                  <input type="checkbox" checked={selectedOps.has(op.id)} onChange={() => props.onToggleOps([op.id])} />
                  <span className="grow">{label}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}

      {props.awaiting.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-title">{m.awaitingReview(props.awaiting.length)}</div>
          {props.awaiting.map((input) => (
            <button key={input.id} type="button" className="sidebar-nav" onClick={() => props.onOpenInput(input.id)}>
              <span className="truncate">{input.name}</span>
              {input.capture && <CaptureBadge clientName={input.capture.clientName} />}
            </button>
          ))}
        </div>
      )}

      {blocked.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-title">{m.blockedOpsHeading(blocked.length)}</div>
          <ul className="plain" aria-label={m.blockedOpsAria}>
            {blocked.map(({ op, label, blocked: reason }) => (
              <li key={op.id}>
                <button
                  type="button"
                  className="blocked-row"
                  data-op-id={op.id}
                  aria-current={props.currentOp === op.id ? "true" : undefined}
                  onClick={() => props.onSelectBlocked(op.id)}
                >
                  <span className="glyph" aria-hidden="true">{op.status === "conflict" ? "!" : "⊘"}</span>
                  <span className="grow">
                    <span className="change-kind">{op.status === "conflict" ? m.conflictWord : m.blockedWord}</span> {label}
                    <span className="muted small block">{reason}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}
