import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { SOURCE_ORIGINS, type Source, type SourceOrigin, type SourcePatchResult } from "../../src/domain/types";
import { ApiError, api } from "../api";
import { SourceDetailRows } from "../components/SourceDetails";
import { SOURCE_ORIGIN_LABEL, relativeTime } from "../labels";
import { useStore } from "../store";

export function SourcePage() {
  const { sourceId = "" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const highlight = useRef<HTMLDivElement>(null);
  const [start, end] = (params.get("lines") ?? "").split("-").map(Number);

  useEffect(() => {
    api.source(sourceId).then(setSource, (e: Error) => setError(e.message));
  }, [sourceId]);
  useEffect(() => {
    highlight.current?.scrollIntoView({ block: "center" });
  }, [source]);

  if (error) return <main className="page"><p>{error}</p></main>;
  if (!source) return <main className="page"><p className="muted">Loading source…</p></main>;
  const lines = source.content.replace(/\r\n?/g, "\n").split("\n");
  const inRange = (n: number) => start !== undefined && n >= start && n <= (end || start);

  return (
    <main className="page source-page">
      <button className="btn ghost small" onClick={() => navigate(-1)}>← Back</button>
      <h2>{source.name}</h2>
      <p className="muted small">
        {source.kind} · {SOURCE_ORIGIN_LABEL[source.origin]} · imported {relativeTime(source.createdAt)} · {lines.length} lines
      </p>
      {editing ? (
        <EditSourceDetails
          source={source}
          onSaved={(saved) => {
            setSource(saved);
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <dl className="facts source-details">
            <SourceDetailRows source={source} />
          </dl>
          <button className="btn small" type="button" onClick={() => setEditing(true)}>Edit source details</button>
        </>
      )}
      <div className="source-text">
        {lines.map((line, i) => (
          <div key={i} ref={i + 1 === start ? highlight : undefined} className={inRange(i + 1) ? "line hl" : "line"}>
            <span className="ln">{i + 1}</span>
            <span className="lt">{line || " "}</span>
          </div>
        ))}
      </div>
    </main>
  );
}

/** Origin and citation details. The source text is never editable, and nodes follow the origin only when asked. */
function EditSourceDetails({ source, onSaved, onCancel }: { source: Source; onSaved: (source: Source) => void; onCancel: () => void }) {
  const { refresh } = useStore();
  const [form, setForm] = useState({
    origin: source.origin,
    author: source.author ?? "",
    publisher: source.publisher ?? "",
    originalUrl: source.originalUrl ?? "",
    publishedAt: source.publishedAt ?? "",
    reason: "",
  });
  const [reapply, setReapply] = useState(false);
  const [preview, setPreview] = useState<SourcePatchResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const originChanged = form.origin !== source.origin;

  // The count is asked of the server, never guessed: it is what the real request will change.
  useEffect(() => {
    setPreview(null);
    if (!originChanged) {
      setReapply(false);
      return;
    }
    let live = true;
    api.updateSource(source.id, { origin: form.origin, reapplyToNodes: true, dryRun: true }).then(
      (result) => live && setPreview(result),
      (e: Error) => live && setMessage(e.message),
    );
    return () => {
      live = false;
    };
  }, [source.id, form.origin, originChanged]);

  const others = preview ? Object.entries(preview.skipped).reduce((n, [key, count]) => (key === "unchanged" ? n : n + count), 0) : 0;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const result = await api.updateSource(source.id, {
        ...(originChanged ? { origin: form.origin } : {}),
        author: form.author || null,
        publisher: form.publisher || null,
        originalUrl: form.originalUrl || null,
        publishedAt: form.publishedAt || null,
        ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
        ...(originChanged && reapply ? { reapplyToNodes: true } : {}),
        ...(preview ? { expected: preview.expected } : {}),
      });
      await refresh();
      onSaved(result.source);
    } catch (err) {
      if (err instanceof ApiError && (err.code === "STALE_SOURCE" || err.code === "STALE_HEAD") && err.details) {
        setPreview(err.details as unknown as SourcePatchResult);
        setMessage("The map changed while you were editing. Review the updated count, then save again.");
      } else {
        setMessage((err as Error).message);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="stack edit-source" onSubmit={save} aria-label="Edit source details">
      <label className="field">
        <span>Origin</span>
        <select aria-label="Source origin" value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value as SourceOrigin })}>
          {SOURCE_ORIGINS.map((o) => (
            <option key={o} value={o}>{SOURCE_ORIGIN_LABEL[o]}</option>
          ))}
        </select>
      </label>
      {originChanged && preview && (
        <label className="row">
          <input type="checkbox" checked={reapply} onChange={(e) => setReapply(e.target.checked)} disabled={preview.updatedNodeIds.length === 0} />
          <span>
            Also update {preview.updatedNodeIds.length} node{preview.updatedNodeIds.length === 1 ? "" : "s"} whose perspective came only from this
            source's classification ({others} other{others === 1 ? "" : "s"} keep their own attribution)
          </span>
        </label>
      )}
      <label className="field">
        <span>Author</span>
        <input value={form.author} maxLength={200} onChange={(e) => setForm({ ...form, author: e.target.value })} />
      </label>
      <label className="field">
        <span>Publisher</span>
        <input value={form.publisher} maxLength={200} onChange={(e) => setForm({ ...form, publisher: e.target.value })} />
      </label>
      <label className="field">
        <span>Original link (saved, never fetched)</span>
        <input type="url" value={form.originalUrl} maxLength={2048} onChange={(e) => setForm({ ...form, originalUrl: e.target.value })} placeholder="https://" />
      </label>
      <label className="field">
        <span>Published (YYYY, YYYY-MM or YYYY-MM-DD)</span>
        <input value={form.publishedAt} onChange={(e) => setForm({ ...form, publishedAt: e.target.value })} placeholder="2026-11" />
      </label>
      <label className="field">
        <span>Reason (optional)</span>
        <input value={form.reason} maxLength={280} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
      </label>
      {message && <p className="notice small" role="alert">{message}</p>}
      <div className="row">
        <button className="btn primary" type="submit" disabled={saving}>Save details</button>
        <button className="btn ghost" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
