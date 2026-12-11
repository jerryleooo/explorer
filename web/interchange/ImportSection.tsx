import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { InterchangeError, importFile, previewFile, type Preview } from "./client";

/**
 * Reviewed import (#16 §7): choose a file, see what it is and what it would propose (a dry run that writes nothing), then
 * import it. Importing creates ONE draft proposal and accepts nothing; the review happens in the Diff Workspace.
 */
export function ImportSection() {
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [ignoreLayout, setIgnoreLayout] = useState(false);
  const [rebase, setRebase] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"check" | "import" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Only the newest check may update the page: a slow earlier response must not overwrite it.
  const checkId = useRef(0);
  // One key per (file, options): retrying after a lost response replays the import instead of doing it twice.
  const key = useRef<{ id: string; for: string } | null>(null);

  const options = { ignoreLayout, rebaseToCurrentHead: rebase };
  const check = async (bytes: Uint8Array, opts = options) => {
    const mine = ++checkId.current;
    setBusy("check");
    setError(null);
    setDone(null);
    try {
      const p = await previewFile(bytes, opts);
      if (mine === checkId.current) setPreview(p);
    } catch (e) {
      if (mine !== checkId.current) return;
      setPreview(null);
      setError(e instanceof InterchangeError ? e.message : "The file could not be checked.");
    } finally {
      if (mine === checkId.current) setBusy(null);
    }
  };
  const choose = async (f: File | undefined) => {
    setPreview(null);
    setError(null);
    setDone(null);
    if (!f) {
      checkId.current++;
      setBusy(null);
      return setFile(null);
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    setFile({ name: f.name, bytes });
    await check(bytes);
  };
  const change = (next: { ignoreLayout?: boolean; rebase?: boolean }) => {
    const opts = { ignoreLayout: next.ignoreLayout ?? ignoreLayout, rebaseToCurrentHead: next.rebase ?? rebase };
    setIgnoreLayout(opts.ignoreLayout);
    setRebase(opts.rebaseToCurrentHead);
    if (file) void check(file.bytes, opts);
  };
  const doImport = async () => {
    if (!file) return;
    const identity = `${file.name}:${file.bytes.length}:${ignoreLayout}:${rebase}`;
    if (key.current?.for !== identity) key.current = { id: crypto.randomUUID(), for: identity };
    setBusy("import");
    setError(null);
    try {
      const result = await importFile(file.bytes, options, key.current.id);
      if (result.job.status === "no_change") {
        setPreview(null);
        setError(null);
        setDone("Nothing new in this file.");
        return;
      }
      navigate(`/proposals/${result.proposal.id}`);
    } catch (e) {
      setError(e instanceof InterchangeError ? [e.message, ...e.problem.errors.slice(0, 5).map((d) => `${d.code}: ${d.message}`)].join(" — ") : "The import failed.");
    } finally {
      setBusy(null);
    }
  };
  const errors = preview?.diagnostics.filter((d) => d.severity === "error") ?? [];
  const needsRebase = errors.some((d) => d.code === "BASE_REVISION_UNKNOWN");
  const canImport = preview?.valid === true && busy === null && file !== null;

  return (
    <section className="data-section" aria-labelledby="import-heading">
      <h2 id="import-heading">Import</h2>
      <div className="data-card">
        <p className="muted">Bring in a snapshot, a patch, a full archive or an older JSON export. Nothing is added to your map directly: the file becomes one set of proposed changes that you review first.</p>
        <input ref={input} type="file" accept=".json,.zip,application/json,application/zip" aria-label="File to import" data-testid="import-file" onChange={(e) => void choose(e.target.files?.[0])} />
        {file && <p className="muted" data-testid="import-file-name">{file.name}</p>}
        <label className="data-check"><input type="checkbox" checked={ignoreLayout} onChange={(e) => change({ ignoreLayout: e.target.checked })} /> Ignore the file's node positions</label>
        {(needsRebase || rebase) && (
          <label className="data-check" data-testid="import-rebase">
            <input type="checkbox" checked={rebase} onChange={(e) => change({ rebase: e.target.checked })} /> Review this patch against the current map (it was written against a version this workspace does not have)
          </label>
        )}
        {busy === "check" && <p className="muted" role="status">Checking the file…</p>}
        {error && <p className="data-error" role="alert" data-testid="import-error">{error}</p>}
        {done && <p role="status" data-testid="import-done">{done}</p>}
        {preview && (
          <div className="data-preview" data-testid="import-preview">
            <p>
              <strong>{preview.valid ? "Ready to import" : "This file cannot be imported"}</strong>
              {preview.kind ? ` — ${preview.kind.replace("_", " ")}${preview.formatVersion ? ` (${preview.formatVersion})` : ""}` : ""}
            </p>
            <p className="muted">{Object.entries(preview.counts).map(([k, v]) => `${v} ${k}`).join(", ")}</p>
            {preview.preview && (
              <p data-testid="import-ops">
                Would propose: {Object.entries(preview.preview.operations).map(([k, v]) => `${v} × ${k.replaceAll("_", " ")}`).join(", ") || "no changes"}
                {preview.preview.newSources > 0 ? `, ${preview.preview.newSources} new source(s)` : ""}.
              </p>
            )}
            {preview.previewNote && <p className="muted">{preview.previewNote}</p>}
            {preview.diagnostics.length > 0 && (
              <ul className="data-diagnostics">
                {preview.diagnostics.slice(0, 20).map((d, i) => (
                  <li key={i} className={d.severity === "error" ? "data-error" : "muted"}>{d.code}{d.path ? ` ${d.path}` : ""}: {d.message}</li>
                ))}
                {preview.diagnostics.length > 20 && <li className="muted">…and {preview.diagnostics.length - 20} more</li>}
              </ul>
            )}
            {preview.lossReport.length > 0 && (
              <details>
                <summary>What is not carried over ({preview.lossReport.length})</summary>
                <ul>{preview.lossReport.map((l, i) => <li key={i} className="muted">{l.message}</li>)}</ul>
              </details>
            )}
          </div>
        )}
        <button className="btn primary" disabled={!canImport} onClick={() => void doImport()} data-testid="import-submit">
          {busy === "import" ? "Importing…" : "Import for review"}
        </button>
      </div>
    </section>
  );
}
