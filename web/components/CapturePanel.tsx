import { Link } from "react-router";
import type { CaptureStatus } from "../../src/capture/types";
import { api } from "../api";
import { SecretWarning } from "../capture/SecretWarning";
import { useCaptureUpload } from "../capture/useCaptureUpload";
import { relativeTime } from "../labels";
import { useStore } from "../store";
import { AgentConnect } from "./AgentConnect";

/** K7: nothing here says "saved" or "added". Receiving is not knowing; only a decision in review puts anything in the map. */
const STATUS_LABEL: Record<CaptureStatus, string> = {
  received: "Received · waiting to be organized",
  processing: "Organizing…",
  ready: "Draft ready to review · not in your map yet",
  no_change: "Nothing new to review",
  failed: "Could not be organized",
  discarded: "Discarded",
};

/** Once review has decided the draft, the label says so; "not in your map yet" would be wrong after an accept. */
export function statusLabel(c: { status: CaptureStatus; proposal: { status: string; opCounts: { accepted: number } } | null }): string {
  if (c.status === "ready" && c.proposal) {
    if (c.proposal.status === "accepted" || (c.proposal.status !== "open" && c.proposal.opCounts.accepted > 0)) return "Reviewed · accepted changes are in your map";
    if (c.proposal.status !== "open") return "Reviewed · nothing was added";
    if (c.proposal.opCounts.accepted > 0) return "Partly reviewed · some accepted changes are in your map";
  }
  return STATUS_LABEL[c.status];
}

/**
 * Manual capture upload and the list of recent captures (#42 S1). It lives in the existing import area; the review itself is the
 * ordinary proposal page. A capture file may be an `explorer-capture` JSON or the Markdown fallback.
 */
export function CapturePanel({ showConnect = true }: { showConnect?: boolean }) {
  const { captureApi } = useStore();
  const { captures, busy, pending, setPending, send, chooseFile, act } = useCaptureUpload();
  const agentApi = captureApi === true;

  return (
    <section className="capture-panel" aria-label="Agent captures">
      <div className="row wrap">
        <h2 className="grow">Captures from an agent</h2>
        <button className="btn ghost small" type="button" disabled={busy} onClick={chooseFile} data-focus="capture-upload">
          Upload a capture file
        </button>
      </div>
      <p className="muted small">
        A capture is an exploration memory prepared by an agent you used. Uploading it only creates a draft in your review list; nothing reaches
        your map until you accept it there.
      </p>
      {showConnect && <AgentConnect enabled={agentApi} />}

      {pending && (
        <SecretWarning pending={pending} busy={busy} onCancel={() => setPending(null)} onSendAnyway={() => void send(pending.text, pending.type, pending.findings.map((f) => `${f.path}|${f.kind}`))} />
      )}

      {captures && captures.length > 0 && (
        <ul className="cards" aria-label="Recent captures">
          {captures.map((c) => (
            <li key={c.id} className="row wrap" data-capture-status={c.status}>
              <span className="grow truncate" title={c.title}>{c.title}</span>
              <span className="muted small">
                {c.receipts[0]?.client.name ?? "manual upload"} <span title="Declared by the sender; not verified">(unverified)</span> · {c.itemCount} items · {relativeTime(c.createdAt)}
              </span>
              <span className="small">{statusLabel(c)}</span>
              {c.statusDetail && <span className="muted small">{c.statusDetail}</span>}
              {c.proposal && c.status === "ready" && c.proposal.status === "open" && <Link to={`/proposals/${c.proposal.id}`}>Review →</Link>}
              {(c.status === "received" || c.status === "failed") && (
                <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.processCapture(c.id))}>
                  {c.status === "failed" ? "Try again" : "Process"}
                </button>
              )}
              {c.status !== "discarded" && c.proposal?.status !== "accepted" && !(c.proposal && c.proposal.opCounts.accepted > 0) && (
                <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.discardCapture(c.id))}>
                  Discard
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
