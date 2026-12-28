import type { DiffMode, LayeredChange } from "../../src/domain/diffView";
import type { Lens } from "../../src/domain/diffVisibility";
import type { ComparisonView } from "../../src/domain/comparisonView";
import type { DiffViewState } from "../../src/domain/viewState";
import { summaryLines } from "../labels";
import { getMessages, useMessages } from "../messages";
import type { UpdateViewState } from "./useViewState";

const modes = (): Array<[DiffMode, string]> => { const m = getMessages(); return [["before", m.modeBefore], ["diff", m.modeDiff], ["after", m.modeAfter]]; };
const lenses = (): Array<[Lens, string]> => { const m = getMessages(); return [["full", m.lensFull], ["context", m.lensContext], ["changes", m.lensChanges]]; };
const layers = () => { const m = getMessages(); return [["all", m.layerAll], ["accepted", m.layerAccepted], ["pending", m.layerPending]] as const; };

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
  const m = useMessages();
  const { view, basis, changes, totals, state, update } = props;
  const { comparison } = view;
  const isInput = comparison.kind === "input";
  const selectedLayer = state.part ? "original" : state.segment ? "segment" : (state.layer ?? "all");
  const accepted = basis.layers.accepted.entries.length;
  const pending = basis.layers.pending?.entries.length ?? 0;
  const lines = summaryLines(changes);
  const hidden = totals.total - totals.visible;
  const reasons = [
    totals.offscreen ? m.nOffscreen(totals.offscreen) : "",
    totals.collapsed ? m.nCollapsed(totals.collapsed) : "",
    totals.filtered ? m.nHiddenByLens(totals.filtered) : "",
  ].filter(Boolean);

  return (
    <div className="comparison-bar">
      <div className="comparison-row">
        <strong className="comparison-label" data-testid="comparison-label">{comparison.label}</strong>
        {comparison.afterKind === "draft" && <span className="draft-badge">{m.draftNotAccepted}</span>}
        {!comparison.historyComplete && <span className="tag">{m.historyIncomplete}</span>}
        <span className="grow" />
        <label className="inline-field">
          <span>{m.compareLabel}</span>
          <select
            aria-label={m.comparison}
            value={isInput ? "input" : comparison.kind === "since-last-seen" ? "last_seen" : "revisions"}
            onChange={(e) => {
              if (e.target.value === "last_seen") update({ compare: "last_seen", from: undefined, to: undefined, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined });
              if (e.target.value === "history") props.onOpenHistory();
            }}
          >
            {isInput && <option value="input">{m.thisInput}</option>}
            <option value="last_seen">{m.sinceLastVisit2}</option>
            {comparison.kind === "revisions" && <option value="revisions">{m.selectedRevisions}</option>}
            <option value="history">{m.pickFromHistory}</option>
          </select>
        </label>
        <button type="button" className="btn small" onClick={props.onOpenHistory}>{m.history}</button>
        <button type="button" className="btn small ghost" onClick={props.onExploration}>{m.explorationView}</button>
        {props.onMarkSeen && (
          <button type="button" className="btn small primary" onClick={props.onMarkSeen}>{m.markSeenUpTo(comparison.contextSeq)}</button>
        )}
      </div>

      <div className="comparison-row">
        <Segmented label={m.modeLabel} value={state.mode ?? "diff"} options={modes()} onChange={(mode) => update({ mode })} />
        <Segmented label={m.lensLabel} value={state.lens ?? "context"} options={lenses()} onChange={(lens) => update({ lens })} />
        {isInput && (
          <>
            <Segmented
              label={m.layer}
              value={selectedLayer as "all"}
              options={layers()}
              onChange={(layer) => update({ layer, part: undefined, segment: undefined, change: undefined, op: undefined })}
            />
            <button
              type="button"
              className="btn small"
              aria-pressed={Boolean(state.part)}
              onClick={() => update({ part: state.part ? undefined : "original", segment: undefined, change: undefined, op: undefined })}
            >
              {m.originalProposal}
            </button>
            {(comparison.resultRevisionSeqs ?? []).map((seq) => (
              <button
                key={seq}
                type="button"
                className="btn small ghost"
                aria-pressed={state.segment === String(seq)}
                onClick={() => update({ segment: state.segment === String(seq) ? undefined : String(seq), part: undefined, change: undefined, op: undefined })}
              >
                {m.commitRev(seq)}
              </button>
            ))}
          </>
        )}
        <span className="grow" />
        <button type="button" className="btn small" onClick={props.onFocusChanges} disabled={totals.total === 0}>{m.focusOnChanges}</button>
        {props.onBack && (
          <button type="button" className="btn small" onClick={props.onBack} aria-keyshortcuts="B">{m.backToContextBtn}</button>
        )}
      </div>

      {/* Focusable so a keyboard can scroll the totals when they overflow. */}
      <div className="comparison-row small" tabIndex={0} role="group" aria-label={m.comparisonTotals}>
        {isInput && !state.part && !state.segment && (
          <span data-testid="layer-totals">
            {m.layerTotals(accepted, pending, basis.blockedReviewOps.length)}
          </span>
        )}
        <span data-testid="visible-totals">
          {m.visibleTotals(totals.total, totals.visible, hidden > 0 ? reasons.join(" · ") : "")}
        </span>
        <ul className="change-summary" aria-label={m.changeSummary}>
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
  const m = useMessages();
  const { view, state, update } = props;
  const { comparison } = view;
  const isInput = comparison.kind === "input";
  const other = comparison.otherRevisionSeqs ?? [];
  return (
    <>
      {(state.lens ?? "context") === "changes" && <p className="comparison-hint">{m.filteredViewHint}</p>}
      {view.coordinateTime !== "live" && (
        <p className="comparison-hint" title={m.historicalLayoutTitle}>
          {m.historicalLayout}
        </p>
      )}
      {other.length > 0 && (
        <p className="comparison-banner" role="status">
          {m.otherRevisionsBanner}{" "}
          {other.map((seq) => (
            <button key={seq} type="button" className="link" onClick={() => update({ compare: `rev:${seq - 1}..${seq}`, layer: undefined, part: undefined, segment: undefined, change: undefined, op: undefined })}>
              {m.revN(seq)}
            </button>
          ))}
        </p>
      )}
      {props.onRetarget && (
        <p className="comparison-banner" role="status">
          {m.headMoved(props.headSeq)}{" "}
          <button type="button" className="link" onClick={props.onRetarget}>{m.updateComparison}</button>
        </p>
      )}
      {props.changeCount === 0 && (
        <p className="comparison-empty" data-testid="empty-state">
          {isInput && comparison.inputStatus === "no_change"
            ? m.emptyNoChangesFromInput
            : props.blockedCount > 0
              ? m.emptyNoEffectivePending
              : isInput
                ? m.emptyNoEffectiveView
                : m.emptyNoChangesBetween}
        </p>
      )}
    </>
  );
}
