import { Link } from "react-router";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { ConversationTurn } from "../../src/conversation/types";
import { SOURCE_ORIGINS, type SourceOrigin } from "../../src/domain/types";
import { ApiError, api, type SubmitTurnRequest } from "../api";
import { AddRelatedHint } from "../components/FirstRun";
import { useStore } from "../store";
import { answerAsTranscript, type AnswerPayload } from "./AnswerView";
import { emptyDraft, loadDraft, saveDraft, type ComposerDraft } from "./composerStore";
import { STRINGS, timeAgo, useLang, type Lang } from "./i18n";
import { TurnCard, isModified, originChip, type TurnActions } from "./TurnCard";
import { useConversation } from "./useConversation";

const ACCEPTED = ".md,.markdown,.txt,.text";
const SUPPORTED = /\.(md|markdown|txt|text)$/i;
const WIDTH_KEY = "explorer.convo.width";
const COLLAPSED_KEY = "explorer.convo.collapsed";
export const MIN_WIDTH = 300;
export const MAX_WIDTH = 560;
export const DEFAULT_WIDTH = 340;

export interface ContextCandidate {
  key: string;
  label: string;
  nodeIds?: string[];
  domain?: string;
}

function readNumber(key: string, fallback: number): number {
  try {
    const n = Number(localStorage.getItem(key));
    return Number.isFinite(n) && n >= MIN_WIDTH && n <= MAX_WIDTH ? n : fallback;
  } catch {
    return fallback;
  }
}

/** Viewport width from which the Diff workspace can hold the panel at full width beside a usable canvas. */
export const DIFF_PANEL_MIN_VIEWPORT = 1240;

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const on = () => setMatches(list.matches);
    on();
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, [query]);
  return matches;
}

/** Panel width and collapsed state, persisted locally; the Workspace reads `width` into its grid. */
export function usePanelLayout() {
  const [width, setWidth] = useState(() => readNumber(WIDTH_KEY, DEFAULT_WIDTH));
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(width));
      localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [width, collapsed]);
  return { width, setWidth, collapsed, setCollapsed };
}

