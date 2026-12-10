import { Link } from "react-router";
import type { AnswerReport, ConflictGroup, DraftQuote, ServedSegment, VerifiedQuote } from "../../src/conversation/answerTypes";
import type { T } from "./i18n";

export interface AnswerPayload {
  question: string;
  answerer: "ai" | "retrieval";
  coverage: "answered" | "partial" | "none";
  segments: ServedSegment[];
  conflicts: ConflictGroup[];
  report: AnswerReport;
  includeDrafts: boolean;
  aiCalled: boolean;
  contextTruncated?: boolean;
}

const ORIGIN_LABEL = (t: T, origin: string): string =>
  origin === "personal" ? t.originPersonal : origin === "external" ? t.originExternal : origin === "mixed" ? t.originMixed : origin === "ai" ? "AI" : t.originUnknown;

function Attribution({ quote, t }: { quote: Pick<VerifiedQuote, "attribution">; t: T }) {
  const { origin, speaker } = quote.attribution;
  return (
    <span className={`origin-chip origin-${origin}`} title={t.origin}>
      {ORIGIN_LABEL(t, origin)}
      {speaker ? ` · ${speaker}` : ""}
    </span>
  );
}

/** A verified passage with where it came from. The text is the stored text; the model's wording never reaches this component. */
function Quote({ quote, t, tone }: { quote: VerifiedQuote; t: T; tone: "retrieved" | "related" | "conflict" }) {
  return (
    <figure className={`quote quote-${tone}`} data-testid={`quote-${tone}`}>
      <blockquote>{quote.text}</blockquote>
      <figcaption className="small muted">
        <Attribution quote={quote} t={t} />{" "}
        <Link to={`/graph/${quote.nodeId}`} title={t.openClaim}>
          {quote.nodeTitle}
        </Link>
        {quote.where === "evidence" && quote.source && (
          <>
            {" · "}
            <Link to={`/sources/${quote.source.id}`}>{quote.source.name}</Link>
            {quote.lines ? ` · ${t.atLines(quote.lines.start, quote.lines.end)}` : ""}
          </>
        )}
      </figcaption>
    </figure>
  );
}

function DraftQuoteView({ quote, t }: { quote: DraftQuote; t: T }) {
  return (
    <figure className="quote quote-draft" data-testid="quote-draft">
      <span className="chip warn">{t.draftLabel}</span> <span className="small muted">{t.draftAsOf(quote.reviewSeq)}</span>
      <blockquote>{quote.text}</blockquote>
      <figcaption className="small muted">
        <Attribution quote={quote} t={t} /> {quote.nodeTitle !== quote.text ? `${quote.nodeTitle} · ` : ""}
        <Link to={`/proposals/${quote.proposalId}`}>{t.review}</Link>
      </figcaption>
    </figure>
  );
}

export function AnswerView({ payload, t, noAiLabel }: { payload: AnswerPayload; t: T; noAiLabel: string }) {
  const kept = payload.report.citations.filter((c) => c.verdict === "kept").length;
  const dropped = payload.report.citations.length - kept;
  const coverageLabel = payload.coverage === "answered" ? t.askAnswered : payload.coverage === "partial" ? t.answerPartial : t.answerNone;
  return (
    <div className="answer" data-testid="answer" data-coverage={payload.coverage}>
      {payload.answerer === "retrieval" && (
        <p className="chip warn answer-label" data-testid="answer-label">
          {noAiLabel}
        </p>
      )}
      <p className="small muted" data-testid="answer-coverage">
        {coverageLabel}
      </p>
      {payload.segments.map((seg, i) => {
        switch (seg.kind) {
          case "retrieved":
            return <Quote key={i} quote={seg.quote} t={t} tone="retrieved" />;
          case "related":
            return (
              <div key={i} className="answer-related">
                <span className="small muted">{t.relatedContext}</span>
                <Quote quote={seg.quote} t={t} tone="related" />
              </div>
            );
          case "inference":
            return (
              <div key={i} className="answer-inference" data-testid="answer-inference">
                <span className="chip">{t.inferenceLabel}</span>
                <p>{seg.text}</p>
                {seg.quotes.map((q, j) => (
                  <Quote key={j} quote={q} t={t} tone="related" />
                ))}
              </div>
            );
          case "draft":
            return <DraftQuoteView key={i} quote={seg.quote} t={t} />;
          case "unknown":
            return (
              <p key={i} className="answer-unknown" data-testid="answer-unknown">
                <span className="chip warn">{t.unknownLabel}</span> {seg.text}
              </p>
            );
        }
      })}
      {payload.conflicts.length > 0 && (
        <div className="answer-conflicts" data-testid="answer-conflicts">
          <strong className="small">{t.conflictingEvidence}</strong>
          {payload.conflicts.map((c) => (
            <Quote key={c.edgeId} quote={c.quote} t={t} tone="conflict" />
          ))}
        </div>
      )}
      <details className="small muted answer-report">
        <summary>{t.howChecked}</summary>
        <p>{t.checkedSummary(kept, dropped)}</p>
      </details>
    </div>
  );
}
