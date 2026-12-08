import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import type { ComparisonView } from "../../src/domain/comparisonView";
import { parseViewState } from "../../src/domain/viewState";
import { api } from "../api";

/** Read-only change list for the diff workspace. Writes stay on the #6 decision endpoints. */
export function DiffPanel() {
  const [params, setParams] = useSearchParams();
  const state = parseViewState(params.toString());
  const [view, setView] = useState<ComparisonView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.view !== "diff" || !state.compare) return;
    const query = new URLSearchParams({ compare: state.compare });
    if (state.layer) query.set("layer", state.layer);
    if (state.part) query.set("part", state.part);
    if (state.segment) query.set("segment", state.segment);
    let cancelled = false;
    api.comparisonView(query.toString()).then(
      (next) => {
        if (!cancelled) setView("available" in next ? null : next);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "comparison failed");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [state.view, state.compare, state.layer, state.part, state.segment]);

  if (state.view !== "diff" || !state.compare) return null;
  const entries = [
    ...(view?.layers.accepted.entries ?? []),
    ...(view?.layers.pending?.entries ?? []),
    ...(view?.layers.original?.entries ?? []),
  ];
  return (
    <aside className="diff-panel" aria-label="Changes">
      <p>{view?.comparison.label ?? "Loading comparison"}</p>
      {error ? <p>{error}</p> : null}
      {view && entries.length === 0 ? <p>No knowledge changes from this input</p> : null}
      <ul>
        {entries.map((entry) => (
          <li key={entry.changeId}>
            <button
              type="button"
              onClick={() => {
                const next = new URLSearchParams(params);
                next.set("change", entry.changeId);
                next.set("sel", `${entry.entityType}:${entry.entityId}`);
                setParams(next, { replace: true });
              }}
            >
              {entry.kind} {entry.entityType} {entry.entityId}
            </button>
          </li>
        ))}
      </ul>
      {(view?.blockedReviewOps.length ?? 0) > 0 ? (
        <ul aria-label="Blocked review operations">
          {view?.blockedReviewOps.map((op) => (
            <li key={op.opId}>Blocked {op.opId}: {op.reason}</li>
          ))}
        </ul>
      ) : null}
    </aside>
  );
}
