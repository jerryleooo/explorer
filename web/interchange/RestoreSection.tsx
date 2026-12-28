import { useRef, useState } from "react";
import { useMessages } from "../messages";
import { useStore } from "../store";
import { InterchangeError, isZip, restoreArchive, type RestoreResult } from "./client";

/**
 * Restore (#16 §6): write a whole-workspace archive back into an EMPTY workspace. Unlike import it does not go through review,
 * so it asks for an explicit confirmation, and the server refuses a workspace that already has data.
 */
export function RestoreSection() {
  const m = useMessages();
  const { refresh } = useStore();
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RestoreResult | null>(null);
  // One key per file: retrying after a lost response replays the restore instead of writing twice.
  const key = useRef<{ id: string; for: string } | null>(null);

  const choose = async (f: File | undefined) => {
    setError(null);
    setResult(null);
    setConfirmed(false);
    if (!f) return setFile(null);
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!isZip(bytes)) {
      setFile(null);
      return setError(m.ixRestoreNeedsZip);
    }
    setFile({ name: f.name, bytes });
  };
  const run = async () => {
    if (!file) return;
    const identity = `${file.name}:${file.bytes.length}`;
    if (key.current?.for !== identity) key.current = { id: crypto.randomUUID(), for: identity };
    setBusy(true);
    setError(null);
    try {
      setResult(await restoreArchive(file.bytes, key.current.id));
      setConfirmed(false);
    } catch (e) {
      setError(e instanceof InterchangeError ? [e.message, ...e.problem.errors.slice(0, 3).map((d) => `${d.code}: ${d.message}`)].join(" — ") : m.ixRestoreFailed);
    } finally {
      setBusy(false);
    }
    // The restore is done; a failed reload of the map must not read as a failed restore.
    await refresh().catch(() => undefined);
  };
  return (
    <section className="data-section" aria-labelledby="restore-heading">
      <h2 id="restore-heading">{m.ixRestoreHeading}</h2>
      <div className="data-card">
        <p className="muted">{m.ixRestoreIntro}</p>
        <input type="file" accept=".zip,application/zip" aria-label={m.ixArchiveToRestore} data-testid="restore-file" onChange={(e) => void choose(e.target.files?.[0])} />
        {file && <p className="muted" data-testid="restore-file-name">{file.name}</p>}
        <label className="data-check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="restore-confirm" /> {m.ixRestoreConfirm}</label>
        {error && <p className="data-error" role="alert" data-testid="restore-error">{error}</p>}
        {result && (
          <p role="status" data-testid="restore-done">
            {result.replayed ? m.ixReplayed : m.ixRestored} {Object.entries(result.counts).filter(([, v]) => v > 0).map(([k, v]) => `${v} ${k}`).join(", ")}.
          </p>
        )}
        <button className="btn primary" disabled={!file || !confirmed || busy} onClick={() => void run()} data-testid="restore-submit">{busy ? m.ixRestoring : m.ixRestore}</button>
      </div>
    </section>
  );
}
