import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import type { CaptureStatus } from "../../src/capture/types";
import { api } from "../api";
import { KeepConnected } from "../capture/InstructionCopy";
import { SecretWarning } from "../capture/SecretWarning";
import { useCaptureUpload } from "../capture/useCaptureUpload";
import { relativeTime } from "../labels";
import { getMessages, useMessages } from "../messages";
import { useStore } from "../store";
import { AgentConnect } from "./AgentConnect";
import { ConnectedTools } from "./ConnectedTools";

/** K7: nothing here says "saved" or "added". Receiving is not knowing; only a decision in review puts anything in the map. */
const statusText = (status: CaptureStatus): string => {
  const m = getMessages();
  return { received: m.capReceived, processing: m.capProcessing, ready: m.capReady, no_change: m.capNoChange, failed: m.capFailed, discarded: m.capDiscarded }[status];
};

/** Once review has decided the draft, the label says so; "not in your map yet" would be wrong after an accept. */
export function statusLabel(c: { status: CaptureStatus; proposal: { status: string; opCounts: { accepted: number } } | null }): string {
  const m = getMessages();
  if (c.status === "ready" && c.proposal) {
    if (c.proposal.status === "accepted" || (c.proposal.status !== "open" && c.proposal.opCounts.accepted > 0)) return m.capReviewedAccepted;
    if (c.proposal.status !== "open") return m.capReviewedNothing;
    if (c.proposal.opCounts.accepted > 0) return m.capPartlyReviewed;
  }
  return statusText(c.status);
}

/**
 * Manual capture upload and the list of recent captures (#42 S1). It lives in the existing import area; the review itself is the
 * ordinary proposal page. A capture file may be an `explorer-capture` JSON or the Markdown fallback.
 */
export function CapturePanel() {
  const { captureApi } = useStore();
  const m = useMessages();
  const { captures, busy, pending, setPending, send, chooseFile, act } = useCaptureUpload();
  const agentApi = captureApi === true;
  const highlight = (useLocation().state as { highlightCapture?: string } | null)?.highlightCapture ?? null;
  const highlighted = useRef<HTMLLIElement | null>(null);
  // Scroll to the linked row once; the list refreshes while captures settle and must not keep pulling the person back.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!highlight || scrolledTo.current === highlight || !highlighted.current) return;
    scrolledTo.current = highlight;
    highlighted.current.scrollIntoView?.({ block: "nearest" });
  }, [highlight, captures]);

  return (
    <section className="capture-panel" aria-label={m.agentCaptures}>
      <div className="row wrap">
        <h2 className="grow">{m.capturesFromAgent}</h2>
        <button className="btn ghost small" type="button" disabled={busy} onClick={chooseFile} data-focus="capture-upload">
          {m.uploadCaptureFile}
        </button>
      </div>
      <p className="muted small">
        {m.captureExplainer}
      </p>
      <AgentConnect enabled={agentApi} />
      <KeepConnected />
      <ConnectedTools />

      {pending && (
        <SecretWarning pending={pending} busy={busy} onCancel={() => setPending(null)} onSendAnyway={() => void send(pending.text, pending.type, pending.findings.map((f) => `${f.path}|${f.kind}`))} />
      )}

      {captures && captures.length > 0 && (
        <ul className="cards" aria-label={m.recentCaptures}>
          {captures.map((c) => (
            <li key={c.id} ref={c.id === highlight ? highlighted : undefined} className={`row wrap${c.id === highlight ? " capture-highlight" : ""}`} data-capture-status={c.status} data-highlight={c.id === highlight ? "true" : undefined} aria-current={c.id === highlight ? "true" : undefined}>
              <span className="grow truncate" title={c.title}>{c.title}</span>
              <span className="muted small">
                {/* #110 §8.2: a persistent connection is named by the label its owner gave it, not by what the tool says about itself. */}
                {c.receipts[0]?.connectionLabel ?? (
                  <>
                    {c.receipts[0]?.client.name ?? m.manualUpload} <span title={m.unverifiedTitle}>{m.unverified}</span>
                  </>
                )} · {m.itemsCount(c.itemCount)} · {relativeTime(c.createdAt)}
              </span>
              <span className="small">{statusLabel(c)}</span>
              {c.statusDetail && <span className="muted small">{c.statusDetail}</span>}
              {c.proposal && c.status === "ready" && c.proposal.status === "open" && <Link to={`/proposals/${c.proposal.id}`}>{m.reviewArrow}</Link>}
              {(c.status === "received" || c.status === "failed") && (
                <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.processCapture(c.id))}>
                  {c.status === "failed" ? m.tryAgain : m.process}
                </button>
              )}
              {c.status !== "discarded" && c.proposal?.status !== "accepted" && !(c.proposal && c.proposal.opCounts.accepted > 0) && (
                <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.discardCapture(c.id))}>
                  {m.discard}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
