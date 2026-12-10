import { useMemo, useState } from "react";
import type { PatchOperation } from "../../src/domain/types";
import type { ProjectionReview } from "../../src/projection/contract";
import { useReview } from "../diff/useReview";

export interface ReviewPanelProps {
  review: ProjectionReview;
  /** Reloads every read of the page; called after any decision or refusal. */
  onDone: (message: string) => Promise<void> | void;
  onOpenEntity: (id: string) => void;
  selectedOp?: string;
  onSelectOp: (id: string | undefined) => void;
}

/**
 * The Compact List's own review panel (§8.4): pending operation IDs and dependencies, an explicit accept/reject of
 * the selection, and a reload from the API after every attempt. Decisions go through the same `useReview` commands
 * as the map, bound to the review version this panel was read at.
 */
export function ReviewPanel({ review, onDone, onOpenEntity, selectedOp, onSelectOp }: ReviewPanelProps) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const ops = useMemo(() => review.ops.map((op) => ({ op: { id: op.id, dependsOn: op.dependsOn } as PatchOperation, label: op.label, blocked: op.blocked })), [review.ops]);
  const { busy, dependencies, conflict, error, retry, accept, reject, refreshReview, dismiss } = useReview(
    { proposalId: review.proposalId, version: review.reviewSeq },
    ops,
    async (message) => {
      setPicked(new Set());
      await onDone(message);
    },
  );
  const chosen = review.ops.filter((op) => picked.has(op.id)).map((op) => op.id);
  const toggle = (id: string) =>
    setPicked((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const open = review.status === "open";

  return (
    <section aria-label="Review" className="clist-review" data-testid="review-panel" data-review-seq={review.reviewSeq}>
      <p className="muted small">
        Input <code>{review.proposalId}</code> · {review.status} · review version {review.reviewSeq} · head rev {review.headSeq}
      </p>
      {review.ops.length === 0 && <p className="muted" data-testid="no-pending-ops">No pending operations.</p>}
      <ul className="clist-ops">
        {review.ops.map((op) => (
          <li key={op.id} className={`${op.blocked ? "blocked " : ""}${selectedOp === op.id ? "selected" : ""}`} data-testid={`op-${op.id}`}>
            <label className="row">
              <input type="checkbox" checked={picked.has(op.id)} disabled={busy || !open} onChange={() => toggle(op.id)} aria-label={`Select ${op.label}`} />
              <button
                type="button"
                className="linklike grow"
                onClick={() => {
                  onSelectOp(op.id);
                  if (op.entityId) onOpenEntity(op.entityId);
                }}
              >
                {op.label}
              </button>
            </label>
            <div className="muted small">
              <code>{op.id}</code> · {op.status}
              {op.dependsOn.length > 0 && (
                <>
                  {" "}· needs {op.dependsOn.map((dep) => <code key={dep}>{dep}</code>)}
                </>
              )}
            </div>
            {op.blocked && <div className="small danger-text">Blocked: {op.blocked}</div>}
          </li>
        ))}
      </ul>
      {open && review.ops.length > 0 && (
        <div className="row wrap">
          <button type="button" className="btn primary small" disabled={busy || chosen.length === 0} onClick={() => accept(chosen)}>
            Accept selected ({chosen.length})
          </button>
          <button type="button" className="btn small" disabled={busy || chosen.length === 0} onClick={() => reject(chosen)}>
            Reject selected
          </button>
          <button type="button" className="btn ghost small" disabled={busy} onClick={refreshReview}>
            Refresh onto head
          </button>
        </div>
      )}
      {dependencies && (
        <div className="notice" role="alert" data-testid="dependency-prompt">
          <span>
            Also needs {dependencies.missing.map((id) => <code key={id}>{id}</code>)}.
          </span>
          <button type="button" className="btn small" onClick={() => accept(dependencies.accept, true)}>
            Accept with prerequisites
          </button>
          <button type="button" className="btn ghost small" onClick={dismiss}>
            Cancel
          </button>
        </div>
      )}
      {conflict && (
        <div className="notice" role="alert" data-testid="review-conflict">
          <span>
            {conflict.changed ? "This input was reviewed elsewhere." : conflict.message} Nothing was applied; the list reloaded from the server — review again.
            {conflict.items.map((item) => (
              <span key={item.opId} className="small"> · <code>{item.opId}</code>: {item.reason}</span>
            ))}
          </span>
          <button type="button" className="btn ghost small" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      )}
      {error && (
        <div className="notice" role="alert" data-testid="review-error">
          <span>{error}</span>
          {retry && <button type="button" className="btn small" onClick={retry}>Retry</button>}
          <button type="button" className="btn ghost small" onClick={dismiss}>Dismiss</button>
        </div>
      )}
    </section>
  );
}
