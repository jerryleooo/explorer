import type React from "react";
import { Link } from "react-router";
import type { ConversationMessage, ConversationTurn } from "../../src/conversation/types";
import type { DiffSummary, SourceOrigin } from "../../src/domain/types";
import { AnswerView, type AnswerPayload } from "./AnswerView";
import { describeSummary, langForText, STRINGS, timeAgo, type Lang, type T } from "./i18n";

const ORIGIN_KEY: Record<SourceOrigin, keyof T> = {
  personal: "originPersonal",
  external: "originExternal",
  mixed: "originMixed",
  unknown: "originUnknown",
};

interface SummaryPayload {
  summary?: DiffSummary;
  opCount?: number;
  notes?: Array<{ code: string; message: string }>;
  semanticAnalysis?: boolean;
  refinement?: { supersedes: string; added: number; dropped: number };
  alreadyAccepted?: Array<{ nodeId: string; title: string }>;
}

/** New tab / window / download clicks keep the link's own behaviour. */
export function isModified(e: React.MouseEvent): boolean {
  return e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
}

export interface TurnActions {
  cancel: (turn: ConversationTurn) => void;
  retry: (turn: ConversationTurn) => void;
  editResend: (turn: ConversationTurn) => void;
  sendStructural: (turn: ConversationTurn) => void;
  refine: (turn: ConversationTurn) => void;
  discard: (turn: ConversationTurn) => void;
  /** From an answer: switch the composer to "Add to map" with the question as the starting text. */
  addToMap: (turn: ConversationTurn) => void;
  /** Inside the Diff workspace: switch its input instead of navigating away (keeps Back to Context). */
  review?: (proposalId: string) => void;
}

export function originChip(origin: SourceOrigin, t: T) {
  return (
    <span className={`origin-chip origin-${origin}`} title={t.origin}>
      {t[ORIGIN_KEY[origin]] as string}
    </span>
  );
}

function noteText(note: { code: string; message: string }, lang: Lang): string {
  if (lang === "en") return note.message;
  const quoted = note.message.match(/"(.+?)"/)?.[1];
  switch (note.code) {
    case "ALREADY_ACCEPTED":
      return `“${quoted ?? ""}”已在你的地图中，并带有这条证据。`;
    case "EVIDENCE_ATTACHED":
      return `“${quoted ?? ""}”已在你的地图中；这份输入会作为补充证据附上。`;
    case "DUPLICATE_IN_TURN":
      return `“${quoted ?? ""}”在这一轮中出现多次，只提出一次。`;
    case "OP_NOT_ALLOWED":
      return "有一项删除或合并操作被丢弃：这类操作只能由你手动完成。";
    case "OP_NOT_SUPPORTED":
      return "有一项当前模式不支持的操作被丢弃。";
    case "ANCHOR_UNRESOLVED":
      return `在原文中找不到“${quoted ?? ""}”的引文；该观点保留，但没有行号引用。`;
    default:
      return note.message;
  }
}

function UserMessage({ m, t }: { m: ConversationMessage; t: T }) {
  if (m.kind === "unsupported") {
    return (
      <div className="msg-unsupported" data-testid="unsupported-chip">
        <span className="chip warn">{t.notRead}</span> <span>{m.body.replace(/^Not read:\s*/, "")}</span>
      </div>
    );
  }
  const src = m.source;
  if (!src && m.kind === "text") {
    // An ask turn's question: stored as the message body, with no source row.
    return (
      <p className="msg-question" data-testid="user-question">
        {m.body}
      </p>
    );
  }
  return (
    <div className="msg-input" data-testid="user-input">
      <div className="msg-input-head">
        <strong className="truncate">{m.kind === "attachment" ? (src?.name ?? "") : ""}</strong>
        {src && originChip(src.origin, t)}
        {src && (
          <Link className="small" to={`/sources/${src.id}`}>
            {t.openSource}
          </Link>
        )}
      </div>
      {src && <pre className="msg-preview">{src.preview}{src.length > src.preview.length ? "…" : ""}</pre>}
    </div>
  );
}

