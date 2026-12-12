import { useCallback, useEffect, useState } from "react";
import type { DeviceRequestView, GrantSummary } from "../../src/capture/deviceTypes";
import { ApiError, api } from "../api";
import { relativeTime } from "../labels";
import type { Harness } from "../../src/capture/prompt";
import { InstructionCopy } from "../capture/InstructionCopy";
import { useMessages } from "../messages";
import { useStore } from "../store";

/**
 * "From an agent" (#42 §8.1): the person types the code the agent showed, sees what is being asked, and approves a narrow,
 * short-lived, upload-only connection. Nothing here reads the map, and approving never moves anything into it.
 */
export function AgentConnect({
  enabled = true,
  harness,
  connections,
  onChange,
  scopePlaceholder,
  intro = true,
}: {
  enabled?: boolean;
  harness?: Harness;
  connections?: GrantSummary[];
  /** Called after a request was approved (with its id and when the code stops working), denied, or a connection revoked. */
  onChange?: (event: { type: "approved"; requestId: string; expiresAt: string } | { type: "denied" | "revoked" }) => void;
  scopePlaceholder?: string;
  /** The first-memory card has its own heading, so it hides this one. */
  intro?: boolean;
}) {
  const { setNotice } = useStore();
  const m = useMessages();
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<DeviceRequestView | null>(null);
  const [ttl, setTtl] = useState(1800);
  const [uploads, setUploads] = useState(5);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grants, setGrants] = useState<GrantSummary[]>([]);

  const managesConnections = connections === undefined;
  const loadGrants = useCallback(async () => {
    if (!managesConnections) return;
    try {
      setGrants((await api.captureGrants()).grants);
    } catch {
      setGrants([]);
    }
  }, [managesConnections]);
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
      const { request: approved } = await api.approveDevice(request.id, { userCode: code, ttlSeconds: ttl, maxUploads: uploads });
      setNotice(m.agentCanUpload);
      setRequest(null);
      setCode("");
      await loadGrants();
      onChange?.({ type: "approved", requestId: approved.id, expiresAt: approved.expiresAt });
    });
  const deny = () =>
    request &&
    run(async () => {
      await api.denyDevice(request.id);
      setRequest(null);
      setCode("");
      onChange?.({ type: "denied" });
    });
  const revoke = (id: string) =>
    run(async () => {
      await api.revokeCaptureGrant(id);
      await loadGrants();
      onChange?.({ type: "revoked" });
    });

  // An exhausted grant can no longer upload but still reads its receipts until it expires, so it stays revocable.
  const active = (connections ?? grants).filter((g) => g.state === "active" || g.state === "exhausted");
  if (!enabled && active.length === 0) return null;

  return (
    <div className="agent-connect stack" data-testid="agent-connect">
      {enabled ? (
        <>
      {intro && <><h3>{m.handToExplorer}</h3><p className="muted small">{m.handToExplorerHint}</p></>}
      <InstructionCopy harness={harness} placeholder={scopePlaceholder} primary={harness !== undefined} />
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
                {[{ label: m.ttl10, seconds: 600 }, { label: m.ttl30, seconds: 1800 }, { label: m.ttl60, seconds: 3600 }].filter((o) => o.seconds <= request.defaults.ttlMaxSeconds).map((o) => (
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