export function ConversationPanel({
  layout,
  contextCandidate,
  onReview,
  drawer,
}: {
  layout: ReturnType<typeof usePanelLayout>;
  contextCandidate: ContextCandidate | null;
  /** Set inside the Diff workspace: review switches that workspace's input in place. */
  onReview?: (proposalId: string) => void;
  /** Narrow Diff: the expanded panel floats over the inspector column instead of taking canvas width. */
  drawer?: boolean;
}) {
  const [ui, setUi] = useLang();
  const t = STRINGS[ui];
  const { setNotice, refresh } = useStore();
  const { thread, reload, loadError } = useConversation();
  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [sending, setSending] = useState(false);
  const [busyTurn, setBusyTurn] = useState(false);
  const [aiConversation, setAiConversation] = useState(false);
  const [aiAnswer, setAiAnswer] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // Restore the composer (text, attachments, origins and the last error) from IndexedDB.
  useEffect(() => {
    void loadDraft().then((stored) => {
      setDraft(stored ?? emptyDraft());
    });
    api.capabilities().then(
      (c) => {
        setAiConversation(Boolean(c.aiConversation));
        setAiAnswer(Boolean(c.aiAnswer));
      },
      () => undefined,
    );
  }, []);

  useEffect(() => {
    if (draft) void saveDraft(draft);
  }, [draft]);

  const update = useCallback((patch: Partial<ComposerDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d)), []);

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread?.turns.length, thread?.turns.at(-1)?.status]);

  const inFlight = thread?.turns.find((x) => x.status === "processing" && !x.expired) ?? null;
  const focusVisible = contextCandidate !== null && draft?.focusDismissedFor !== contextCandidate.key;
  const asking = draft?.intent === "ask";
  const aiOn = asking ? aiAnswer : aiConversation;
  const mode: "ai" | "structural" = aiOn && draft?.mode === "ai" ? "ai" : "structural";
  const hasContent = !!draft && (asking ? draft.text.trim().length > 0 : draft.text.trim().length > 0 || draft.attachments.length > 0 || draft.refines !== null);

  const focusFor = () =>
    focusVisible && contextCandidate
      ? { focus: { ...(contextCandidate.nodeIds ? { nodeIds: contextCandidate.nodeIds } : {}), ...(contextCandidate.domain ? { domain: contextCandidate.domain } : {}) } }
      : {};

  const buildRequest = (d: ComposerDraft): SubmitTurnRequest =>
    d.intent === "ask"
      ? { clientTurnId: d.clientTurnId, intent: "ask", mode, text: d.text, ...(d.includeDrafts ? { includeDrafts: true } : {}), ...focusFor() }
      : buildOrganizeRequest(d);

  const buildOrganizeRequest = (d: ComposerDraft): SubmitTurnRequest => ({
    clientTurnId: d.clientTurnId,
    intent: "organize",
    mode,
    ...(d.text.trim() ? { text: d.text, textOrigin: d.textOrigin } : {}),
    ...(d.attachments.length ? { attachments: d.attachments.map((a) => ({ name: a.name, content: a.content, origin: a.origin })) } : {}),
    ...(d.unsupported.length ? { unsupported: d.unsupported } : {}),
    ...(focusVisible && contextCandidate
      ? { focus: { ...(contextCandidate.nodeIds ? { nodeIds: contextCandidate.nodeIds } : {}), ...(contextCandidate.domain ? { domain: contextCandidate.domain } : {}) } }
      : {}),
    ...(d.refines ? { refinesProposalId: d.refines.proposalId } : {}),
  });

  /** Submits a request; the draft is only cleared once the server has acknowledged admission (C2). */
  const submit = async (request: SubmitTurnRequest, current: ComposerDraft | null) => {
    setSending(true);
    try {
      let acknowledged = false;
      try {
        await api.submitTurn(request);
        acknowledged = true;
      } catch (e) {
        if (e instanceof ApiError && e.status !== undefined) {
          const items = (e.details?.items as Array<{ name: string; reason: string; limit?: number }> | undefined) ?? undefined;
          setDraft((d) => (d ? { ...d, error: { message: e.message, code: e.code, status: e.status, items } } : d));
        } else {
          // Network error: reconcile before offering another send; never resubmit blindly.
          const found = await api.turnByClientId(request.clientTurnId).then(() => true, () => false);
          if (found) acknowledged = true;
          else setDraft((d) => (d ? { ...d, error: { message: t.networkError } } : d));
        }
      }
      if (acknowledged) {
        if (current) {
          const next = { ...emptyDraft(), textOrigin: current.textOrigin, mode: current.mode, intent: current.intent, includeDrafts: current.includeDrafts };
          setDraft((latest) => {
            if (latest === current) return next;
            if (latest?.clientTurnId !== current.clientTurnId) return latest;
            // Keep edits made during submission, but never reuse the acknowledged request's key.
            return { ...latest, clientTurnId: next.clientTurnId, error: null };
          });
        }
        await Promise.all([reload(), refresh()]);
      }
    } finally {
      setSending(false);
    }
  };

  const send = () => {
    if (!draft || sending || inFlight || !hasContent) return;
    void saveDraft(draft);
    void submit(buildRequest(draft), draft);
  };

  const withBusy = async (fn: () => Promise<unknown>) => {
    setBusyTurn(true);
    try {
      await fn();
      await Promise.all([reload(), refresh()]);
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusyTurn(false);
    }
  };

  const actions: TurnActions = useMemo(
    () => ({
      review: onReview,
      cancel: (turn) => void withBusy(() => api.cancelTurn(turn.id)),
      retry: (turn) => void withBusy(() => api.retryTurn(turn.id, turn.attempt)),
      sendStructural: (turn) =>
        void submit({ clientTurnId: crypto.randomUUID(), intent: "organize", mode: "structural", copyFromTurnId: turn.id }, null),
      discard: (turn) => {
        if (turn.proposal) void withBusy(() => api.discardProposal(turn.proposal!.id, { expectedReviewSeq: turn.proposal!.reviewSeq }, crypto.randomUUID()));
      },
      refine: (turn) => {
        if (!turn.proposal) return;
        update({ refines: { proposalId: turn.proposal.id, turnSeq: turn.seq } });
        document.getElementById("convo-text")?.focus();
      },
      addToMap: (turn) => {
        const question = turn.messages.find((m) => m.role === "user" && m.kind === "text")?.body ?? "";
        const answer = turn.messages.find((m) => m.kind === "answer")?.payload as unknown as AnswerPayload | undefined;
        // What the user already typed stays; the answer itself travels as assistant-attributed material they can then refine.
        setDraft((d) => {
          const base = d ?? emptyDraft();
          const key = `answer:${turn.id}`;
          const attachments = !answer || base.attachments.some((x) => x.key === key) ? base.attachments : [...base.attachments, { key, name: t.answerMaterialName(turn.seq), content: answerAsTranscript(question, answer), origin: "mixed" as const }];
          return { ...base, intent: "organize", includeDrafts: false, refines: null, error: null, attachments };
        });
        document.getElementById("convo-text")?.focus();
      },
      editResend: (turn) => {
        void (async () => {
          const next = emptyDraft();
          if (turn.intent === "ask") {
            next.intent = "ask";
            next.text = turn.messages.find((m) => m.role === "user" && m.kind === "text")?.body ?? "";
            next.includeDrafts = turn.includeDrafts;
            setDraft(next);
            document.getElementById("convo-text")?.focus();
            return;
          }
          for (const m of turn.messages) {
            if (!m.sourceId || (m.kind !== "text" && m.kind !== "attachment")) continue;
            const source = await api.source(m.sourceId);
            if (m.kind === "text") {
              next.text = source.content;
              next.textOrigin = source.origin;
            } else {
              next.attachments.push({ key: crypto.randomUUID(), name: source.name, content: source.content, origin: source.origin });
            }
          }
          setDraft(next);
          document.getElementById("convo-text")?.focus();
        })().catch((e) => setNotice((e as Error).message));
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [update, reload, refresh, setNotice, onReview],
  );

  const addFiles = async (files: File[]) => {
    const readable: ComposerDraft["attachments"] = [];
    const rejected: ComposerDraft["unsupported"] = [];
    for (const f of files) {
      if (SUPPORTED.test(f.name)) readable.push({ key: crypto.randomUUID(), name: f.name, content: await f.text(), origin: "unknown" });
      else rejected.push({ name: f.name, reason: "unsupported file type" });
    }
    // Files belong to "Add to map": dropping or attaching one switches the composer there.
    setDraft((d) => (d ? { ...d, intent: "organize", attachments: [...d.attachments, ...readable], unsupported: [...d.unsupported, ...rejected], error: null } : d));
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) void addFiles([...e.dataTransfer.files]);
  };

  // ---- layout: a narrow rail when collapsed
  if (layout.collapsed) {
    return (
      <aside className="convo convo-rail" aria-label={t.panelTitle} data-testid="conversation-panel" data-collapsed="true">
        <button className="btn ghost small" onClick={() => layout.setCollapsed(false)} title={t.expand} aria-label={t.expand} data-testid="convo-expand">
          ◀
        </button>
        <span className="rail-label">{t.panelTitle}</span>
        {thread && thread.pendingDrafts.length > 0 && <span className="rail-count" data-testid="rail-count">{thread.pendingDrafts.length}</span>}
      </aside>
    );
  }

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = layout.width;
    const move = (ev: PointerEvent) => layout.setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW + (startX - ev.clientX))));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const pending = thread?.pendingDrafts ?? [];
  const sendLabel = asking ? t.sendAsk : draft?.refines ? t.refine.replace("…", "") : t.sendAdd;
  const error = draft?.error;

  return (
    <aside
      className={`convo${drawer ? " convo-drawer" : ""}${dragging ? " dragging" : ""}`}
      aria-label={t.panelTitle}
      data-testid="conversation-panel"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      {!drawer && <div className="convo-resize" onPointerDown={startResize} role="separator" aria-orientation="vertical" aria-label="Resize conversation" />}
      <header className="convo-head">
        <strong>{t.panelTitle}</strong>
        <div className="row">
          <div className="seg" role="group" aria-label={t.language}>
            {(["en", "zh"] as Lang[]).map((l) => (
              <button key={l} className={ui === l ? "active" : ""} onClick={() => setUi(l)} aria-pressed={ui === l}>
                {l === "en" ? "EN" : "中"}
              </button>
            ))}
          </div>
          <button className="btn ghost small" onClick={() => layout.setCollapsed(true)} title={t.collapse} aria-label={t.collapse} data-testid="convo-collapse">
            ▶
          </button>
        </div>
      </header>

      <section className="tray" data-testid="draft-tray" aria-label={t.pendingDrafts}>
        <div className="tray-title">
          {t.pendingDrafts} · <span data-testid="tray-count">{pending.length}</span>
        </div>
        {pending.length === 0 ? (
          <p className="small muted">{t.noDrafts}</p>
        ) : (
          <ul className="tray-list">
            {pending.map((d) => (
              <li key={d.proposalId} className="tray-item" data-testid="tray-item">
                <div className="tray-main">
                  <span>
                    #{d.turnSeq} · {t.changes(d.opCounts.pending + d.opCounts.conflict)}
                  </span>
                  <span className="small muted">{timeAgo(d.createdAt, t)}</span>
                  {d.stale && (
                    <span className="chip warn" title={t.staleBanner(d.reviewBaseRevisionSeq ?? 0, d.head)}>
                      {t.stale}
                    </span>
                  )}
                  {d.supersedes && <span className="chip">v2</span>}
                </div>
                <div className="row wrap">
                  <Link
                    className="btn small"
                    to={`/proposals/${d.proposalId}`}
                    onClick={(e) => {
                      if (!onReview || isModified(e)) return;
                      e.preventDefault();
                      onReview(d.proposalId);
                    }}
                  >
                    {t.review}
                  </Link>
                  <button
                    className="btn ghost small"
                    onClick={() => {
                      update({ refines: { proposalId: d.proposalId, turnSeq: d.turnSeq } });
                      document.getElementById("convo-text")?.focus();
                    }}
                  >
                    {t.refine}
                  </button>
                  <button className="btn ghost small" disabled={busyTurn} onClick={() => void withBusy(() => api.discardProposal(d.proposalId, { expectedReviewSeq: d.reviewSeq }, crypto.randomUUID()))}>
                    {t.discard}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <AddRelatedHint />
      <div className="convo-thread" ref={scroller} data-testid="thread">
        {loadError && <p className="small danger-text">{loadError}</p>}
        {thread && thread.turns.length === 0 && <p className="muted convo-empty" data-testid="thread-empty">{t.empty}</p>}
        {thread?.hasMore && <p className="small muted">…</p>}
        {thread?.turns.map((turn: ConversationTurn) => (
          <TurnCard key={turn.id} turn={turn} ui={ui} actions={actions} busy={busyTurn || sending} />
        ))}
      </div>

      {draft && (
        <form
          className="composer"
          data-testid="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {error && (
            <div className="composer-error" role="alert" data-testid="composer-error">
              <p>
                <strong>{t.notReached}.</strong>{" "}
                {error.status === 413 ? t.tooLarge : error.code === "NOTHING_READABLE" ? t.nothingReadable : error.message}
              </p>
              {error.items && (
                <ul className="small">
                  {error.items.map((it, i) => (
                    <li key={i}>
                      {it.name}: {it.reason.replace(/_/g, " ")}
                      {it.limit ? ` (max ${it.limit.toLocaleString()})` : ""}
                    </li>
                  ))}
                </ul>
              )}
              <p className="small muted">{t.sendFailedKept}</p>
              {error.code === "AI_NOT_CONFIGURED" && (
                <button type="button" className="btn small primary" onClick={() => {
                  const next = { ...draft, mode: "structural" as const, error: null };
                  setDraft(next);
                  void submit({ ...buildRequest(next), mode: "structural" }, next);
                }}>
                  {t.sendStructural}
                </button>
              )}
            </div>
          )}

          <div className="composer-bar">
            <div className="seg" role="group" aria-label="Intent">
              <button type="button" className={asking ? "" : "active"} aria-pressed={!asking} onClick={() => update({ intent: "organize", error: null })} data-testid="intent-organize">
                {t.addToMap}
              </button>
              <button type="button" className={asking ? "active" : ""} aria-pressed={asking} onClick={() => update({ intent: "ask", refines: null, error: null })} data-testid="intent-ask">
                {t.ask}
              </button>
            </div>
            {aiOn ? (
              <div className="seg" role="group" aria-label="Mode">
                <button type="button" className={mode === "ai" ? "active" : ""} aria-pressed={mode === "ai"} onClick={() => update({ mode: "ai" })} data-testid="mode-ai">
                  {asking ? t.modeAskAi : t.modeAi}
                </button>
                <button type="button" className={mode === "structural" ? "active" : ""} aria-pressed={mode === "structural"} onClick={() => update({ mode: "structural" })} data-testid="mode-structural">
                  {asking ? t.modeAskOff : t.modeAiOff}
                </button>
              </div>
            ) : (
              <span className="small muted" data-testid="mode-label" title={asking ? t.modeAskOff : t.modeStructural}>
                {asking ? t.modeAskOff : t.modeStructural}
              </span>
            )}
          </div>

          {!asking && draft.refines && (
            <div className="chip-row">
              <span className="chip refine" data-testid="refine-chip">
                ↻ {t.refining} #{draft.refines.turnSeq}
                <button type="button" aria-label={t.stopRefining} onClick={() => update({ refines: null })}>×</button>
              </span>
            </div>
          )}
          {focusVisible && contextCandidate && (
            <div className="chip-row">
              <span className="chip" data-testid="focus-chip">
                {t.context}: {contextCandidate.label}
                <button type="button" aria-label={t.removeContext} onClick={() => update({ focusDismissedFor: contextCandidate.key })}>×</button>
              </span>
            </div>
          )}

          <textarea
            id="convo-text"
            rows={3}
            value={draft.text}
            placeholder={asking ? t.askPlaceholder : draft.refines ? t.refinePlaceholder : t.composerPlaceholder}
            onChange={(e) => update({ text: e.target.value, error: null })}
            onKeyDown={(e) => {
              // Enter during IME composition (keyCode 229) must never submit; Shift+Enter is a newline.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                send();
              }
            }}
            aria-label={asking ? t.askPlaceholder : t.composerPlaceholder}
          />
          {asking ? (
            <label className="row small" data-testid="include-drafts-label">
              <input type="checkbox" checked={draft.includeDrafts} onChange={(e) => update({ includeDrafts: e.target.checked })} data-testid="include-drafts" /> {t.includeDrafts}
            </label>
          ) : (
          <div className="row wrap">
            <label className="small muted" htmlFor="convo-text-origin">{t.textOrigin}</label>
            <select id="convo-text-origin" className="small-input" value={draft.textOrigin} onChange={(e) => update({ textOrigin: e.target.value as SourceOrigin })} data-testid="text-origin">
              {(["unknown", ...SOURCE_ORIGINS.filter((o) => o !== "unknown")] as const).map((o) => (
                <option key={o} value={o}>
                  {t[`origin${o[0]!.toUpperCase()}${o.slice(1)}` as "originUnknown"]}
                </option>
              ))}
            </select>
            <button type="button" className="btn ghost small" onClick={() => fileInput.current?.click()} data-testid="attach">
              📎 {t.attach}
            </button>
            <input ref={fileInput} type="file" accept={ACCEPTED} multiple hidden data-testid="file-input" onChange={(e) => { void addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
          </div>
          )}

          {!asking && (draft.attachments.length > 0 || draft.unsupported.length > 0) && (
            <ul className="attach-list">
              {draft.attachments.map((a) => (
                <li key={a.key} data-testid="attachment">
                  <span className="truncate">{a.name}</span>
                  <select
                    className="small-input"
                    value={a.origin}
                    aria-label={`${t.origin}: ${a.name}`}
                    onChange={(e) => update({ attachments: draft.attachments.map((x) => (x.key === a.key ? { ...x, origin: e.target.value as SourceOrigin } : x)) })}
                  >
                    {(["unknown", ...SOURCE_ORIGINS.filter((o) => o !== "unknown")] as const).map((o) => (
                      <option key={o} value={o}>
                        {t[`origin${o[0]!.toUpperCase()}${o.slice(1)}` as "originUnknown"]}
                      </option>
                    ))}
                  </select>
                  {originChip(a.origin, t)}
                  <button type="button" className="btn ghost small" aria-label={`${t.remove} ${a.name}`} onClick={() => update({ attachments: draft.attachments.filter((x) => x.key !== a.key) })}>×</button>
                </li>
              ))}
              {draft.unsupported.map((u, i) => (
                <li key={`u${i}`} className="unsupported" data-testid="unsupported-attachment">
                  <span className="chip warn">{t.wontBeRead}</span> <span className="truncate">{u.name}</span>
                  <button type="button" className="btn ghost small" aria-label={`${t.remove} ${u.name}`} onClick={() => update({ unsupported: draft.unsupported.filter((_, j) => j !== i) })}>×</button>
                </li>
              ))}
            </ul>
          )}

          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="small muted">{inFlight ? (inFlight.intent === "ask" ? t.answering : t.reading) : asking ? "" : t.dropHint}</span>
            <button className="btn primary" type="submit" disabled={!hasContent || sending || !!inFlight} data-testid="send">
              {sending ? t.sending : sendLabel}
            </button>
          </div>
        </form>
      )}
    </aside>
  );
}
