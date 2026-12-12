import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import type { CaptureStatus, CaptureView } from "../../src/capture/types";
import { ApiError, api } from "../api";
import { relativeTime } from "../labels";
import { getMessages, useMessages } from "../messages";
import { useStore } from "../store";
import { AgentConnect } from "./AgentConnect";

/** K7: nothing here says "saved" or "added". Receiving is not knowing; only a decision in review puts anything in the map. */
const statusText = (status: CaptureStatus): string => {
  const m = getMessages();
  return { received: m.capReceived, processing: m.capProcessing, ready: m.capReady, no_change: m.capNoChange, failed: m.capFailed, discarded: m.capDiscarded }[status];
};

/** Once review has decided the draft, the label says so; "not in your map yet" would be wrong after an accept. */
function statusLabel(c: { status: CaptureStatus; proposal: { status: string; opCounts: { accepted: number } } | null }): string {
  const m = getMessages();
  if (c.status === "ready" && c.proposal) {
    if (c.proposal.status === "accepted" || (c.proposal.status !== "open" && c.proposal.opCounts.accepted > 0)) return m.capReviewedAccepted;
    if (c.proposal.status !== "open") return m.capReviewedNothing;
    if (c.proposal.opCounts.accepted > 0) return m.capPartlyReviewed;
  }
  return statusText(c.status);
}

interface SecretFinding {
  path: string;
  kind: string;
}

/**
 * Manual capture upload and the list of recent captures (#42 S1). It lives in the existing import area; the review itself is the
 * ordinary proposal page. A capture file may be an `explorer-capture` JSON or the Markdown fallback.
 */
export function CapturePanel() {
  const { setNotice } = useStore();
  const m = useMessages();
  const [captures, setCaptures] = useState<CaptureView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [agentApi, setAgentApi] = useState(false);
  const [pending, setPending] = useState<{ text: string; type: "application/json" | "text/markdown"; findings: SecretFinding[] } | null>(null);

  const load = useCallback(async () => {
    try {
      setCaptures((await api.captures()).captures);
    } catch {
      setCaptures([]);
    }
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    api.capabilities().then((c) => setAgentApi(c.captureApi === true), () => undefined);
  }, []);

  // Processing is deterministic and quick, but the upload response does not wait for it: follow a capture until it settles.
  const settling = captures?.some((c) => c.status === "processing" || (c.status === "received" && Date.now() - Date.parse(c.createdAt) < 60_000)) ?? false;
  useEffect(() => {
    if (!settling) return;
    const timer = setInterval(() => void load(), 1500);
    return () => clearInterval(timer);
  }, [settling, load]);

  const send = async (text: string, type: "application/json" | "text/markdown", allow?: string[]) => {
    setBusy(true);
    try {
      const { capture } = await api.uploadCapture(text, type, allow);
      setPending(null);
      setNotice(m.capReceivedNotice(capture.title));
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "POSSIBLE_SECRET") {
        setPending({ text, type, findings: ((e.details.details as SecretFinding[] | undefined) ?? []) });
      } else {
        const details = e instanceof ApiError ? (e.details.details as Array<{ path: string; reason?: string }> | undefined) : undefined;
        const where = details?.length ? ` (${details.slice(0, 3).map((d) => `${d.path}: ${d.reason ?? ""}`).join("; ")})` : "";
        setNotice(m.capNotSent((e as Error).message, where));
      }
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const type = /\.(md|markdown)$/i.test(file.name) ? "text/markdown" : "application/json";
    await send(await file.text(), type);
  };

  /** The file input is made on demand, so the import area keeps its one file input (the batch import's). */
  const chooseFile = () => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".json,.md,.markdown";
    picker.onchange = () => void onFile(picker.files?.[0]);
    picker.click();
  };

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await run();
      await load();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="capture-panel" aria-label={m.agentCaptures}>
      <div className="row wrap">
        <h2 className="grow">{m.capturesFromAgent}</h2>
        <button className="btn ghost small" type="button" disabled={busy} onClick={chooseFile}>
          {m.uploadCaptureFile}
        </button>
      </div>
      <p className="muted small">
        {m.captureExplainer}
      </p>
      <AgentConnect enabled={agentApi} />

      {pending && (
        <div role="alert" className="stack">
          <p>
            <strong>{m.mayContainSecret}</strong> {m.nothingStoredFound}
          </p>
          <ul className="plain">
            {pending.findings.map((f) => (
              <li key={`${f.path}|${f.kind}`}><code>{f.path}</code> · {f.kind}</li>
            ))}
          </ul>
          <div className="row">
            <button className="btn ghost small" type="button" onClick={() => setPending(null)}>{m.cancel}</button>
            <button className="btn small" type="button" disabled={busy} onClick={() => void send(pending.text, pending.type, pending.findings.map((f) => `${f.path}|${f.kind}`))}>
              {m.sendAnyway}
            </button>
          </div>
        </div>
      )}

      {captures && captures.length > 0 && (
        <ul className="cards" aria-label={m.recentCaptures}>
          {captures.map((c) => (
            <li key={c.id} className="row wrap" data-capture-status={c.status}>
              <span className="grow truncate" title={c.title}>{c.title}</span>
              <span className="muted small">
                {c.receipts[0]?.client.name ?? m.manualUpload} <span title={m.unverifiedTitle}>{m.unverified}</span> · {m.itemsCount(c.itemCount)} · {relativeTime(c.createdAt)}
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
