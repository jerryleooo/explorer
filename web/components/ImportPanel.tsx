import { useRef, useState, type DragEvent } from "react";
import { useNavigate } from "react-router";
import { importStaged, type StagedFile } from "../../src/domain/batchImport";
import { SOURCE_ORIGINS, type Proposal, type SourceOrigin } from "../../src/domain/types";
import { api } from "../api";
import { inputPath, watchInteraction } from "../diff/arrival";
import { SOURCE_ORIGIN_LABEL, guessSourceKind } from "../labels";
import { usePerspective } from "../perspective";
import { useStore } from "../store";
import { CapturePanel } from "./CapturePanel";

const ACCEPTED = ".md,.markdown,.txt,.text";
const ORIGIN_OPTIONS = ["unknown", ...SOURCE_ORIGINS.filter((o) => o !== "unknown")] as const;

function OriginOptions() {
  return ORIGIN_OPTIONS.map((o) => (
    <option key={o} value={o}>{SOURCE_ORIGIN_LABEL[o]}</option>
  ));
}

const noChangeNotice = (proposals: Proposal[]) =>
  `No new knowledge changes detected in ${proposals.map((p) => `“${p.sourceName}”`).join(", ")}.`;

export function ImportPanel({ domains, showCapture = true }: { domains: string[]; showCapture?: boolean }) {
  const { aiExtraction, refresh, setNotice, setArrival } = useStore();
  const navigate = useNavigate();
  const { withPerspective } = usePerspective();
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [origin, setOrigin] = useState<SourceOrigin>("unknown");
  const [useAi, setUseAi] = useState(true);
  const extractor = aiExtraction && useAi ? "ai" : "structural";

  // The ref mirrors the staged list so an in-flight import sees files added or removed since it started.
  const [staged, setStagedState] = useState<StagedFile[]>([]);
  const stagedRef = useRef<StagedFile[]>([]);
  const nextId = useRef(0);
  const setStaged = (update: (files: StagedFile[]) => StagedFile[]) => {
    stagedRef.current = update(stagedRef.current);
    setStagedState(stagedRef.current);
  };

  // One key per identical request, so retrying after a lost response replays instead of importing twice.
  const retryKeys = useRef(new Map<string, string>());
  const retryKey = (file: StagedFile) => {
    const request = JSON.stringify([file.id, file.origin, domain, extractor]);
    const key = retryKeys.current.get(request) ?? crypto.randomUUID();
    retryKeys.current.set(request, key);
    return key;
  };

  const importOne = (s: { name: string; content: string }, sourceOrigin: SourceOrigin, index: number, total: number, key?: string) => {
    setBusy(`${extractor === "ai" ? "Reading" : "Structuring"} ${s.name}${total > 1 ? ` (${index + 1}/${total})` : ""}…`);
    return api.importSource(
      {
        kind: guessSourceKind(s.name, s.content),
        origin: sourceOrigin,
        name: s.name,
        content: s.content,
        domain: domain || undefined,
        extractor,
      },
      key,
    );
  };

  /** One file or pasted text: imported straight away with the panel's origin. */
  const importNow = async (source: { name: string; content: string }) => {
    let proposal: Proposal | null = null;
    const interrupted = watchInteraction();
    let busyElsewhere = false;
    try {
      proposal = await importOne(source, origin, 0, 1);
    } catch (e) {
      setNotice(`Import failed: ${(e as Error).message}`);
    } finally {
      setBusy(null);
      try {
        await refresh();
      } finally {
        busyElsewhere = interrupted();
      }
    }
    if (!proposal) return;
    if (proposal.status === "no_change") setNotice(noChangeNotice([proposal]));
    // Opening the proposal would throw away files still waiting here.
    else if (stagedRef.current.length) setNotice(`Imported ${source.name}; it is waiting for your review. Your staged files are still here.`);
    else if (busyElsewhere) setArrival(proposal);
    else navigate(withPerspective(inputPath(proposal.id)));
  };

  const importBatch = async () => {
    const interrupted = watchInteraction();
    let last: Proposal | undefined;
    let busyElsewhere = false;
    try {
      const files = stagedRef.current;
      const { imported, failures } = await importStaged(
        files,
        (file, i) => importOne(file, file.origin, i, files.length, retryKey(file)),
        (file) => setStaged((current) => current.filter((f) => f.id !== file.id)),
      );
      setBusy(null);
      const notices: string[] = [];
      if (failures.length) {
        const named = failures.map((f) => `${f.file.name} (${f.message})`).join(", ");
        notices.push(`Import failed: ${named}. Imported ${imported.length} of ${files.length}; failed files are still staged.`);
      }
      const unchanged = imported.filter((p) => p.status === "no_change");
      if (unchanged.length) notices.push(noChangeNotice(unchanged));
      if (notices.length) setNotice(notices.join(" "));
      await refresh();
      last = imported.filter((p) => p.status !== "no_change").at(-1);
    } finally {
      busyElsewhere = interrupted();
    }
    if (last && stagedRef.current.length === 0) {
      if (busyElsewhere) setArrival(last);
      else navigate(withPerspective(inputPath(last.id)));
    }
  };

  const onFiles = async (files: FileList | File[] | null) => {
    const list = [...(files ?? [])];
    const unsupported = list.filter((f) => !/\.(md|markdown|txt|text)$/i.test(f.name));
    if (unsupported.length) setNotice(`Not supported yet: ${unsupported.map((f) => f.name).join(", ")} — Markdown and plain text only for now.`);
    const readable = list.filter((f) => !unsupported.includes(f));
    const sources = await Promise.all(readable.map(async (f) => ({ name: f.name, content: await f.text() })));
    // A batch is staged so each file can get its own origin; later additions join it.
    if (sources.length === 1 && stagedRef.current.length === 0) await importNow(sources[0]!);
    else if (sources.length) setStaged((current) => [...current, ...sources.map((s) => ({ ...s, id: nextId.current++, origin }))]);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) void onFiles(e.dataTransfer.files);
    else {
      const text = e.dataTransfer.getData("text/plain");
      if (text) {
        setPasting(true);
        setPasted(text);
      }
    }
  };

  return (
    <section className="import">
      <div
        className={`dropzone${dragging ? " dragging" : ""}${busy ? " busy" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        onClick={() => !busy && !pasting && fileInput.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && fileInput.current?.click()}
      >
        {busy ? (
          <>
            <div className="spinner" aria-hidden />
            <p className="dz-title">{busy}</p>
            <p className="muted">Reconstructing questions, hypotheses, evidence and frontiers</p>
          </>
        ) : (
          <>
            <p className="dz-title">Drop in what you've explored</p>
            <p className="muted">Markdown · notes · AI conversations · plain text</p>
            <p className="muted small">You get back a map of where your thinking has been — and where to go next.</p>
          </>
        )}
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPTED}
          multiple
          hidden
          onChange={(e) => {
            // Copy before clearing: clearing lets the same files be picked again after Cancel.
            const picked = [...(e.target.files ?? [])];
            e.target.value = "";
            void onFiles(picked);
          }}
        />
      </div>

      <div className="import-options">
        <button className="btn ghost small" onClick={() => setPasting((p) => !p)} disabled={Boolean(busy)}>
          {pasting ? "Hide paste box" : "Paste text instead"}
        </button>
        <select
          value={origin}
          onChange={(e) => setOrigin(e.target.value as SourceOrigin)}
          aria-label="Source origin"
          className="small-input"
          title="Whose perspective this source represents"
        >
          <OriginOptions />
        </select>
        <input list="domain-options" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="Domain (optional)" className="small-input" />
        <datalist id="domain-options">
          {domains.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
        {aiExtraction ? (
          <label className="switch small">
            <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
            <span>AI extraction (agentaab)</span>
          </label>
        ) : (
          <span className="muted small" title="Set AGENTAAB_BUSINESS_SLUG and AGENTAAB_RUNTIME_TOKEN on the Worker to enable AI extraction">
            Structural import · AI extraction not configured
          </span>
        )}
      </div>

      {staged.length > 0 && (
        <div className="staged" role="group" aria-label="Files to import">
          <ul className="plain staged-list">
            {staged.map((file) => (
              <li key={file.id} className="row">
                <span className="grow truncate" title={file.name}>{file.name}</span>
                <span className="muted small">{guessSourceKind(file.name, file.content)}</span>
                <select
                  value={file.origin}
                  onChange={(e) => {
                    const next = e.target.value as SourceOrigin;
                    setStaged((current) => current.map((f) => (f.id === file.id ? { ...f, origin: next } : f)));
                  }}
                  aria-label={`Source origin for ${file.name}`}
                  className="small-input"
                  disabled={Boolean(busy)}
                >
                  <OriginOptions />
                </select>
              </li>
            ))}
          </ul>
          <div className="row wrap">
            <select
              value=""
              onChange={(e) => {
                const next = e.target.value as SourceOrigin;
                setStaged((current) => current.map((f) => ({ ...f, origin: next })));
              }}
              aria-label="Apply origin to all files"
              className="small-input"
              disabled={Boolean(busy)}
            >
              <option value="" disabled>Apply to all…</option>
              <OriginOptions />
            </select>
            <span className="grow" />
            <button className="btn ghost small" type="button" onClick={() => setStaged(() => [])} disabled={Boolean(busy)}>
              Cancel
            </button>
            <button className="btn primary small" type="button" onClick={() => void importBatch()} disabled={Boolean(busy)}>
              Import {staged.length} {staged.length === 1 ? "file" : "files"}
            </button>
          </div>
        </div>
      )}

      {pasting && (
        <form
          className="paste stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (pasted.trim()) void importNow({ name: name || "Pasted text", content: pasted }).then(() => setPasted(""));
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. “ChatGPT — USDC arbitrage, 30 Oct”" />
          <textarea rows={8} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="Paste notes, a research report or an AI conversation…" />
          <div className="row">
            <button className="btn primary" type="submit" disabled={!pasted.trim() || Boolean(busy)}>Build exploration map</button>
          </div>
        </form>
      )}
      {showCapture && <CapturePanel />}
    </section>
  );
}
