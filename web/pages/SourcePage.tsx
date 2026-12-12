import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { SOURCE_ORIGINS, type Source, type SourceOrigin, type SourcePatchResult } from "../../src/domain/types";
import { ApiError, api } from "../api";
import { SourceDetailRows } from "../components/SourceDetails";
import { SOURCE_ORIGIN_LABEL, relativeTime } from "../labels";
import { useMessages } from "../messages";
import { useStore } from "../store";

export function SourcePage() {
  const { sourceId = "" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState<string | null>(null);
  const m = useMessages();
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
  if (!source) return <main className="page"><p className="muted">{m.loadingSource}</p></main>;
  const lines = source.content.replace(/\r\n?/g, "\n").split("\n");
  const inRange = (n: number) => start !== undefined && n >= start && n <= (end || start);

  return (
    <main className="page source-page">
      <button className="btn ghost small" onClick={() => navigate(-1)}>{m.back}</button>
      <h2>{source.name}</h2>
      <p className="muted small">
        {m.sourceMeta(source.kind, SOURCE_ORIGIN_LABEL[source.origin], relativeTime(source.createdAt), lines.length)}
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
          <button className="btn small" type="button" onClick={() => setEditing(true)}>{m.editSourceDetails}</button>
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
  const m = useMessages();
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
        setMessage(m.mapChangedWhileEditing);
      } else {
        setMessage((err as Error).message);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="stack edit-source" onSubmit={save} aria-label={m.editSourceDetails}>
      <label className="field">
        <span>{m.originField}</span>
        <select aria-label={m.sourceOrigin} value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value as SourceOrigin })}>
          {SOURCE_ORIGINS.map((o) => (
            <option key={o} value={o}>{SOURCE_ORIGIN_LABEL[o]}</option>
          ))}
        </select>
      </label>
      {originChanged && preview && (
        <label className="row">
          <input type="checkbox" checked={reapply} onChange={(e) => setReapply(e.target.checked)} disabled={preview.updatedNodeIds.length === 0} />
          <span>
            {m.alsoUpdateNodes(preview.updatedNodeIds.length, others)}
          </span>
        </label>
      )}
      <label className="field">
        <span>{m.srcAuthor}</span>
        <input value={form.author} maxLength={200} onChange={(e) => setForm({ ...form, author: e.target.value })} />
      </label>
      <label className="field">
        <span>{m.srcPublisher}</span>
        <input value={form.publisher} maxLength={200} onChange={(e) => setForm({ ...form, publisher: e.target.value })} />
      </label>
      <label className="field">
        <span>{m.originalLink}</span>
        <input type="url" value={form.originalUrl} maxLength={2048} onChange={(e) => setForm({ ...form, originalUrl: e.target.value })} placeholder="https://" />
      </label>
      <label className="field">
        <span>{m.publishedFormat}</span>
        <input value={form.publishedAt} onChange={(e) => setForm({ ...form, publishedAt: e.target.value })} placeholder="2026-11" />
      </label>
      <label className="field">
        <span>{m.reasonOptional}</span>
        <input value={form.reason} maxLength={280} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
      </label>
      {message && <p className="notice small" role="alert">{message}</p>}
      <div className="row">
        <button className="btn primary" type="submit" disabled={saving}>{m.saveDetails}</button>
        <button className="btn ghost" type="button" onClick={onCancel}>{m.cancel}</button>
      </div>
    </form>
  );
}
