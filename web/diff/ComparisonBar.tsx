import { summaryLines, type DiffMode, type LayeredChange } from "../../src/domain/diffView";
import type { Lens } from "../../src/domain/diffVisibility";
import type { ComparisonView } from "../../src/domain/comparisonView";
import type { DiffViewState } from "../../src/domain/viewState";
import type { UpdateViewState } from "./useViewState";

const MODES: Array<[DiffMode, string]> = [["before", "Before"], ["diff", "Diff"], ["after", "After"]];
const LENSES: Array<[Lens, string]> = [["full", "Full Map"], ["context", "Changes + Context"], ["changes", "Changes Only"]];
const LAYERS = [["all", "All"], ["accepted", "Accepted"], ["pending", "Pending"]] as const;

function Segmented<T extends string>(props: { label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="group" aria-label={props.label}>
      {props.options.map(([value, text]) => (
        <button key={value} type="button" aria-pressed={props.value === value} onClick={() => props.onChange(value)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export interface VisibleTotals {
  total: number;
  visible: number;
  offscreen: number;
  collapsed: number;
  filtered: number;
}

export function ComparisonBar(props: {
  view: ComparisonView;
  basis: ComparisonView;
  changes: LayeredChange[];
  totals: VisibleTotals;
  state: DiffViewState;
  update: UpdateViewState;
  onFocusChanges: () => void;
  onBack: (() => void) | null;
  onOpenHistory: () => void;
  onMarkSeen: (() => void) | null;
  onExploration: () => void;
}) {
  const { view, basis, changes, totals, state, update } = props;
  const { comparison } = view;
  const isInput = comparison.kind === "input";
  const selectedLayer = state.part ? "original" : state.segment ? "segment" : (state.layer ?? "all");
  const accepted = basis.layers.accepted.entries.length;
  const pending = basis.layers.pending?.entries.length ?? 0;
  const lines = summaryLines(changes);
  const hidden = totals.total - totals.visible;
  const reasons = [
    totals.offscreen ? `${totals.offscreen} offscreen` : "",
    totals.collapsed ? `${totals.collapsed} collapsed` : "",
    totals.filtered ? `${totals.filtered} hidden by lens or mode` : "",
  ].filter(Boolean);

  return (
    <div className="comparison-bar">
      <div className="comparison-row">
        <strong className="comparison-label" data-testid="comparison-label">{comparison.label}</strong>
        {comparison.afterKind === "draft" && <span className="draft-badge">Draft · not accepted</span>}
        {!comparison.historyComplete && <span className="tag">History incomplete (migrated baseline)</span>}
        <span className="grow" />
        <label className="inline-field">
          <span>Compare</span>
          <select
            aria-label="Comparison"
            value={isInput ? "input" : comparison.kind === "since-last-seen" ? "last_seen" : "revisions"}
            onChange={(e) => {
              if (e.target.value === "last_seen") update({ compare: "last_seen", from: undefined, to: undefined, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined });
              if (e.target.value === "history") props.onOpenHistory();
            }}
          >
            {isInput && <option value="input">This input</option>}
            <option value="last_seen">Since last visit</option>
            {comparison.kind === "revisions" && <option value="revisions">Selected revisions</option>}
            <option value="history">Pick from history…</option>
          </select>
        </label>
        <button type="button" className="btn small" onClick={props.onOpenHistory}>History</button>
        <button type="button" className="btn small ghost" onClick={props.onExploration}>Exploration view</button>
        {props.onMarkSeen && (
          <button type="button" className="btn small primary" onClick={props.onMarkSeen}>Mark as seen up to rev {comparison.contextSeq}</button>
        )}
      </div>

      <div className="comparison-row">
        <Segmented label="Mode" value={state.mode ?? "diff"} options={MODES} onChange={(mode) => update({ mode })} />
        <Segmented label="Lens" value={state.lens ?? "context"} options={LENSES} onChange={(lens) => update({ lens })} />
        {isInput && (
          <>
            <Segmented
              label="Layer"
              value={selectedLayer as "all"}
              options={LAYERS}
              onChange={(layer) => update({ layer, part: undefined, segment: undefined, change: undefined, op: undefined })}
            />
            <button
              type="button"
              className="btn small"
              aria-pressed={Boolean(state.part)}
              onClick={() => update({ part: state.part ? undefined : "original", segment: undefined, change: undefined, op: undefined })}
            >
              Original proposal
            </button>
            {(comparison.resultRevisionSeqs ?? []).map((seq) => (
              <button
                key={seq}
                type="button"
                className="btn small ghost"
                aria-pressed={state.segment === String(seq)}
                onClick={() => update({ segment: state.segment === String(seq) ? undefined : String(seq), part: undefined, change: undefined, op: undefined })}
              >
                Commit rev {seq}
              </button>
            ))}
          </>
        )}
        <span className="grow" />
        <button type="button" className="btn small" onClick={props.onFocusChanges} disabled={totals.total === 0}>Focus on changes</button>
        {props.onBack && (
          <button type="button" className="btn small" onClick={props.onBack} aria-keyshortcuts="B">← Back to context</button>
        )}
      </div>

      {/* Focusable so a keyboard can scroll the totals when they overflow. */}
      <div className="comparison-row small" tabIndex={0} role="group" aria-label="Comparison totals">
        {isInput && !state.part && !state.segment && (
          <span data-testid="layer-totals">
            Accepted changes {accepted} · Effective pending changes {pending} · Blocked operations {basis.blockedReviewOps.length}
          </span>
        )}
        <span data-testid="visible-totals">
          {totals.total} {totals.total === 1 ? "change" : "changes"} · {totals.visible} shown
          {hidden > 0 && ` · ${reasons.join(" · ")}`}
        </span>
        <ul className="change-summary" aria-label="Change summary">
          {lines.map((line) => (
            <li key={line.type}>{line.text}</li>
          ))}
        </ul>
      </div>

    </div>
  );
}

/** Standing explanations, drawn over the canvas so they never move it. */
export function ComparisonNotices(props: {
  view: ComparisonView;
  blockedCount: number;
  changeCount: number;
  state: DiffViewState;
  update: UpdateViewState;
  onRetarget: (() => void) | null;
  headSeq: number;
}) {
  const { view, state, update } = props;
  const { comparison } = view;
  const isInput = comparison.kind === "input";
  const other = comparison.otherRevisionSeqs ?? [];
  return (
    <>
      {(state.lens ?? "context") === "changes" && <p className="comparison-hint">Filtered view — unchanged knowledge hidden, not deleted.</p>}
      {view.coordinateTime !== "live" && (
        <p className="comparison-hint" title="Layout as of each entity's last recorded knowledge change at or before this revision.">
          Historical layout — open the live map to arrange.
        </p>
      )}
      {other.length > 0 && (
        <p className="comparison-banner" role="status">
          Revisions from other inputs or edits are part of this canvas but not of this input’s changes:{" "}
          {other.map((seq) => (
            <button key={seq} type="button" className="link" onClick={() => update({ compare: `rev:${seq - 1}..${seq}`, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined })}>
              rev {seq}
            </button>
          ))}
        </p>
      )}
      {props.onRetarget && (
        <p className="comparison-banner" role="status">
          Head moved to rev {props.headSeq}.{" "}
          <button type="button" className="link" onClick={props.onRetarget}>Update comparison</button>
        </p>
      )}
      {props.changeCount === 0 && (
        <p className="comparison-empty" data-testid="empty-state">
          {isInput && comparison.inputStatus === "no_change"
            ? "No knowledge changes from this input"
            : props.blockedCount > 0
              ? "No effective pending changes"
              : isInput
                ? "No effective changes in this view"
                : "No changes between these revisions"}
        </p>
      )}
    </>
  );
}
