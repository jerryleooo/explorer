import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthorizeParams, ConnectPreview } from "../../src/capture/connect/types";
import { CONNECT } from "../../src/capture/connect/types";
import { ApiError, api } from "../api";
import { useMessages, type Messages } from "../messages";
import { authorizeParams, isLoopbackRedirect } from "./authorize";

/** Everything the page can show. No state ever holds a redirect target, so the code never enters application state. */
type View =
  | { kind: "loading" | "invalid" | "off" | "forbidden" | "network" | "connected" | "cancelled" | "returned" | "framed" }
  | { kind: "ready"; preview: ConnectPreview }
  | { kind: "tooMany"; max: number };

const CONNECTIONS_PAGE = "/?intent=capture";

const framed = (): boolean => window.self !== window.top;

/** `replace`, so the approval page does not stay behind the redirect in history. False when the target is not loopback. */
function leaveFor(target: unknown): boolean {
  if (!isLoopbackRedirect(target)) return false;
  window.location.replace(target);
  return true;
}

function failureView(err: unknown): View {
  if (!(err instanceof ApiError)) return { kind: "network" };
  if (err.code === "CAPTURE_DISABLED") return { kind: "off" };
  if (err.code === "TOO_MANY_CONNECTIONS") return { kind: "tooMany", max: CONNECT.liveMax };
  if (err.status === 401 || err.status === 403) return { kind: "forbidden" };
  if (err.status === 400 || err.status === 422) return { kind: "invalid" };
  return { kind: "network" };
}

const titleOf = (view: View, m: Messages): string =>
  ({
    loading: m.authzLoading,
    ready: m.authzTitle,
    invalid: m.authzInvalidTitle,
    tooMany: m.authzTooManyTitle,
    off: m.authzOffTitle,
    forbidden: m.authzForbiddenTitle,
    network: m.authzNetworkTitle,
    connected: m.authzConnectedTitle,
    cancelled: m.authzCancelledTitle,
    returned: m.authzReturnedTitle,
    framed: m.authzFramedTitle,
  })[view.kind];

/**
 * `/connect/authorize` (#110 §8.1): the one human step of a persistent capture connection. It only displays until the person
 * chooses Connect or Cancel, and it is served without the map shell, so nothing of the workspace is loaded here.
 */
export function AuthorizePage() {
  const m = useMessages();
  // Read once: the request is what the tool opened, whatever happens to the address bar later.
  const [params] = useState<AuthorizeParams | null>(() => authorizeParams(window.location.search));
  const [view, setView] = useState<View>(() => (framed() ? { kind: "framed" } : params ? { kind: "loading" } : { kind: "invalid" }));
  const [label, setLabel] = useState("");
  const [labelError, setLabelError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!params || framed()) return;
    let live = true;
    api.connectPreview(params).then(
      (result) => {
        if (!live) return;
        if (result.status === "error") return setView(leaveFor(result.redirectTo) ? { kind: "returned" } : { kind: "invalid" });
        setLabel(result.defaultLabel);
        setView(result.liveConnections >= result.maxConnections ? { kind: "tooMany", max: result.maxConnections } : { kind: "ready", preview: result });
      },
      (err) => live && setView(failureView(err)),
    );
    return () => {
      live = false;
    };
  }, [params, attempt]);

  const title = titleOf(view, m);
  useEffect(() => {
    document.title = `${title} · ${m.brand}`;
    if (view.kind !== "loading") heading.current?.focus();
  }, [view.kind, title, m.brand]);

  const answer = useCallback(
    async (choice: "approve" | "cancel") => {
      if (!params || framed() || sending.current) return;
      sending.current = true;
      setBusy(true);
      setLabelError(false);
      try {
        const result = choice === "approve" ? await api.connectApprove(params, label) : await api.connectCancel(params);
        const done: View["kind"] = result.status === "approved" ? "connected" : result.status === "cancelled" ? "cancelled" : "returned";
        // The page stays locked once it has navigated: `sending` is never released on success.
        setView(leaveFor(result.redirectTo) ? { kind: done } : { kind: "invalid" });
      } catch (err) {
        sending.current = false;
        setBusy(false);
        if (err instanceof ApiError && err.code === "SCHEMA_INVALID") setLabelError(true);
        else setView(failureView(err));
      }
    },
    [params, label],
  );

  const recheck = () => {
    setView({ kind: "loading" });
    setAttempt((n) => n + 1);
  };

  return (
    <main className="page authorize">
      <p className="brand">
        <span className="brand-mark" aria-hidden>◇</span> {m.brand}
      </p>
      <section className="authorize-card stack" data-testid="authorize" data-state={view.kind} aria-busy={view.kind === "loading" || busy}>
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        {view.kind === "ready" && (
          <>
            <dl className="authorize-facts">
              <dt>{m.authzTool}</dt>
              <dd>
                <strong>{view.preview.client.name}</strong> <span className="muted small">{m.authzUnverified}</span>
              </dd>
              <dt>{m.authzReturnsTo}</dt>
              <dd><code>{view.preview.redirectUri}</code></dd>
              <dt>{m.authzWorkspace}</dt>
              <dd>{view.preview.workspaceId}</dd>
              <dt>{m.authzCan}</dt>
              <dd>{m.authzScope}</dd>
            </dl>
            <label className="stack authorize-label">
              <span>{m.authzLabel}</span>
              <input value={label} maxLength={CONNECT.labelMax} onChange={(e) => setLabel(e.target.value)} aria-invalid={labelError || undefined} aria-describedby="authorize-label-hint" autoComplete="off" />
              <span id="authorize-label-hint" className="muted small">{m.authzLabelHint}</span>
            </label>
            {labelError && <p role="alert" className="small">{m.authzLabelInvalid}</p>}
            <p><strong>{m.authzWarning}</strong></p>
            <div className="row wrap authorize-actions">
              <button type="button" className="btn primary" disabled={busy} onClick={() => void answer("approve")}>{m.authzConnect}</button>
              <button type="button" className="btn" disabled={busy} onClick={() => void answer("cancel")}>{m.authzCancel}</button>
            </div>
          </>
        )}
        {view.kind === "invalid" && <p>{m.authzInvalidBody}</p>}
        {view.kind === "off" && <p>{m.authzOffBody}</p>}
        {view.kind === "forbidden" && <p>{m.authzForbiddenBody}</p>}
        {view.kind === "framed" && <p>{m.authzFramedBody}</p>}
        {(view.kind === "connected" || view.kind === "cancelled" || view.kind === "returned") && <p>{m.authzCloseTab}</p>}
        {view.kind === "network" && (
          <>
            <p>{m.authzNetworkBody}</p>
            {/* A reload, not a retry: it also renews an expired sign-in, and the query stays in the address. */}
            <div className="row wrap authorize-actions">
              <button type="button" className="btn primary" onClick={() => window.location.reload()}>{m.retry}</button>
            </div>
          </>
        )}
        {view.kind === "tooMany" && (
          <>
            <p>{m.authzTooManyBody(view.max)}</p>
            <p>
              <a href={CONNECTIONS_PAGE} target="_blank" rel="noopener">{m.authzTooManyLink}</a>
            </p>
            <div className="row wrap authorize-actions">
              <button type="button" className="btn primary" disabled={busy} onClick={recheck}>{m.authzCheckAgain}</button>
              <button type="button" className="btn" disabled={busy} onClick={() => void answer("cancel")}>{m.authzCancel}</button>
            </div>
          </>
        )}
      </section>
      <p className="sr-only" role="status">{title}</p>
    </main>
  );
}
