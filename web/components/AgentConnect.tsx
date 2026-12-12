import { useCallback, useEffect, useState } from "react";
import type { DeviceRequestView, GrantSummary } from "../../src/capture/deviceTypes";
import { ApiError, api } from "../api";
import { relativeTime } from "../labels";
import { captureInstruction } from "../../src/capture/prompt";
import { getMessages, useMessages } from "../messages";
import { useStore } from "../store";

const ttlOptions = () => {
  const m = getMessages();
  return [
    { label: m.ttl10, seconds: 600 },
    { label: m.ttl30, seconds: 1800 },
    { label: m.ttl60, seconds: 3600 },
  ];
};

/**
 * "From an agent" (#42 §8.1): the person types the code the agent showed, sees what is being asked, and approves a narrow,
 * short-lived, upload-only connection. Nothing here reads the map, and approving never moves anything into it.
 */
export function AgentConnect({ enabled = true }: { enabled?: boolean }) {
  const { setNotice } = useStore();
  const m = useMessages();
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<DeviceRequestView | null>(null);
  const [ttl, setTtl] = useState(1800);
  const [uploads, setUploads] = useState(5);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  const [scope, setScope] = useState("");
  const [shown, setShown] = useState<string | null>(null);

  const loadGrants = useCallback(async () => {
    try {
      setGrants((await api.captureGrants()).grants);
    } catch {
      setGrants([]);
    }
  }, []);
  useEffect(() => void loadGrants(), [loadGrants]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 404 ? m.codeNotFound : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The instruction carries this page's origin and the guide URL, never a token or a code.
  const copyInstruction = async (variant: "url" | "inline") => {
    const text = captureInstruction({ origin: window.location.origin, scope, variant });
    try {
      await navigator.clipboard.writeText(text);
      setError(null);
      setShown(null);
      setNotice(m.instructionCopied);
    } catch {
      setError(m.copyFailed);
      setShown(text);
    }
  };

  const find = () =>
    run(async () => {
      const { request: found } = await api.lookupDevice(code);
      setRequest(found);
      setTtl(found.defaults.ttlSeconds);
      setUploads(found.defaults.maxUploads);
    });
  const approve = () =>
    request &&
    run(async () => {
      await api.approveDevice(request.id, { userCode: code, ttlSeconds: ttl, maxUploads: uploads });
      setNotice(m.agentCanUpload);
      setRequest(null);
      setCode("");
      await loadGrants();
    });
  const deny = () =>
    request &&
    run(async () => {
      await api.denyDevice(request.id);
      setRequest(null);
      setCode("");
    });
  const revoke = (id: string) =>
    run(async () => {
      await api.revokeCaptureGrant(id);
      await loadGrants();
    });

  // An exhausted grant can no longer upload but still reads its receipts until it expires, so it stays revocable.
  const active = grants.filter((g) => g.state === "active" || g.state === "exhausted");
  if (!enabled && active.length === 0) return null;

  return (
    <div className="agent-connect stack" data-testid="agent-connect">
      {enabled ? (
        <>
      <h3>{m.handToExplorer}</h3>
      <p className="muted small">{m.handToExplorerHint}</p>
      <input value={scope} onChange={(e) => setScope(e.target.value)} maxLength={300} placeholder={m.focusPlaceholder} aria-label={m.focusLabel} />
      <div className="row wrap">
        <button className="btn small" type="button" onClick={() => void copyInstruction("url")}>
          {m.copyInstruction}
        </button>
        <button className="btn ghost small" type="button" onClick={() => void copyInstruction("inline")} title={m.copyInstructionNoWebTitle}>
          {m.copyInstructionNoWeb}
        </button>
      </div>
      {shown && <textarea readOnly rows={6} value={shown} aria-label={m.instructionToCopy} onFocus={(e) => e.currentTarget.select()} />}
      <h3>{m.connectAgent}</h3>
      <p className="muted small">{m.connectAgentHint}</p>
      {!request ? (
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.trim()) void find();
          }}
        >
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={m.codePlaceholder} aria-label={m.codeLabel} autoComplete="off" data-focus="agent-code" />
          <button className="btn small" type="submit" disabled={busy || !code.trim()}>
            {m.findRequest}
          </button>
        </form>
      ) : (
        <div className="stack" role="group" aria-label={m.approveAccess}>
          <p>
            <strong>{request.client.name}</strong> <span className="muted small">{m.selfReported(request.client.version)}</span>
            <br />
            <span className="muted small">
              {m.askedAgo(relativeTime(request.createdAt), request.country)}
            </span>
          </p>
          <p className="small">{m.willBeAbleTo}</p>
          <div className="row wrap">
            <label className="small">
              {m.validFor}{" "}
              <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))} aria-label={m.validFor}>
                {ttlOptions().filter((o) => o.seconds <= request.defaults.ttlMaxSeconds).map((o) => (
                  <option key={o.seconds} value={o.seconds}>{o.label}</option>
                ))}
              </select>
            </label>
            <label className="small">
              {m.upTo}{" "}
              <select value={uploads} onChange={(e) => setUploads(Number(e.target.value))} aria-label={m.numberOfUploads}>
                {[1, 3, 5, 10, 20].filter((n) => n <= request.defaults.maxUploadsMax).map((n) => (
                  <option key={n} value={n}>{m.uploadsN(n)}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="row">
            <button className="btn primary small" type="button" disabled={busy} onClick={() => void approve()}>
              {m.approve}
            </button>
            <button className="btn ghost small" type="button" disabled={busy} onClick={() => void deny()}>
              {m.deny}
            </button>
          </div>
        </div>
      )}
        </>
      ) : (
        active.length > 0 && <p className="muted small">{m.captureOff}</p>
      )}
      {error && <p role="alert" className="small">{error}</p>}
      {active.length > 0 && (
        <ul className="plain" aria-label={m.activeConnections}>
          {active.map((g) => (
            <li key={g.id} className="row wrap">
              <span className="grow small">
                {m.connectedLine(relativeTime(g.createdAt), g.uploadsUsed, g.uploadsMax, g.state === "exhausted", new Date(g.expiresAt).toLocaleTimeString())}
              </span>
              <button className="btn ghost small" type="button" disabled={busy} onClick={() => void revoke(g.id)}>
                {m.revoke}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
