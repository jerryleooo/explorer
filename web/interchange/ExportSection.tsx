import { useState } from "react";
import { downloadFile } from "./client";

/**
 * Export choices (#16 §5, §10): a Snapshot of the accepted map, a whole-workspace Archive, and the legacy JSON. The Archive
 * carries the full text of every source, drafts and review history, so it stays disabled until the person says they know
 * that (the same `acknowledgeSensitive` guard the API enforces). Downloads go through fetch so a refusal is shown here.
 */
export function ExportSection() {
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
      setError(e instanceof Error ? e.message : "The download failed.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="data-section" aria-labelledby="export-heading">
      <h2 id="export-heading">Export</h2>
      {error && <p className="data-error" role="alert" data-testid="export-error">{error}</p>}
      <div className="data-card">
        <h3>Map snapshot</h3>
        <p className="muted">The accepted map as an open, portable file (<code>.egf.json</code>): claims, links, evidence and the sources they cite. Open proposals and review history are not included.</p>
        <label className="data-check">
          <input type="checkbox" checked={layout} onChange={(e) => setLayout(e.target.checked)} /> Include where nodes are placed on the map
        </label>
        <button className="btn primary" disabled={busy !== null} data-testid="export-snapshot" onClick={() => run("snapshot", `/api/interchange/snapshot?revision=head${layout ? "&layout=1" : ""}`, "explorer-snapshot.egf.json")}>
          Download snapshot
        </button>
      </div>
      <div className="data-card">
        <h3>Full archive</h3>
        <p className="muted">Everything needed to rebuild this workspace elsewhere: history, proposals, review log and the <strong>full text of every source</strong>. Treat the file as private.</p>
        <label className="data-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="archive-ack" /> I understand this file contains all my source text and drafts
        </label>
        <button className="btn" disabled={!ack || busy !== null} data-testid="export-archive" onClick={() => run("archive", "/api/interchange/archive?acknowledgeSensitive=1", "explorer-archive.egf.zip")}>
          Download archive (.egf.zip)
        </button>
      </div>
      <div className="data-card">
        <h3>Legacy JSON</h3>
        <p className="muted">The original single-file export (version 1), kept for tools that already read it.</p>
        <button className="btn ghost" disabled={busy !== null} data-testid="export-legacy" onClick={() => run("legacy", "/api/export", "explorer-export.json")}>
          Download legacy JSON
        </button>
      </div>
    </section>
  );
}
