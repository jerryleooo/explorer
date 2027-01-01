import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { ExplorationNode, Source } from "../../src/domain/types";
import { useMessages } from "../messages";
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
    // A close that is still waiting for its toggle event leaves React's `open` already true, so setOpen(true) would do nothing;
    // reopen the element itself, and the late event then reads `open === true`.
    if (root.current) root.current.open = true;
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
  /** Add a document that expands into nodes under this one. */
  onAddDocument?: () => void;
  /** Focus mode only: fold this node's branch (the HUD's old Collapse). */
  onCollapse?: () => void;
  /** An Explore run is in flight: the button is disabled so it cannot be sent twice. */
  exploreBusy?: boolean;
  exploreDisabledReason?: string;
  /** Draft nodes route Accept / Reject to the proposal. */
  draftActions?: ReactNode;
  /** The "More" disclosure sections. */
  more: ReactNode;
}

/** §6 reader: what the node says first; every command is one action away, or two through "More". */
export function NodeReader(props: NodeReaderProps) {
  const { node, source, onEdit, onAddBranch, onEditFrontier, onMarkFrontier, onClearFrontier, onFocus, onCenter, onExplore, onAddDocument, onCollapse, exploreBusy, exploreDisabledReason, draftActions, more } = props;
  const m = useMessages();
  const anchor = node.provenance.anchor;
  const draft = node.proposalId !== null;
  return (
    <div className="inspector node-reader" data-testid="node-reader">
      <p className="reader-meta small muted">
        {NODE_TYPE_LABEL[node.type]} · {STATUS_LABEL[node.status]} · {node.domain || "General"} · {formatClaimAttribution(node.claimAttribution)}
        {draft && <span className="draft-badge"> {m.layerDraft}</span>}
      </p>
      <h3 className="reader-title">{node.title}</h3>
      {node.body && <p className="reader-body">{node.body}</p>}
      {node.status !== "open" && node.stopNote && <p className="small"><strong>{m.rdWhyStopped}</strong> {node.stopNote}</p>}
      {node.confidence != null && <p className="small muted">{m.rdConfidence(Math.round(node.confidence * 100))}</p>}

      <section className="reader-block" aria-label={m.rdNext}>
        <h4>{m.rdNext}</h4>
        {node.frontier ? (
          <>
            <p>{node.frontier.nextAction || <span className="muted">{m.rdNoNextAction}</span>}</p>
            <div className="row">
              <button type="button" className="btn small ghost" onClick={onEditFrontier}>{m.rdEditFrontier}</button>
              <button type="button" className="btn small ghost" onClick={onClearFrontier}>{m.rdClearFrontier}</button>
            </div>
          </>
        ) : (
          <button type="button" className="btn small ghost" onClick={onMarkFrontier}>{m.rdMarkFrontier}</button>
        )}
      </section>

      {node.provenance.sourceId && (
        <section className="reader-block" aria-label={m.rdEvidence}>
          <h4>{m.rdEvidence}</h4>
          <p className="small">
            {source ? source.name : m.rdSource}
            {source && <span className="muted"> · {SOURCE_ORIGIN_LABEL[source.origin]}</span>}
          </p>
          {anchor && <blockquote className="small">{anchor.quote}</blockquote>}
          <Link to={`/sources/${node.provenance.sourceId}${anchor ? `?lines=${anchor.lineStart}-${anchor.lineEnd}` : ""}`}>{m.openSourceArrow}</Link>
        </section>
      )}

      <div className="row reader-actions" role="group" aria-label={m.rdNodeActions}>
        <button type="button" className="btn primary small" data-action="edit" onClick={onEdit}>{m.edit}</button>
        <button type="button" className="btn small" onClick={onAddBranch}>{m.rdAddBranch}</button>
        {onAddDocument && !draft && <button type="button" className="btn small" data-action="add-document" onClick={onAddDocument}>{m.addDocument}</button>}
        {onFocus && <button type="button" className="btn small ghost" onClick={onFocus}>{m.rdFocus}</button>}
        {onCenter && (
          <button type="button" className="btn small ghost" onClick={onCenter} title={m.rdCenterTitle}>{m.rdCenter}</button>
        )}
        {onCollapse && <button type="button" className="btn small ghost" data-action="collapse" onClick={onCollapse}>{m.rdCollapse}</button>}
        {onExplore && !draft && (
          <button type="button" className="btn small" data-action="explore" onClick={onExplore} disabled={Boolean(exploreDisabledReason) || exploreBusy} aria-busy={exploreBusy || undefined} title={exploreDisabledReason ?? m.rdProposeNext}>
            {exploreBusy ? m.hudExploring : m.rdExplore}
          </button>
        )}
      </div>
      {exploreDisabledReason && <p className="muted small">{exploreDisabledReason}</p>}
      {draftActions}
      <div className="reader-more-group" aria-label={m.rdMore}>
        <h4 className="reader-more-title">{m.rdMore}</h4>
        {more}
      </div>
    </div>
  );
}
