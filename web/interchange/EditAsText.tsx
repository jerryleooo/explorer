import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { inputPath } from "../diff/arrival";
import { useMessages } from "../messages";
import { useStore } from "../store";
import { InterchangeError } from "./client";
import { PreviewStaleError, createReview, exportText, previewText, type EgdlProfile, type TextDiagnostic, type TextPreview } from "./egdlClient";

const LINE_HEIGHT = 18;

const ATTEMPTS = "explorer.egdl.attempts";
/** The unconfirmed attempt for this exact text (persisted, so it survives a reload), or a fresh one. */
function attemptKey(text: string): { key: string; done: () => void } {
  let store: Record<string, string> = {};
  try {
    store = JSON.parse(localStorage.getItem(ATTEMPTS) ?? "{}") as Record<string, string>;
  } catch {
    /* an unreadable store only loses crash recovery */
  }
  const id = `${text.length}:${hash32(text)}`;
  const key = store[id] ?? `edit-text-${crypto.randomUUID()}`;
  store[id] = key;
  const keep = Object.entries(store).slice(-20);
  try {
    localStorage.setItem(ATTEMPTS, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* storage may be unavailable */
  }
  return {
    key,
    done: () => {
      try {
        const now = JSON.parse(localStorage.getItem(ATTEMPTS) ?? "{}") as Record<string, string>;
        delete now[id];
        localStorage.setItem(ATTEMPTS, JSON.stringify(now));
      } catch {
        /* nothing to clean */
      }
    },
  };
}

function hash32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

/**
 * "Edit as text" (#17 §6.3): export the persisted graph as EGDL, edit it, preview the real diff (writes nothing) and
 * explicitly create a review. Nothing is committed from here: the review lives in the Diff Workspace (#7).
 */
export function EditAsText({ selectedNodeId, onClose }: { selectedNodeId?: string; onClose: () => void }) {
  const m = useMessages();
  const navigate = useNavigate();
  const { setNotice } = useStore();
  const [profile, setProfile] = useState<EgdlProfile>("readable");
  const [scope, setScope] = useState<"all" | "selection">("all");
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"preview" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ result: TextPreview; text: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  // A request token per export, and a mounted flag: a late response must never replace newer text or act for a closed panel.
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    setPreview(null);
    try {
      const next = await exportText(profile, scope === "selection" && selectedNodeId ? { roots: [selectedNodeId], depth: 1 } : {});
      if (seq !== loadSeq.current) return;
      setText(next.text);
      setLoaded(next.text);
    } catch (e) {
      if (seq === loadSeq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [profile, scope, selectedNodeId]);
  useEffect(() => void load(), [load]);

  const lineCount = useMemo(() => text.split("\n").length, [text]);
  const current = preview && preview.text === text ? preview.result : null;
  const errors = (current?.diagnostics ?? []).filter((d) => d.severity === "error");
  const loadedHead = /^revision (\d+)/m.exec(loaded)?.[1];
  const canCreate = Boolean(current?.previewDigest) && current!.valid && errors.length === 0 && busy === null;

  const jump = (d: TextDiagnostic) => {
    const loc = d.location;
    const el = area.current;
    if (!loc || !el) return;
    const lines = text.split("\n");
    let offset = 0;
    for (let i = 0; i < loc.line - 1 && i < lines.length; i++) offset += lines[i]!.length + 1;
    const start = offset + Math.max(0, loc.column - 1);
    el.focus();
    el.setSelectionRange(start, loc.endLine === loc.line && loc.endColumn ? offset + loc.endColumn - 1 : start);
    el.scrollTop = Math.max(0, (loc.line - 3) * LINE_HEIGHT);
  };

  const runPreview = async () => {
    setBusy("preview");
    setError(null);
    try {
      const result = await previewText(text);
      if (mounted.current) setPreview({ result, text });
    } catch (e) {
      if (mounted.current) setError(e instanceof InterchangeError ? e.message : String(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const create = async () => {
    if (!current?.previewDigest) return;
    setBusy("create");
    setError(null);
    // One key per explicit attempt, kept until the server confirms it: a refresh, a closed panel or a lost response retries the SAME
    // submission (the server recovers its receipt), while a later, deliberate submission of the same text is a new attempt.
    const attempt = attemptKey(text);
    try {
      const result = await createReview(text, current.previewDigest, attempt.key);
      attempt.done();
      if (result.job.status === "no_change") {
        setNotice(m.etNoChange);
        if (mounted.current) onClose();
        return;
      }
      if (!mounted.current) {
        // The panel was closed while the request was in flight: it still succeeded, so say so instead of navigating.
        setNotice(m.etCreatedWhileClosed);
        return;
      }
      onClose();
      navigate(inputPath(result.proposal.id));
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof PreviewStaleError) {
        setPreview({ result: e.preview, text });
        setError(m.etStale);
      } else setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const diffEntries = Object.entries(current?.diff ?? {}).filter(([, n]) => typeof n === "number" && n > 0);

  return (
    <div className="edit-text" data-testid="edit-text">
      <div className="row edit-text-controls">
        <label className="field">
          <span>{m.etProfile}</span>
          <select data-testid="edit-text-profile" value={profile} onChange={(e) => setProfile(e.target.value as EgdlProfile)} disabled={busy !== null || loading}>
            <option value="readable">{m.etReadable}</option>
            <option value="full">{m.etFull}</option>
          </select>
        </label>
        <label className="field">
          <span>{m.etScope}</span>
          <select data-testid="edit-text-scope" value={scope} onChange={(e) => setScope(e.target.value as "all" | "selection")} disabled={busy !== null || loading}>
            <option value="all">{m.etScopeAll}</option>
            <option value="selection" disabled={!selectedNodeId}>{m.etScopeSelection}</option>
          </select>
        </label>
        <button className="btn ghost small" type="button" onClick={() => void load()} disabled={busy !== null || loading} data-testid="edit-text-reload">{m.etReload}</button>
      </div>
      <p className="muted small">{m.etNote}</p>
      <div className="edit-text-editor">
        <div className="edit-text-gutter" ref={gutter} aria-hidden="true">
          {Array.from({ length: lineCount }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
        <textarea
          ref={area}
          data-testid="edit-text-area"
          aria-label={m.etTitle}
          spellCheck={false}
          wrap="off"
          readOnly={loading || busy !== null}
          value={loading ? "" : text}
          placeholder={loading ? m.etLoading : ""}
          onChange={(e) => setText(e.target.value)}
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
          }}
        />
      </div>
      {error && <p className="error small" role="alert" data-testid="edit-text-error">{error}</p>}
      {preview && preview.text !== text && <p className="muted small" data-testid="edit-text-outdated">{m.etNeedPreview}</p>}
      {current && (
        <div className="edit-text-preview" data-testid="edit-text-preview">
          <p>
            <strong>{current.valid && errors.length === 0 ? m.etValid : m.etInvalid}</strong> · {m.etStatus(current.status)}
            {current.head && loadedHead !== undefined && current.head.seq !== Number(loadedHead) ? <span data-testid="edit-text-head-moved"> · {m.etHeadMoved(Number(loadedHead), current.head.seq)}</span> : null}
          </p>
          {diffEntries.length > 0 && <p className="small" data-testid="edit-text-diff">{diffEntries.map(([k, n]) => `${m.etDiffKey(k)}: ${n}`).join(" · ")}</p>}
          {current.ops.length > 0 && (
            <ul className="small" data-testid="edit-text-ops">
              {current.ops.map((o) => (
                <li key={o.opId}>
                  <code>{o.opId}</code> {o.kind} — {m.etStatus(o.state)}
                  {o.conflict ? ` (${o.conflict.entityType} ${o.conflict.entityId} @ r${o.conflict.changedInSeq})` : ""}
                </li>
              ))}
            </ul>
          )}
          {current.lossReport.length > 0 && (
            <ul className="small muted">
              {current.lossReport.map((l, i) => (
                <li key={i}>{l.message}</li>
              ))}
            </ul>
          )}
          {current.diagnostics.length > 0 ? (
            <ul className="edit-text-diags" data-testid="edit-text-diags">
              {current.diagnostics.map((d, i) => (
                <li key={i} className={d.severity}>
                  <button type="button" className="link" disabled={!d.location} onClick={() => jump(d)}>
                    {d.location ? `${d.location.line}:${d.location.column}` : "—"}
                  </button>{" "}
                  <code>{d.code}</code> {d.message}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">{m.etNoProblems}</p>
          )}
        </div>
      )}
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
        <button className="btn ghost" type="button" onClick={onClose} data-testid="edit-text-discard">{m.etDiscard}</button>
        <button className="btn" type="button" onClick={() => void runPreview()} disabled={busy !== null || loading || text.trim() === ""} data-testid="edit-text-preview-btn">{busy === "preview" ? m.etPreviewing : m.etPreview}</button>
        <button className="btn primary" type="button" onClick={() => void create()} disabled={!canCreate} title={canCreate ? undefined : m.etNeedPreview} data-testid="edit-text-create">{busy === "create" ? m.etCreating : m.etCreate}</button>
      </div>
    </div>
  );
}
