import { useState } from "react";
import { useMessages } from "../messages";
import { downloadFile } from "./client";

/**
 * Export choices (#16 §5, §10): a Snapshot of the accepted map, a whole-workspace Archive, and the legacy JSON. The Archive
 * carries the full text of every source, drafts and review history, so it stays disabled until the person says they know
 * that (the same `acknowledgeSensitive` guard the API enforces). Downloads go through fetch so a refusal is shown here.
 */
export function ExportSection() {
  const m = useMessages();
  const [layout, setLayout] = useState(false);
  const [ack, setAck] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (id: string, url: string, name: string) => {
    setError(null);
    setBusy(id);
    try {
      await downloadFile(url, name);
    } catch (e) {
      setError(e instanceof Error ? e.message : m.ixDownloadFailed);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="data-section" aria-labelledby="export-heading">
      <h2 id="export-heading">{m.ixExport}</h2>
      {error && <p className="data-error" role="alert" data-testid="export-error">{error}</p>}
      <div className="data-card">
        <h3>{m.ixSnapshotTitle}</h3>
        <p className="muted">{m.ixSnapshotBefore}<code>.egf.json</code>{m.ixSnapshotAfter}</p>
        <label className="data-check">
          <input type="checkbox" checked={layout} onChange={(e) => setLayout(e.target.checked)} /> {m.ixIncludeLayout}
        </label>
        <button className="btn primary" disabled={busy !== null} data-testid="export-snapshot" onClick={() => run("snapshot", `/api/interchange/snapshot?revision=head${layout ? "&layout=1" : ""}`, "explorer-snapshot.egf.json")}>
          {m.ixDownloadSnapshot}
        </button>
      </div>
      <div className="data-card">
        <h3>{m.ixArchiveTitle}</h3>
        <p className="muted">{m.ixArchiveBefore}<strong>{m.ixArchiveStrong}</strong>{m.ixArchiveAfter}</p>
        <label className="data-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="archive-ack" /> {m.ixArchiveAck}
        </label>
        <button className="btn" disabled={!ack || busy !== null} data-testid="export-archive" onClick={() => run("archive", "/api/interchange/archive?acknowledgeSensitive=1", "explorer-archive.egf.zip")}>
          {m.ixDownloadArchive}
        </button>
      </div>
      <div className="data-card">
        <h3>{m.ixLegacyTitle}</h3>
        <p className="muted">{m.ixLegacyBody}</p>
        <button className="btn ghost" disabled={busy !== null} data-testid="export-legacy" onClick={() => run("legacy", "/api/export", "explorer-export.json")}>
          {m.ixDownloadLegacy}
        </button>
      </div>
    </section>
  );
}
