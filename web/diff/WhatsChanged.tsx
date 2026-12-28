import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import type { ComparisonView } from "../../src/domain/comparisonView";
import { changeTypeOf, viewChanges } from "../../src/domain/diffView";
import { api } from "../api";
import { summaryLines } from "../labels";
import { useMessages } from "../messages";
import { useStore } from "../store";

export const LAST_SEEN_PATH = "/map?view=diff&compare=last_seen";

/** The unacknowledged interval. Loading it never moves the cursor. */
export function useWhatsChanged() {
  const { graph } = useStore();
  const [view, setView] = useState<ComparisonView | null>(null);
  const load = useCallback(() => {
    api.comparisonView("compare=last_seen").then(
      (result) => setView("available" in result || viewChanges(result).length === 0 ? null : result),
      () => setView(null),
    );
  }, []);
  // The graph object changes after every write, which is when the head can move.
  useEffect(() => load(), [load, graph]);
  return { view, reload: load };
}

export function markSeen(revisionSeq: number): Promise<unknown> {
  return api.ackLastSeen(revisionSeq);
}

function summaryOf(view: ComparisonView) {
  const changes = viewChanges(view);
  const frontiers = changes.filter((c) => changeTypeOf(c.change).startsWith("frontier-")).slice(0, 3);
  const titles = new Map([...view.before.nodes, ...view.after.nodes].map((n) => [n.id, n.title]));
  const range = `rev ${view.comparison.beforeSeq} → ${view.comparison.contextSeq}`;
  return { lines: summaryLines(changes), frontiers, titles, range };
}

export function WhatsChangedCard() {
  const { proposals, setNotice } = useStore();
  const m = useMessages();
  const { view, reload } = useWhatsChanged();
  const awaiting = proposals.length;
  if (!view) return null;
  const { lines, frontiers, titles, range } = summaryOf(view);
  return (
    <section aria-label={m.whatsChanged}>
      <h2>{m.whatsChanged}</h2>
      <article className="hero whats-changed" data-testid="whats-changed">
        <p className="muted">{m.sinceYouLastLooked(range)}</p>
        <ul className="change-summary">
          {lines.map((line) => <li key={line.type}>{line.text}</li>)}
        </ul>
        {frontiers.length > 0 && (
          <ul className="plain">
            {frontiers.map(({ change }) => (
              <li key={change.changeId}>
                ◎ {changeTypeOf(change).slice("frontier-".length)}: {titles.get(change.entityId) ?? change.entityId}{" "}
                <Link to={`/graph/${change.entityId}`}>{m.continueArrow}</Link>
              </li>
            ))}
          </ul>
        )}
        <div className="row wrap">
          <Link className="btn primary" to={LAST_SEEN_PATH}>{m.review}</Link>
          <button
            type="button"
            className="btn"
            onClick={() => void markSeen(view.comparison.contextSeq).then(reload, (e: Error) => setNotice(e.message))}
          >
            {m.markAsSeen}
          </button>
          {awaiting > 0 && (
            <Link to={`/proposals/${proposals[0]!.id}`}>
              {m.inputsAwaiting(awaiting)}
            </Link>
          )}
        </div>
      </article>
    </section>
  );
}

const dismissedKey = "explorer.chip.dismissed";

/** Compact map reminder. Dismissing hides the chip; it is not an acknowledgement. */
export function WhatsChangedChip({ onOpen }: { onOpen: (path: string) => void }) {
  const { proposals, setNotice } = useStore();
  const m = useMessages();
  const { view, reload } = useWhatsChanged();
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(dismissedKey));
  if (!view) return null;
  const { lines, range } = summaryOf(view);
  const key = String(view.comparison.contextSeq);
  if (dismissed === key) return null;
  return (
    <div className="whats-changed-chip" data-testid="whats-changed-chip">
      <span>{m.sinceLastSeenChip(range, lines.map((l) => l.text).join(", "))}</span>
      <button type="button" className="btn small primary" onClick={() => onOpen(LAST_SEEN_PATH)}>{m.review}</button>
      <button type="button" className="btn small" onClick={() => void markSeen(view.comparison.contextSeq).then(reload, (e: Error) => setNotice(e.message))}>
        {m.markAsSeen}
      </button>
      {proposals.length > 0 && (
        <button type="button" className="link" onClick={() => onOpen(`/map?view=diff&compare=input:${proposals[0]!.id}`)}>
          {m.inputsAwaiting(proposals.length)}
        </button>
      )}
      <button
        type="button"
        className="btn small ghost"
        aria-label={m.dismissAria}
        onClick={() => {
          sessionStorage.setItem(dismissedKey, key);
          setDismissed(key);
        }}
      >
        ×
      </button>
    </div>
  );
}
