import { useState } from "react";
import { Link } from "react-router";
import { ADD_RELATED_HINT, FIRST_RUN_STEPS, TAGLINE } from "../copy";
import { useStore } from "../store";

const DISMISSED_KEY = "explorer.firstRun.dismissed";

/** Kept in this browser only; nothing about it is sent to or stored on the server. */
function useDismissed() {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY) === "1");
  return [dismissed, () => (localStorage.setItem(DISMISSED_KEY, "1"), setDismissed(true))] as const;
}

/** A0: a clean workspace. Friendly, jargon-free, with one obvious next step. */
export function EmptyState() {
  const { demo } = useStore();
  return (
    <section className="hero empty-state" data-testid="home-empty-state" aria-labelledby="empty-title">
      <h2 id="empty-title" className="hero-title">{TAGLINE.title}</h2>
      <p>{TAGLINE.lead}</p>
      <div className="row wrap">
        <Link className="btn primary" to="/map">Paste a note or AI conversation</Link>
        <span className="muted small">…or drop a Markdown or text file below.</span>
      </div>
      {!demo && (
        <p className="muted small" data-testid="sample-hint">
          Want to look around first? Run <code>pnpm demo</code> for a separate sample workspace — a made-up research trail
          that never mixes with your own map. See <code>docs/getting-started.md</code>.
        </p>
      )}
    </section>
  );
}

/** True from the first accepted map until a second source exists. The sample workspace starts with its map already in place. */
function useAwaitingSecondSource() {
  const { graph, sources, demo } = useStore();
  return Boolean(graph) && graph!.nodes.length > 0 && sources.length < (demo ? 1 : 2);
}

/** One line in the input panel after the first accepted map: what to do next. */
export function AddRelatedHint() {
  const waiting = useAwaitingSecondSource();
  if (!waiting) return null;
  return <p className="small muted convo-hint" data-testid="add-related-hint-panel">{ADD_RELATED_HINT}.</p>;
}

/** Shows the first-run steps until the second source has been added (or the reader dismisses it). */
export function FirstRunChecklist() {
  const waiting = useAwaitingSecondSource();
  const [dismissed, dismiss] = useDismissed();
  if (!waiting || dismissed) return null;
  const done = { "first-map": true, "second-source": false, review: false } as const;
  return (
    <section className="first-run" data-testid="first-run" aria-label="First steps">
      <div className="section-head">
        <h2>First steps</h2>
        <button className="link" type="button" onClick={dismiss}>Hide</button>
      </div>
      <ol className="plain first-run-steps">
        {FIRST_RUN_STEPS.map((s) => (
          <li key={s.id} className={done[s.id] ? "done" : undefined}>
            <span aria-hidden>{done[s.id] ? "✓" : "○"}</span> {s.label}
          </li>
        ))}
      </ol>
      <p className="muted small" data-testid="add-related-hint">{ADD_RELATED_HINT}.</p>
    </section>
  );
}

/** Over the map canvas while the workspace has no nodes. Points at the composer on the right. */
export function EmptyMapHint() {
  return (
    <div className="empty-map-hint" data-testid="empty-map-hint">
      <p><strong>Your map starts with one note.</strong></p>
      <p className="muted small">Paste a note or an AI conversation in the panel on the right. You review what it proposes before anything is added.</p>
    </div>
  );
}

export function DemoBanner() {
  const { demo } = useStore();
  if (!demo) return null;
  return (
    <div className="demo-banner" role="note" data-testid="demo-banner">
      <strong>Sample workspace — not your data.</strong> A made-up research trail on its own local database. Nothing here is
      merged into a real map.
    </div>
  );
}