export function TurnCard({ turn, ui, actions, busy }: { turn: ConversationTurn; ui: Lang; actions: TurnActions; busy: boolean }) {
  const firstText = turn.messages.find((m) => m.kind === "text");
  const inputText = firstText?.source?.preview ?? firstText?.body ?? "";
  const lang = langForText(inputText, ui);
  const t = STRINGS[lang];
  const tui = STRINGS[ui];
  const proposal = turn.proposal;
  const outcome = [...turn.messages].reverse().find((m) => m.kind === "summary" || m.kind === "no_change");
  const payload = (outcome?.payload ?? {}) as SummaryPayload;
  const commits = turn.messages.filter((m) => m.kind === "commit");
  const structural = turn.mode === "structural";
  const answer = turn.messages.find((m) => m.kind === "answer");
  const answerPayload = answer?.payload as unknown as AnswerPayload | undefined;

  let state: { label: string; tone: string };
  if (turn.status === "processing") state = { label: t.reading, tone: "busy" };
  else if (turn.status === "failed") state = { label: t.failed, tone: "danger" };
  else if (turn.status === "cancelled") state = { label: t.cancelled, tone: "muted" };
  else if (turn.status === "no_change") state = { label: t.noChange, tone: "muted" };
  else if (turn.status === "answered") state = { label: answerPayload?.coverage === "none" ? t.answerNone : answerPayload?.coverage === "partial" ? t.answerPartial : t.askAnswered, tone: answerPayload?.coverage === "none" ? "muted" : "ok" };
  else if (proposal?.status === "superseded") state = { label: t.superseded, tone: "muted" };
  else if (proposal?.status === "accepted") state = { label: t.accepted(proposal.resultRevisionSeqs.at(-1) ?? null), tone: "ok" };
  else if (proposal?.status === "discarded") state = { label: t.discarded, tone: "muted" };
  else if (proposal && proposal.opCounts.accepted > 0)
    state = { label: t.partial(proposal.opCounts.accepted, proposal.opCounts.accepted + proposal.opCounts.pending + proposal.opCounts.conflict + proposal.opCounts.rejected, proposal.resultRevisionSeqs.at(-1) ?? proposal.head), tone: "ok" };
  else if (proposal?.stale) state = { label: `${t.stale} · ${t.changes(proposal.opCounts.pending + proposal.opCounts.conflict)}`, tone: "warn" };
  else if (proposal) state = { label: `${t.draft} · ${t.changes(proposal.opCounts.pending + proposal.opCounts.conflict)}`, tone: "draft" };
  else state = { label: t.noChange, tone: "muted" };

  const lead = outcome?.kind === "summary" ? (payload.refinement ? t.updatedDraft : t.proposed) : t.noChangeLead;
  const summaryText =
    outcome?.kind === "summary" && payload.summary
      ? `${lead}: ${describeSummary(payload.summary, t) || t.changes(payload.opCount ?? 0)}. ${t.nothingChanges}`
      : outcome
        ? `${lead} ${payload.alreadyAccepted?.length ? `${t.alreadyIn} ${payload.alreadyAccepted.map((a) => `“${a.title}”`).join(", ")}` : t.nothingFound}`
        : "";
  const open = proposal && proposal.status === "open";

  return (
    <article className={`turn-card status-${turn.status}`} data-testid="turn-card" data-status={turn.status} data-turn-seq={turn.seq}>
      <header className="turn-head">
        <span className="small muted">
          {tui.yourInput} · #{turn.seq}
          {turn.attempt > 1 ? ` · ${tui.attempt(turn.attempt)}` : ""}
        </span>
        <span className={`state-pill tone-${state.tone}`} data-testid="turn-state">
          {state.label}
        </span>
      </header>

      <section className="stratum stratum-input" aria-label={tui.yourInput}>
        {turn.messages
          .filter((m) => m.kind === "text" || m.kind === "attachment" || m.kind === "unsupported")
          .map((m) => (
            <UserMessage key={m.id} m={m} t={tui} />
          ))}
        {turn.refinesProposalId && <p className="small muted">↻ {tui.refine.replace("…", "")}</p>}
      </section>

      {turn.status === "processing" && (
        <section className="stratum stratum-assistant" aria-live="polite">
          <div className="row">
            <div className="spinner small" aria-hidden />
            <span>{turn.intent === "ask" ? tui.answering : tui.reading}</span>
            <button className="btn ghost small" disabled={busy} onClick={() => actions.cancel(turn)}>
              {tui.cancel}
            </button>
          </div>
          {turn.expired && (
            <p className="small warn-text">
              {tui.expired}{" "}
              <button className="btn small" disabled={busy} onClick={() => actions.retry(turn)}>
                {tui.retry}
              </button>
            </p>
          )}
        </section>
      )}

      {turn.status === "failed" && turn.error && (
        <section className="stratum stratum-error" role="alert" data-testid="turn-error">
          <p>
            <strong>{turn.mode === "ai" ? tui.aiFailed : tui.failed}.</strong> {turn.error.message}
          </p>
          <p className="small muted">
            {tui.inputKept} {turn.error.chargedPossibly ? tui.chargedPossibly : ""} {turn.mode === "ai" ? "" : ""}
          </p>
          <div className="row wrap">
            {turn.error.retryable && (
              <button className="btn small" disabled={busy} onClick={() => actions.retry(turn)}>
                {tui.retry}
              </button>
            )}
            <button className="btn ghost small" disabled={busy} onClick={() => actions.editResend(turn)}>
              {tui.editResend}
            </button>
            {turn.convertible && (
              <button className="btn primary small" disabled={busy} onClick={() => actions.sendStructural(turn)}>
                {tui.sendStructural}
              </button>
            )}
          </div>
        </section>
      )}

      {turn.status === "cancelled" && (
        <section className="stratum stratum-assistant">
          <div className="row wrap">
            <button className="btn small" disabled={busy} onClick={() => actions.retry(turn)}>
              {tui.retry}
            </button>
            <button className="btn ghost small" disabled={busy} onClick={() => actions.editResend(turn)}>
              {tui.editResend}
            </button>
          </div>
        </section>
      )}

      {turn.status === "answered" && answerPayload && (
        <section className="stratum stratum-assistant" data-testid="assistant-message" data-kind="answer">
          <div className="stratum-label">{tui.answerSection}</div>
          <AnswerView payload={answerPayload} t={tui} noAiLabel={tui.noAiLabel} at={turn.baseRevisionSeq} />
          <div className="row wrap">
            <button className="btn ghost small" disabled={busy} onClick={() => actions.addToMap(turn)} data-testid="add-to-map-followup">
              {tui.addToMapFollowUp}
            </button>
          </div>
        </section>
      )}

      {outcome && (turn.status === "completed" || turn.status === "no_change") && (
        <section className="stratum stratum-assistant" data-testid="assistant-message">
          <div className="stratum-label">{tui.assistant}</div>
          <p>{summaryText}</p>
          {structural && <p className="small muted">{t.structuralNote}</p>}
          {payload.notes && payload.notes.length > 0 && (
            <ul className="notes small muted">
              {payload.notes.map((n, i) => (
                <li key={i}>{noteText(n, lang)}</li>
              ))}
            </ul>
          )}
          {proposal?.stale && open && (
            <p className="stale-banner small" data-testid="stale-banner">
              ⚠ {t.staleBanner(proposal.reviewBaseRevisionSeq ?? 0, proposal.head)}
            </p>
          )}
          {proposal && proposal.alsoPendingIn.length > 0 && open && (
            <p className="small muted">≈ {proposal.alsoPendingIn.map((a) => t.alsoIn(a.turnSeq)).join("; ")}</p>
          )}
          {proposal && open && (
            <div className="row wrap">
              <Link
                className="btn primary small"
                to={`/proposals/${proposal.id}`}
                onClick={(e) => {
                  if (!actions.review || isModified(e)) return;
                  e.preventDefault();
                  actions.review(proposal.id);
                }}
              >
                {tui.review}
              </Link>
              <button className="btn ghost small" disabled={busy} onClick={() => actions.refine(turn)}>
                {tui.refine}
              </button>
              <button className="btn ghost small" disabled={busy} onClick={() => actions.discard(turn)}>
                {tui.discard}
              </button>
            </div>
          )}
          {proposal && proposal.supersededBy && <p className="small muted">{tui.superseded}</p>}
        </section>
      )}

      {commits.map((c) => {
        const p = c.payload as { revisionSeq?: number; accepted?: number; total?: number };
        return (
          <section key={c.id} className="stratum stratum-commit" data-testid="commit-marker">
            <span>◆ {tui.committedMarker(p.revisionSeq ?? 0, p.accepted ?? 0, p.total ?? 0)}</span>
            <span className="small muted"> · {timeAgo(c.createdAt, tui)}</span>
          </section>
        );
      })}
    </article>
  );
}
