import { useCallback, useEffect, useState } from "react";
import type { GraphRevision } from "../../src/domain/types";
import { api } from "../api";
import { relativeTime } from "../labels";

const PAGE = 50;

export function revisionCounts(revision: GraphRevision): string {
  const s = revision.summary;
  const parts = [
    [s.nodesAdded + s.edgesAdded, "+"],
    [s.nodesChanged + s.edgesChanged, "Δ"],
    [s.nodesRemoved + s.edgesRemoved, "−"],
    [s.nodesMerged, "⇢"],
    [s.frontierOpened + s.frontierReopened + s.frontierResolved + s.frontierChanged, "◎"],
    [s.sourcesAttached, "❝"],
  ] as const;
  return parts.filter(([n]) => n > 0).map(([n, glyph]) => `${glyph}${n}`).join(" · ") || "no counted changes";
}

/** Pick one revision to see its own change, or two to compare them. Reads only. */
export function HistoryPanel({ onCompare, onClose }: { onCompare: (from: number, to: number) => void; onClose: () => void }) {
  const [revisions, setRevisions] = useState<GraphRevision[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number[]>([]);

  const load = useCallback((beforeSeq?: number) => {
    api.graphRevisions(beforeSeq).then(
      (page) => {
        setRevisions((current) => (beforeSeq === undefined ? page : [...current, ...page]));
        setMore(page.length === PAGE);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(() => load(), [load]);

  const toggle = (seq: number) => setPicked((p) => (p.includes(seq) ? p.filter((s) => s !== seq) : [...p.slice(-1), seq]));
  const [low, high] = [...picked].sort((a, b) => a - b);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide history-panel" role="dialog" aria-modal="true" aria-label="Revision history" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h3 className="grow">Revision history</h3>
          <button type="button" className="btn ghost small" onClick={onClose} aria-label="Close history">×</button>
        </div>
        {error && <p role="alert">{error}</p>}
        <ol className="plain history-list">
          {revisions.map((r) => (
            <li key={r.id} data-seq={r.seq}>
              <label className="grow">
                <input type="checkbox" checked={picked.includes(r.seq)} onChange={() => toggle(r.seq)} />
                <span>
                  <strong>rev {r.seq}</strong> · {r.kind} · {r.actorType} · {relativeTime(r.createdAt)}
                  <span className="muted small block">
                    {r.label ? `${r.label} · ` : ""}
                    {revisionCounts(r)}
                    {!r.historyComplete && " · migrated baseline"}
                  </span>
                </span>
              </label>
              {r.parentSeq != null && (
                <button type="button" className="btn small ghost" onClick={() => onCompare(r.parentSeq!, r.seq)}>This revision</button>
              )}
            </li>
          ))}
        </ol>
        {more && (
          <button type="button" className="btn small ghost" onClick={() => load(revisions.at(-1)!.seq)}>Load older</button>
        )}
        <div className="row">
          <span className="muted small grow">{picked.length < 2 ? "Tick two revisions to compare them." : `rev ${low} → rev ${high}`}</span>
          <button type="button" className="btn small primary" disabled={picked.length < 2} onClick={() => onCompare(low!, high!)}>Compare</button>
        </div>
      </div>
    </div>
  );
}
