import { useRef, useState, type DragEvent } from "react";
import { useNavigate } from "react-router";
import { importStaged, type StagedFile } from "../../src/domain/batchImport";
import { SOURCE_ORIGINS, type Proposal, type SourceOrigin } from "../../src/domain/types";
import { api } from "../api";
import { inputPath, watchInteraction } from "../diff/arrival";
import { SOURCE_ORIGIN_LABEL, guessSourceKind } from "../labels";
import { getMessages, useMessages } from "../messages";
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

const noChangeNotice = (proposals: Proposal[]) => getMessages().noChangeNotice(proposals.map((p) => `“${p.sourceName}”`).join(", "));

export function ImportPanel({ domains, showCapture = true, attachTo, onImported }: {
  domains: string[];
  showCapture?: boolean;
  /** Expand what is imported under this node instead of as a separate map. */
  attachTo?: { id: string; domain: string };
  /** Everything was imported and its draft is ready to review. */
  onImported?: () => void;
}) {
  const { aiExtraction, refresh, setNotice, setArrival } = useStore();
  const m = useMessages();
  const navigate = useNavigate();
  const { withPerspective } = usePerspective();
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [name, setName] = useState("");
  const [domain, setDomain] = useState(attachTo?.domain ?? "");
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
    {
      const pos = total > 1 ? ` (${index + 1}/${total})` : "";
      setBusy(extractor === "ai" ? m.readingFile(s.name, pos) : m.structuringFile(s.name, pos));
    }
    return api.importSource(
      {
        kind: guessSourceKind(s.name, s.content),
        origin: sourceOrigin,
        name: s.name,
        content: s.content,
        domain: domain || undefined,
        ...(attachTo ? { attachToNodeId: attachTo.id } : {}),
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
      setNotice(m.importFailed((e as Error).message));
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
    else if (stagedRef.current.length) setNotice(m.importedWaiting(source.name));
    else {
      onImported?.();
      if (busyElsewhere) setArrival(proposal);
      else navigate(withPerspective(inputPath(proposal.id)));
    }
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
        notices.push(m.importBatchFailed(named, imported.length, files.length));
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
      onImported?.();
      if (busyElsewhere) setArrival(last);
      else navigate(withPerspective(inputPath(last.id)));
    }
  };

  const onFiles = async (files: FileList | File[] | null) => {
    const list = [...(files ?? [])];
    const unsupported = list.filter((f) => !/\.(md|markdown|txt|text)$/i.test(f.name));
    if (unsupported.length) setNotice(m.notSupportedYet(unsupported.map((f) => f.name).join(", ")));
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
            <p className="muted">{m.reconstructing}</p>
          </>
        ) : (
          <>
            <p className="dz-title">{m.dropTitle}</p>
            <p className="muted">{m.dropKinds}</p>
            <p className="muted small">{attachTo ? m.addDocumentPromise : m.dropPromise}</p>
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
          {pasting ? m.hidePasteBox : m.pasteInstead}
        </button>
        <select
          value={origin}
          onChange={(e) => setOrigin(e.target.value as SourceOrigin)}
          aria-label={m.sourceOrigin}
          className="small-input"
          title={m.sourceOriginTitle}
        >
          <OriginOptions />
        </select>
        <input list="domain-options" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={m.domainOptional} className="small-input" />
        <datalist id="domain-options">
          {domains.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
        {aiExtraction ? (
          <label className="switch small">
            <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
            <span>{m.aiExtractionSwitch}</span>
          </label>
        ) : (
          <span className="muted small" title={m.structuralNotConfiguredTitle}>
            {m.structuralNotConfigured}
          </span>
        )}
      </div>

      {staged.length > 0 && (
        <div className="staged" role="group" aria-label={m.filesToImport}>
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
                  aria-label={m.originFor(file.name)}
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
              aria-label={m.applyOriginAll}
              className="small-input"
              disabled={Boolean(busy)}
            >
              <option value="" disabled>{m.applyToAll}</option>
              <OriginOptions />
            </select>
            <span className="grow" />
            <button className="btn ghost small" type="button" onClick={() => setStaged(() => [])} disabled={Boolean(busy)}>
              {m.cancel}
            </button>
            <button className="btn primary small" type="button" onClick={() => void importBatch()} disabled={Boolean(busy)}>
              {m.importFiles(staged.length)}
            </button>
          </div>
        </div>
      )}

      {pasting && (
        <form
          className="paste stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (pasted.trim()) void importNow({ name: name || m.pastedName, content: pasted }).then(() => setPasted(""));
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={m.pasteNamePlaceholder} />
          <textarea rows={8} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={m.pastePlaceholder} />
          <div className="row">
            <button className="btn primary" type="submit" disabled={!pasted.trim() || Boolean(busy)}>{m.buildMap}</button>
          </div>
        </form>
      )}
      {showCapture && <CapturePanel />}
    </section>
  );
}
