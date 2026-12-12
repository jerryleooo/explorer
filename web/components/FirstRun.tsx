import { useState } from "react";
import { Link } from "react-router";
import { FIRST_RUN_STEP_IDS, TAGLINE_VARIANT } from "../copy";
import { useMessages } from "../messages";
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
  const m = useMessages();
  const [cmdBefore = "", rest = ""] = m.sampleHint.split("{cmd}");
  const [docBetween = "", docAfter = ""] = rest.split("{doc}");
  return (
    <section className="hero empty-state" data-testid="home-empty-state" aria-labelledby="empty-title">
      <h2 id="empty-title" className="hero-title">{TAGLINE_VARIANT === "mindmap" ? m.taglineTitleMindmap : m.taglineTitle}</h2>
      <p>{m.taglineLead}</p>
      <div className="row wrap">
        <Link className="btn primary" to="/map">{m.pasteCta}</Link>
        <span className="muted small">{m.orDropFile}</span>
      </div>
      {!demo && (
        <p className="muted small" data-testid="sample-hint">
          {cmdBefore}<code>pnpm demo</code>{docBetween}<code>docs/getting-started.md</code>{docAfter}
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
  const m = useMessages();
  if (!waiting) return null;
  return <p className="small muted convo-hint" data-testid="add-related-hint-panel">{m.addRelatedHint}.</p>;
}

/** Shows the first-run steps until the second source has been added (or the reader dismisses it). */
export function FirstRunChecklist() {
  const waiting = useAwaitingSecondSource();
  const [dismissed, dismiss] = useDismissed();
  const m = useMessages();
  if (!waiting || dismissed) return null;
  const stepLabel = { "first-map": m.stepFirstMap, "second-source": m.stepSecondSource, review: m.stepReview };
  const done = { "first-map": true, "second-source": false, review: false } as const;
  return (
    <section className="first-run" data-testid="first-run" aria-label={m.firstSteps}>
      <div className="section-head">
        <h2>{m.firstSteps}</h2>
        <button className="link" type="button" onClick={dismiss}>{m.hide}</button>
      </div>
      <ol className="plain first-run-steps">
        {FIRST_RUN_STEP_IDS.map((id) => (
          <li key={id} className={done[id] ? "done" : undefined}>
            <span aria-hidden>{done[id] ? "✓" : "○"}</span> {stepLabel[id]}
          </li>
        ))}
      </ol>
      <p className="muted small" data-testid="add-related-hint">{m.addRelatedHint}.</p>
    </section>
  );
}

/** Over the map canvas while the workspace has no nodes. Points at the composer on the right. */
export function EmptyMapHint() {
  const m = useMessages();
  return (
    <div className="empty-map-hint" data-testid="empty-map-hint">
      <p><strong>{m.emptyMapTitle}</strong></p>
      <p className="muted small">{m.emptyMapBody}</p>
    </div>
  );
}

export function DemoBanner() {
  const { demo } = useStore();
  const m = useMessages();
  if (!demo) return null;
  return (
    <div className="demo-banner" role="note" data-testid="demo-banner">
      <strong>{m.demoBannerLead}</strong> {m.demoBannerBody}
    </div>
  );
}
