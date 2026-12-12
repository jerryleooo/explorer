import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { ExplorationNode, Source } from "../../src/domain/types";
import { SOURCE_ORIGIN_LABEL, STATUS_LABEL, NODE_TYPE_LABEL, formatClaimAttribution } from "../labels";

const KEY = (id: string) => `explorer.reader.more.${id}`;

function remembered(id: string): boolean {
  try {
    return localStorage.getItem(KEY(id)) === "1";
  } catch {
    return false;
  }
}

/**
 * One "More" section: a keyboard-operable `<details>`, closed by default, open state remembered per section (§6).
 * `reveal` is bumped by a primary action ("Add branch", "Edit frontier") to open it and move focus to its first control.
 */
export function Disclosure({ id, title, reveal = 0, children }: { id: string; title: string; reveal?: number; children: ReactNode }) {
  const [open, setOpen] = useState(() => remembered(id));
  const root = useRef<HTMLDetailsElement>(null);
  // A primary action asks for focus; it can only be given once the section is open and its body has mounted.
  const [wantsFocus, setWantsFocus] = useState(false);
  useEffect(() => {
    if (reveal === 0) return;
    setOpen(true);
    setWantsFocus(true);
  }, [reveal]);
  useEffect(() => {
    if (!wantsFocus || !open) return;
    const body = root.current?.querySelector(".reader-more-body");
    const target = body?.querySelector<HTMLElement>("[data-autofocus]") ?? body?.querySelector<HTMLElement>("input, select, textarea, button");
    if (target) target.focus();
    setWantsFocus(false);
  }, [wantsFocus, open]);
  return (
    <details
      ref={root}
      className="reader-more"
      data-section={id}
      open={open}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(next);
        try {
          localStorage.setItem(KEY(id), next ? "1" : "0");
        } catch {
          // Private mode: the state simply is not remembered.
        }
      }}
    >
      <summary>{title}</summary>
      {open && <div className="reader-more-body">{children}</div>}
    </details>
  );
}

export interface NodeReaderProps {
  node: ExplorationNode;
  source?: Source;
  onEdit: () => void;
  onAddBranch: () => void;
  onEditFrontier: () => void;
  onMarkFrontier: () => void;
  onClearFrontier: () => void;
  onFocus?: () => void;
  onCenter?: () => void;
  onExplore?: () => void;
  exploreDisabledReason?: string;
  /** Draft nodes route Accept / Reject to the proposal. */
  draftActions?: ReactNode;
  /** The "More" disclosure sections. */
  more: ReactNode;
}

/** §6 reader: what the node says first; every command is one action away, or two through "More". */
export function NodeReader(props: NodeReaderProps) {
  const { node, source, onEdit, onAddBranch, onEditFrontier, onMarkFrontier, onClearFrontier, onFocus, onCenter, onExplore, exploreDisabledReason, draftActions, more } = props;
  const anchor = node.provenance.anchor;
  const draft = node.proposalId !== null;
  return (
    <div className="inspector node-reader" data-testid="node-reader">
      <p className="reader-meta small muted">
        {NODE_TYPE_LABEL[node.type]} · {STATUS_LABEL[node.status]} · {node.domain || "General"} · {formatClaimAttribution(node.claimAttribution)}
        {draft && <span className="draft-badge"> Draft</span>}
      </p>
      <h3 className="reader-title">{node.title}</h3>
      {node.body && <p className="reader-body">{node.body}</p>}
      {node.status !== "open" && node.stopNote && <p className="small"><strong>Why it stopped:</strong> {node.stopNote}</p>}
      {node.confidence != null && <p className="small muted">Confidence {Math.round(node.confidence * 100)}%</p>}

      <section className="reader-block" aria-label="Next">
        <h4>Next</h4>
        {node.frontier ? (
          <>
            <p>{node.frontier.nextAction || <span className="muted">No next action written yet.</span>}</p>
            <div className="row">
              <button type="button" className="btn small ghost" onClick={onEditFrontier}>Edit frontier</button>
              <button type="button" className="btn small ghost" onClick={onClearFrontier}>Clear frontier</button>
            </div>
          </>
        ) : (
          <button type="button" className="btn small ghost" onClick={onMarkFrontier}>Mark as frontier</button>
        )}
      </section>

      {node.provenance.sourceId && (
        <section className="reader-block" aria-label="Evidence">
          <h4>Evidence</h4>
          <p className="small">
            {source ? source.name : "Source"}
            {source && <span className="muted"> · {SOURCE_ORIGIN_LABEL[source.origin]}</span>}
          </p>
          {anchor && <blockquote className="small">{anchor.quote}</blockquote>}
          <Link to={`/sources/${node.provenance.sourceId}${anchor ? `?lines=${anchor.lineStart}-${anchor.lineEnd}` : ""}`}>Open source →</Link>
        </section>
      )}

      <div className="row reader-actions" role="group" aria-label="Node actions">
        <button type="button" className="btn primary small" data-action="edit" onClick={onEdit}>Edit</button>
        <button type="button" className="btn small" onClick={onAddBranch}>Add branch</button>
        {onFocus && <button type="button" className="btn small ghost" onClick={onFocus}>Focus</button>}
        {onCenter && (
          <button type="button" className="btn small ghost" onClick={onCenter} title="Center on canvas">◎ Center</button>
        )}
        {onExplore && !draft && (
          <button type="button" className="btn small" onClick={onExplore} disabled={Boolean(exploreDisabledReason)} title={exploreDisabledReason ?? "Propose next-layer nodes"}>
            ✦ Explore
          </button>
        )}
      </div>
      {exploreDisabledReason && <p className="muted small">{exploreDisabledReason}</p>}
      {draftActions}
      <div className="reader-more-group" aria-label="More">
        <h4 className="reader-more-title">More</h4>
        {more}
      </div>
    </div>
  );
}
