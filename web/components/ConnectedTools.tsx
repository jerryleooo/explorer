import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionSummary, RevokeReason } from "../../src/capture/connect/types";
import { api } from "../api";
import { useLang } from "../conversation/i18n";
import { relativeTime } from "../labels";
import { useMessages } from "../messages";

/**
 * Persistent capture connections (#110 §8.2), below the one-shot ones. It does not depend on the connect switch: switching off
 * must never remove the owner's way to end a connection. With none it renders nothing.
 */
export function ConnectedTools() {
  const m = useMessages();
  const [lang] = useLang();
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setConnections((await api.connections()).connections);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // A tool is approved in another tab, so the list is read again when the person comes back to this one.
  useEffect(() => {
    void load();
    const refresh = () => void load();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [load]);

  const revoke = async (connection: ConnectionSummary) => {
    if (!window.confirm(m.toolRevokeConfirm(connection.label))) return;
    setBusy(true);
    setAnnouncement("");
    try {
      await api.revokeConnection(connection.id);
      await load();
      setAnnouncement(m.toolRevoked(connection.label));
      // The Revoke button is gone now; keep the keyboard in the list.
      heading.current?.focus();
    } catch (e) {
      setAnnouncement(m.toolRevokeFailed((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const date = (iso: string) => new Date(iso).toLocaleDateString(lang === "zh" ? "zh-CN" : "en-US", { year: "numeric", month: "short", day: "numeric" });
  const reason: Record<RevokeReason | "expired", string> = {
    owner: m.toolEndedOwner,
    client: m.toolEndedClient,
    token_reuse: m.toolEndedTokenReuse,
    code_reuse: m.toolEndedCodeReuse,
    access_lost: m.toolEndedAccessLost,
    expired: m.toolEndedExpired,
  };

  return (
    <div className="connected-tools">
      {/* Always present, so that a change inside it is announced even when the list itself goes away. */}
      <p role="status" className={announcement ? "small" : "sr-only"}>{announcement}</p>
      {failed && (
        <p role="alert" className="small row wrap">
          <span>{m.toolLoadFailed}</span>
          <button type="button" className="btn ghost small" onClick={() => void load()}>{m.retry}</button>
        </p>
      )}
      {connections.length > 0 && (
        <>
          <h3 ref={heading} tabIndex={-1}>{m.toolsTitle}</h3>
          <ul className="plain stack" aria-label={m.toolsTitle}>
            {[...connections].sort((a, b) => Number(b.state === "active") - Number(a.state === "active")).map((c) => (
              <li key={c.id} className="connected-tool" data-connection-state={c.state}>
                <div className="row">
                  <strong className="grow connected-tool-label">{c.label}</strong>
                  {c.state === "active" && (
                    <button type="button" className="btn ghost small" disabled={busy} onClick={() => void revoke(c)} aria-label={m.toolRevokeNamed(c.label)}>
                      {m.revoke}
                    </button>
                  )}
                </div>
                {c.state !== "active" && <p className="small">{reason[c.state === "expired" ? "expired" : (c.revokeReason ?? "owner")]}{c.endedAt && <span className="muted"> {date(c.endedAt)}</span>}</p>}
                <p className="muted small">{m.toolSelfReported(c.clientName)}</p>
                <dl className="connected-tool-facts muted small">
                  <dt>{m.toolConnected}</dt>
                  <dd>{date(c.createdAt)}</dd>
                  <dt>{m.toolLastConnected}</dt>
                  <dd>{relativeTime(c.lastConnectedAt)}</dd>
                  <dt>{m.toolLastUpload}</dt>
                  <dd>{c.lastUploadAt ? relativeTime(c.lastUploadAt) : m.toolNever}</dd>
                  <dt>{m.toolUploads24h}</dt>
                  <dd>{c.uploadsLast24h}</dd>
                  {c.state === "active" && (
                    <>
                      <dt>{m.toolExpires}</dt>
                      <dd>{date(c.expiresAt)}</dd>
                    </>
                  )}
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
