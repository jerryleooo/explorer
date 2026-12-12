import { formatPerspective } from "../labels";
import { useMessages } from "../messages";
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
  const m = useMessages();
  const { review, ops, selected } = props;
  const { busy, dependencies, conflict, perspective, error, retry } = review;
  const approvable = ops.filter((o) => !o.blocked).map((o) => o.op.id);
  const blocked = ops.filter((o) => o.blocked);
  const chosen = approvable.filter((id) => selected.has(id));
  const rejectable = ops.filter((o) => selected.has(o.op.id)).map((o) => o.op.id);
  const label = (id: string) => ops.find((o) => o.op.id === id)?.label ?? id;

  return (
    <div className="review-bar" role="region" aria-label={m.tabReview}>
      {dependencies && dependencies.missing.length > 0 && (
        <div className="review-alert" role="alertdialog" aria-label={m.dependenciesRequired}>
          <span>{m.alsoRequires(dependencies.missing.map(label).join("; "))}</span>
          <button type="button" className="btn small primary" disabled={busy} onClick={() => review.accept(dependencies.accept, true)}>
            {m.acceptWithDeps}
          </button>
          <button type="button" className="btn small ghost" onClick={review.dismiss}>{m.cancel}</button>
        </div>
      )}
      {perspective && perspective.pairs.length > 0 && (
        <div className="review-alert conflict" role="alertdialog" aria-label={m.differentPerspectivesTitle} data-testid="perspective-confirmation">
          <div className="stack">
            <strong>{m.differentPerspectivesNothing}</strong>
            {perspective.pairs.map((pair) => {
              const attaches = pair.opId !== undefined && ops.find((o) => o.op.id === pair.opId)?.op.op.kind === "attach_source";
              const candidate = pair.opId === undefined;
              return (
                <div key={`${pair.opId ?? ""}-${pair.fromId}-${pair.intoId}`} className="small">
                  {m.pairLine(props.nameOf(pair.fromId), formatPerspective(pair.from), props.nameOf(pair.intoId), formatPerspective(pair.into))}{" "}
                  {attaches || candidate
                    ? m.attachDifferent
                    : m.mergeBlendsMixed}
                  {pair.reason !== "unconfirmed" && (
                    <span className="muted"> {pair.reason === "chained" ? m.chainedReason : m.changedSinceLooked}</span>
                  )}
                </div>
              );
            })}
          </div>
          <button type="button" className="btn small primary" disabled={busy} onClick={review.confirmPerspective}>
            {perspective.pairs.every((pair) => pair.opId === undefined || ops.find((o) => o.op.id === pair.opId)?.op.op.kind === "attach_source")
              ? m.attachAnyway
              : m.mergeAnyway}
          </button>
          <button type="button" className="btn small ghost" onClick={review.dismiss}>{m.keepSeparate}</button>
        </div>
      )}
      {conflict?.changed && (
        <div className="review-alert conflict" role="alert">
          <span>
            <strong>{m.inputChangedSinceOpened}</strong> {m.nothingAppliedCheck}
          </span>
          <button type="button" className="btn small" onClick={review.dismiss}>{m.dismissBtn}</button>
        </div>
      )}
      {conflict && !conflict.changed && (
        <div className="review-alert conflict" role="alert">
          <span>
            <strong>{m.conflictBang}</strong>{" "}
            {conflict.items.length
              ? conflict.items
                  .map((c) => m.changedInRev(c.entityId ? props.nameOf(c.entityId) : label(c.opId), c.changedInSeq ?? null))
                  .join("; ")
              : conflict.message}
            {m.nothingWasApplied}
          </span>
          <button type="button" className="btn small primary" disabled={busy} onClick={review.refreshReview}>{m.refreshReReview}</button>
        </div>
      )}
      {error && (
        <div className="review-alert conflict" role="alert">
          <span>{error}</span>
          {retry && <button type="button" className="btn small" onClick={retry}>{m.retry}</button>}
        </div>
      )}
      <div className="review-row">
        <span data-testid="review-count">
          {m.selectedOfApprovable(chosen.length, approvable.length)}
        </span>
        {blocked.length > 0 && (
          <span className="muted small truncate" title={blocked.map((o) => o.label).join("; ")}>
            {m.acceptAllLeaves(blocked.length, blocked.map((o) => o.label).join("; "))}
          </span>
        )}
        <span className="grow" />
        {props.onShowPending && <button type="button" className="btn small ghost" onClick={props.onShowPending}>{m.showPending}</button>}
        <button type="button" className="btn small primary" disabled={busy || chosen.length === 0} onClick={() => review.accept(chosen)}>{m.acceptSelectedBtn}</button>
        <button type="button" className="btn small" disabled={busy || approvable.length === 0} onClick={() => review.accept(approvable)}>{m.acceptAll}</button>
        <button type="button" className="btn small" disabled={busy || rejectable.length === 0} onClick={() => review.reject(rejectable)}>{m.rejectSelectedBtn}</button>
        <button type="button" className="btn small danger ghost" disabled={busy} onClick={review.discard}>{m.discardInput}</button>
      </div>
    </div>
  );
}
