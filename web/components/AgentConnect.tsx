import { useCallback, useEffect, useState } from "react";
import type { DeviceRequestView, GrantSummary } from "../../src/capture/deviceTypes";
import { ApiError, api } from "../api";
import { relativeTime } from "../labels";
import type { Harness } from "../../src/capture/prompt";
import { InstructionCopy } from "../capture/InstructionCopy";
import { useStore } from "../store";

const TTL_OPTIONS = [
  { label: "10 minutes", seconds: 600 },
  { label: "30 minutes", seconds: 1800 },
  { label: "60 minutes", seconds: 3600 },
];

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
      setError(e instanceof ApiError && e.status === 404 ? "That code was not found, or it has expired. Ask the agent for a new one." : (e as Error).message);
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
      setNotice("The agent can now upload to your review list. Nothing goes into your map without your review.");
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
      {intro && (
        <>
          <h3>Hand an exploration to Explorer</h3>
          <p className="muted small">
            Copy an instruction and paste it into the agent where you did the exploring. It tells the agent to show you what it will send and wait for your yes.
          </p>
        </>
      )}
      <InstructionCopy harness={harness} placeholder={scopePlaceholder} primary={harness !== undefined} />
      <h3>Connect an agent</h3>
      <p className="muted small">
        Your agent shows a short code. Enter it here to let it upload exploration memories for you to review. It cannot read your map or change it. Codes last 10 minutes.
      </p>
      {!request ? (
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.trim()) void find();
          }}
        >
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code from your agent, e.g. ABCD-2345" aria-label="Code from your agent" autoComplete="off" data-focus="agent-code" />
          <button className="btn small" type="submit" disabled={busy || !code.trim()}>
            Find request
          </button>
        </form>
      ) : (
        <div className="stack" role="group" aria-label="Approve agent upload access">
          <p>
            <strong>{request.client.name}</strong> <span className="muted small">(self-reported, not verified{request.client.version ? ` · v${request.client.version}` : ""})</span>
            <br />
            <span className="muted small">
              asked {relativeTime(request.createdAt)}
              {request.country ? ` · from ${request.country}` : ""}
            </span>
          </p>
          <p className="small">It will be able to upload exploration memories to this workspace&apos;s review list, and nothing else.</p>
          <div className="row wrap">
            <label className="small">
              Valid for{" "}
              <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))} aria-label="Valid for">
                {TTL_OPTIONS.filter((o) => o.seconds <= request.defaults.ttlMaxSeconds).map((o) => (
                  <option key={o.seconds} value={o.seconds}>{o.label}</option>
                ))}
              </select>
            </label>
            <label className="small">
              Up to{" "}
              <select value={uploads} onChange={(e) => setUploads(Number(e.target.value))} aria-label="Number of uploads">
                {[1, 3, 5, 10, 20].filter((n) => n <= request.defaults.maxUploadsMax).map((n) => (
                  <option key={n} value={n}>{n} uploads</option>
                ))}
              </select>
            </label>
          </div>
          <div className="row">
            <button className="btn primary small" type="button" disabled={busy} onClick={() => void approve()}>
              Approve
            </button>
            <button className="btn ghost small" type="button" disabled={busy} onClick={() => void deny()}>
              Deny
            </button>
          </div>
        </div>
      )}
        </>
      ) : (
        active.length > 0 && <p className="muted small">Agent capture is switched off on this server. Connections made earlier can still be revoked here.</p>
      )}
      {error && <p role="alert" className="small">{error}</p>}
      {active.length > 0 && (
        <ul className="plain" aria-label="Active agent connections">
          {active.map((g) => (
            <li key={g.id} className="row wrap">
              <span className="grow small">
                Connected {relativeTime(g.createdAt)} · {g.uploadsUsed}/{g.uploadsMax} uploads{g.state === "exhausted" ? " (used up)" : ""} · until {new Date(g.expiresAt).toLocaleTimeString()}
              </span>
              <button className="btn ghost small" type="button" disabled={busy} onClick={() => void revoke(g.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
