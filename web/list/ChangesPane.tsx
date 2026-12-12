import type { ProjectionChange, ProjectionResponse } from "../../src/projection/contract";
import { showValue } from "../diff/format";
import { EDGE_TYPE_LABEL } from "../labels";
import { getMessages, useMessages } from "../messages";
import type { Paged } from "./useProjection";

const KINDS = ["added", "changed", "removed", "merged"] as const;
const GLYPH: Record<string, string> = { added: "＋", changed: "±", removed: "−", merged: "⇢" };

function subject(change: ProjectionChange): string {
  const m = getMessages();
  const side = change.after ?? change.before;
  if (!side) return change.entityId;
  if (side.kind === "edge") return `${side.sourceTitle ?? "?"} — ${side.type ? EDGE_TYPE_LABEL[side.type as keyof typeof EDGE_TYPE_LABEL] : m.link} → ${side.targetTitle ?? "?"}`;
  if (side.kind === "anchor") return m.evidenceFor(side.nodeId ?? "");
  return side.title ?? side.id;
}

export interface ChangesPaneProps {
  page: Paged<ProjectionChange> | undefined;
  totals: ProjectionResponse["totals"]["changes"] | undefined;
  kinds: readonly string[];
  onKinds: (kinds: string[]) => void;
  selectedChange: string | undefined;
  onOpen: (change: ProjectionChange) => void;
  onMore: () => void;
  unavailable?: string;
}

/** The change list of the active comparison: authoritative totals, filters, and the same entries the map shows. */
export function ChangesPane(props: ChangesPaneProps) {
  const { page, totals, kinds, selectedChange } = props;
  const m = useMessages();
  const kindLabel: Record<string, string> = { added: m.changeKindAdded, changed: m.changeKindChanged, removed: m.changeKindRemoved, merged: m.changeKindMerged };
  if (props.unavailable) return <p className="muted" role="status">{m.historyUnavailable(props.unavailable)}</p>;
  const toggle = (kind: string) => props.onKinds(kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind]);
  return (
    <section aria-label={m.tabChanges} className="clist-changes">
      <div className="row wrap" role="group" aria-label={m.filterChanges}>
        {KINDS.map((kind) => (
          <button key={kind} type="button" className="chip" aria-pressed={kinds.includes(kind)} onClick={() => toggle(kind)}>
            {GLYPH[kind]} {kindLabel[kind]}
          </button>
        ))}
      </div>
      {totals && (
        <p className="muted small" data-testid="change-totals">
          {m.changeTotals(kinds.length ? `${totals.filteredCount} / ${totals.count}` : String(totals.count), totals.count)}
        </p>
      )}
      {!page || (page.loading && page.items.length === 0) ? <p className="muted">{m.loading}</p> : null}
      {page && !page.loading && page.items.length === 0 && <p className="muted" data-testid="no-changes">{m.noChangesInComparison}</p>}
      <ul className="clist-change-list">
        {page?.items.map((change) => {
          const open = selectedChange === change.changeId;
          return (
            <li key={change.changeId} className={open ? "open" : undefined}>
              <button type="button" className="clist-change" aria-expanded={open} data-testid={`change-${change.changeId}`} onClick={() => props.onOpen(change)}>
                <span aria-hidden>{GLYPH[change.kind]}</span>
                <span className="clist-title">{subject(change)}</span>
                <span className={`clist-badge${change.draft ? " state-draft" : ""}`}>{change.draft ? m.draftBadge : m.acceptedBadge}</span>
                <span className="muted small">{change.entityType} {kindLabel[change.kind] ?? change.kind}</span>
              </button>
              {open && (
                <div className="clist-change-detail">
                  {change.fields.length > 0 && (
                    <ul className="field-diffs">
                      {change.fields.map((f) => (
                        <li key={f.field}>
                          <span className="field-name">{f.field}</span> <del>{showValue(f.before)}</del> → <ins>{showValue(f.after)}</ins>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(change.after ?? change.before)?.quote && <blockquote>{(change.after ?? change.before)!.quote}</blockquote>}
                  {change.opIds.length > 0 && <p className="muted small">{m.operations} {change.opIds.map((id) => <code key={id}>{id}</code>)}</p>}
                  {change.mergedInto && <p className="muted small">{m.mergedInto(change.mergedInto)}</p>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {page?.next && (
        <button type="button" className="btn small" disabled={page.loading} onClick={props.onMore}>
          {page.loading ? m.loadingMore : m.loadMoreChanges}
        </button>
      )}
    </section>
  );
}
