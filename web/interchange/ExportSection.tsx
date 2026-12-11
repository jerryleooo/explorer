import { useState } from "react";

/**
 * Export choices (#16 §5, §10): a Snapshot of the accepted map, a whole-workspace Archive, and the legacy JSON. Each is a plain
 * GET download, so the browser's own download flow and Access session do the work. The Archive carries the full text of every
 * source, drafts and review history, so it stays disabled until the person says they know that (the same `acknowledgeSensitive`
 * guard the API enforces).
 */
export function ExportSection() {
  const [layout, setLayout] = useState(false);
  const [ack, setAck] = useState(false);
  const snapshot = `/api/interchange/snapshot?revision=head${layout ? "&layout=1" : ""}`;
  return (
    <section className="data-section" aria-labelledby="export-heading">
      <h2 id="export-heading">Export</h2>
      <div className="data-card">
        <h3>Map snapshot</h3>
        <p className="muted">The accepted map as an open, portable file (<code>.egf.json</code>): claims, links, evidence and the sources they cite. Open proposals and review history are not included.</p>
        <label className="data-check">
          <input type="checkbox" checked={layout} onChange={(e) => setLayout(e.target.checked)} /> Include where nodes are placed on the map
        </label>
        <a className="btn primary" href={snapshot} download data-testid="export-snapshot">
          Download snapshot
        </a>
      </div>
      <div className="data-card">
        <h3>Full archive</h3>
        <p className="muted">Everything needed to rebuild this workspace elsewhere: history, proposals, review log and the <strong>full text of every source</strong>. Treat the file as private.</p>
        <label className="data-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="archive-ack" /> I understand this file contains all my source text and drafts
        </label>
        {ack ? (
          <a className="btn" href="/api/interchange/archive?acknowledgeSensitive=1" download data-testid="export-archive">
            Download archive (.egf.zip)
          </a>
        ) : (
          <button className="btn" disabled data-testid="export-archive">
            Download archive (.egf.zip)
          </button>
        )}
      </div>
      <div className="data-card">
        <h3>Legacy JSON</h3>
        <p className="muted">The original single-file export (version 1), kept for tools that already read it.</p>
        <a className="btn ghost" href="/api/export" download data-testid="export-legacy">
          Download legacy JSON
        </a>
      </div>
    </section>
  );
}
