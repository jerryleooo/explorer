import { formatPerspective } from "../../src/domain/attribution";
import type { ReviewOp } from "./format";
import type { Review } from "./useReview";

/** Explicit Accept / Reject / Discard. Nothing here runs without a click. */
export function ReviewBar(props: {
  review: Review;
  ops: ReviewOp[];
  selected: Set<string>;
  onShowPending: (() => void) | null;
  nameOf: (entityId: string) => string;
}) {
  const { review, ops, selected } = props;
  const { busy, dependencies, conflict, perspective, error, retry } = review;
  const approvable = ops.filter((o) => !o.blocked).map((o) => o.op.id);
  const blocked = ops.filter((o) => o.blocked);
  const chosen = approvable.filter((id) => selected.has(id));
  const rejectable = ops.filter((o) => selected.has(o.op.id)).map((o) => o.op.id);
  const label = (id: string) => ops.find((o) => o.op.id === id)?.label ?? id;

  return (
    <div className="review-bar" role="region" aria-label="Review">
      {dependencies && dependencies.missing.length > 0 && (
        <div className="review-alert" role="alertdialog" aria-label="Dependencies required">
          <span>Also requires: {dependencies.missing.map(label).join("; ")}</span>
          <button type="button" className="btn small primary" disabled={busy} onClick={() => review.accept(dependencies.accept, true)}>
            Accept with dependencies
          </button>
          <button type="button" className="btn small ghost" onClick={review.dismiss}>Cancel</button>
        </div>
      )}
      {perspective && perspective.pairs.length > 0 && (
        <div className="review-alert conflict" role="alertdialog" aria-label="Different perspectives" data-testid="perspective-confirmation">
          <div className="stack">
            <strong>Different perspectives. Nothing was applied.</strong>
            {perspective.pairs.map((pair) => {
              const attaches = pair.opId !== undefined && ops.find((o) => o.op.id === pair.opId)?.op.op.kind === "attach_source";
              const candidate = pair.opId === undefined;
              return (
                <div key={`${pair.opId ?? ""}-${pair.fromId}-${pair.intoId}`} className="small">
                  {props.nameOf(pair.fromId)} ({formatPerspective(pair.from)}) with {props.nameOf(pair.intoId)} ({formatPerspective(pair.into)}).{" "}
                  {attaches || candidate
                    ? "It will be attached as evidence with a different perspective; the existing node's perspective is unchanged."
                    : "Merging blends them into Mixed; both originals stay in history."}
                  {pair.reason !== "unconfirmed" && (
                    <span className="muted"> {pair.reason === "chained" ? "An earlier step in this selection changed it." : "It changed since you looked."}</span>
                  )}
                </div>
              );
            })}
          </div>
          <button type="button" className="btn small primary" disabled={busy} onClick={review.confirmPerspective}>
            {perspective.pairs.every((pair) => pair.opId === undefined || ops.find((o) => o.op.id === pair.opId)?.op.op.kind === "attach_source")
              ? "Attach anyway"
              : "Merge anyway (result: Mixed)"}
          </button>
          <button type="button" className="btn small ghost" onClick={review.dismiss}>Keep separate</button>
        </div>
      )}
      {conflict?.changed && (
        <div className="review-alert conflict" role="alert">
          <span>
            <strong>! This input changed since you opened it.</strong> Nothing was applied. Check the current version, then decide again.
          </span>
          <button type="button" className="btn small" onClick={review.dismiss}>Dismiss</button>
        </div>
      )}
      {conflict && !conflict.changed && (
        <div className="review-alert conflict" role="alert">
          <span>
            <strong>! Conflict.</strong>{" "}
            {conflict.items.length
              ? conflict.items
                  .map((c) => `${c.entityId ? props.nameOf(c.entityId) : label(c.opId)}${c.changedInSeq != null ? ` changed in rev ${c.changedInSeq}` : ""}`)
                  .join("; ")
              : conflict.message}
            . Nothing was applied.
          </span>
          <button type="button" className="btn small primary" disabled={busy} onClick={review.refreshReview}>Refresh & re-review</button>
        </div>
      )}
      {error && (
        <div className="review-alert conflict" role="alert">
          <span>{error}</span>
          {retry && <button type="button" className="btn small" onClick={retry}>Retry</button>}
        </div>
      )}
      <div className="review-row">
        <span data-testid="review-count">
          {chosen.length} selected of {approvable.length} approvable {approvable.length === 1 ? "operation" : "operations"}
        </span>
        {blocked.length > 0 && (
          <span className="muted small truncate" title={blocked.map((o) => o.label).join("; ")}>
            Accept all leaves {blocked.length} blocked: {blocked.map((o) => o.label).join("; ")}
          </span>
        )}
        <span className="grow" />
        {props.onShowPending && <button type="button" className="btn small ghost" onClick={props.onShowPending}>Show pending</button>}
        <button type="button" className="btn small primary" disabled={busy || chosen.length === 0} onClick={() => review.accept(chosen)}>Accept selected</button>
        <button type="button" className="btn small" disabled={busy || approvable.length === 0} onClick={() => review.accept(approvable)}>Accept all</button>
        <button type="button" className="btn small" disabled={busy || rejectable.length === 0} onClick={() => review.reject(rejectable)}>Reject selected</button>
        <button type="button" className="btn small danger ghost" disabled={busy} onClick={review.discard}>Discard input</button>
      </div>
    </div>
  );
}
