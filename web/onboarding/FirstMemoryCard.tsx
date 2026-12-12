import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import type { GrantSummary } from "../../src/capture/deviceTypes";
import type { Harness } from "../../src/capture/prompt";
import { api } from "../api";
import { SecretWarning } from "../capture/SecretWarning";
import { InstructionCopy } from "../capture/InstructionCopy";
import { useCaptureUpload } from "../capture/useCaptureUpload";
import { AgentConnect } from "../components/AgentConnect";
import { statusLabel } from "../components/CapturePanel";
import { FIRST_MEMORY } from "../copy";
import { inputPath } from "../diff/arrival";
import { useStore } from "../store";

const HARNESS_KEY = "explorer.firstMemory.harness";
const HARNESS_IDS = new Set<string>(FIRST_MEMORY.harnesses.map((h) => h.id));

/** Kept in this browser only; nothing about it is sent to or stored on the server, and there is no detection. */
function useHarness() {
  const [harness, setHarness] = useState<Harness>(() => {
    const saved = localStorage.getItem(HARNESS_KEY);
    return saved && HARNESS_IDS.has(saved) ? (saved as Harness) : "claude-code";
  });
  return [harness, (h: Harness) => (localStorage.setItem(HARNESS_KEY, h), setHarness(h))] as const;
}

/**
 * The first thing on an empty Home (#95 §16.4): bring in memory from the person's AI tool. It copies an instruction, takes the
 * code the tool shows, follows what arrives, and opens the ordinary review. It never accepts anything itself (K7).
 */
export function FirstMemoryCard() {
  const { captureApi } = useStore();
  const [harness, setHarness] = useHarness();
  const upload = useCaptureUpload();
  const { captures, busy, pending, setPending, send, chooseFile, act, load } = upload;
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  /** Approved but not yet collected: the agent's grant is minted only when it exchanges its code, so Stop denies the request itself. */
  const [approved, setApproved] = useState<{ id: string; expiresAt: string } | null>(null);
  const agentApi = captureApi === true;

  const loadGrants = useCallback(async () => {
    try {
      setGrants((await api.captureGrants()).grants);
    } catch {
      setGrants([]);
    }
  }, []);
  useEffect(() => void loadGrants(), [loadGrants]);

  const active = useMemo(() => grants.filter((g) => g.state === "active"), [grants]);
  const idle = active.length > 0 && active.every((g) => g.uploadsUsed === 0);

  // Once anything has arrived the receipt takes over from "waiting".
  useEffect(() => {
    if (captures && captures.length > 0) setApproved(null);
  }, [captures]);
  const waiting = agentApi && (idle || approved !== null) && !(captures && captures.length > 0);
  const waitUntil = [...active.map((g) => g.expiresAt), ...(approved ? [approved.expiresAt] : [])].sort()[0];

  // While a connection is open the tool may upload again, so keep following both lists. Settling captures are followed by the hook itself.
  const connected = approved !== null || active.length > 0;
  useEffect(() => {
    if (!agentApi || !connected) return;
    const timer = setInterval(() => {
      setApproved((current) => current && Date.parse(current.expiresAt) > Date.now() ? current : null);
      void Promise.all([load(), loadGrants()]);
    }, 2000);
    return () => clearInterval(timer);
  }, [agentApi, connected, load, loadGrants]);

  const latest = useMemo(
    () => [...(captures ?? [])].filter((c) => c.status !== "discarded").sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null,
    [captures],
  );
  const onConnectionChange: NonNullable<React.ComponentProps<typeof AgentConnect>["onChange"]> = (event) => {
    if (event.type === "approved") {
      setApproved({ id: event.requestId, expiresAt: event.expiresAt });
    }
    void loadGrants();
  };
  const stop = () =>
    void act(async () => {
      if (approved) await api.denyDevice(approved.id);
      // The tool may have collected its token since the last refresh, so ask the server which connections are open right now.
      const open = (await api.captureGrants()).grants.filter((g) => g.state === "active");
      await Promise.all(open.map((g) => api.revokeCaptureGrant(g.id)));
      setApproved(null);
      await loadGrants();
    });

  return (
    <section className="first-memory" data-testid="first-memory-card" aria-labelledby="first-memory-title">
      <h2 id="first-memory-title">{FIRST_MEMORY.title}</h2>
      <p>{FIRST_MEMORY.lead}</p>
      <div className="segmented first-memory-tools" role="group" aria-label="Your AI tool">
        {FIRST_MEMORY.harnesses.map((h) => (
          <button key={h.id} type="button" aria-pressed={harness === h.id} onClick={() => setHarness(h.id)}>
            {h.label}
          </button>
        ))}
      </div>

      {agentApi ? (
        <AgentConnect harness={harness} intro={false} scopePlaceholder={FIRST_MEMORY.scopePlaceholder} connections={grants} onChange={onConnectionChange} />
      ) : (
        <div className="stack">
          <p className="muted small">{FIRST_MEMORY.off}</p>
          <InstructionCopy harness={harness} variants={["inline"]} placeholder={FIRST_MEMORY.scopePlaceholder} />
          <AgentConnect enabled={false} connections={grants} onChange={onConnectionChange} />
        </div>
      )}

      {waiting && (
        <p className="row wrap" data-testid="first-memory-waiting" role="status">
          <span className="grow">Waiting for your tool… <span className="muted small">connection open until {new Date(waitUntil!).toLocaleTimeString()}</span></span>
          <button className="btn ghost small" type="button" disabled={busy} onClick={stop} title="End pending approval and stop all active uploads">Stop</button>
        </p>
      )}

      {latest && (
        <div className="row wrap first-memory-receipt" data-testid="first-memory-receipt" data-capture-status={latest.status} role="status">
          <span className="grow truncate" title={latest.title}>{latest.title}</span>
          <span>{statusLabel(latest)}</span>
          {latest.proposal && latest.status === "ready" && latest.proposal.status === "open" && (
            <>
              <span className="muted small">{latest.proposal.opCounts.pending + latest.proposal.opCounts.conflict} proposed changes</span>
              <Link className="btn primary" to={inputPath(latest.proposal.id)}>Review changes</Link>
            </>
          )}
          {(latest.status === "received" || latest.status === "failed") && (
            <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.processCapture(latest.id))}>
              {latest.status === "failed" ? "Try again" : "Process"}
            </button>
          )}
          {latest.status !== "discarded" && !(latest.proposal && latest.proposal.opCounts.accepted > 0) && (
            <button className="btn ghost small" type="button" disabled={busy} onClick={() => void act(() => api.discardCapture(latest.id))}>Discard</button>
          )}
          {latest.statusDetail && <span className="muted small">{latest.statusDetail}</span>}
        </div>
      )}

      {pending && <SecretWarning pending={pending} busy={busy} onCancel={() => setPending(null)} onSendAnyway={() => void send(pending.text, pending.type, pending.findings.map((f) => `${f.path}|${f.kind}`))} />}

      <div className="row wrap first-memory-fallback">
        <Link className="btn" to="/map">Paste a note or AI conversation</Link>
        <button className={agentApi ? "btn" : "btn primary"} type="button" disabled={busy} onClick={chooseFile} data-focus="capture-upload">
          Upload a capture file
        </button>
        <span className="muted small">…or drop a Markdown or text file below.</span>
      </div>
      <p className="muted small" data-testid="first-memory-help">{FIRST_MEMORY.help}</p>
    </section>
  );
}
