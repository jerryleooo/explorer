import type { ClaimAttribution, NodeStatus } from "../domain/types";
import { termFrequencies } from "../retrieval/tokenize";
import type { RetrievedEdge, RetrievedNode } from "../retrieval/types";
import type { AnswerCitationOutput, AnswerOutput } from "./answerContract";
import { RuntimeAnswerOutputSchema } from "./answerContract";
import { ProducerError } from "./errors";

/**
 * Answer validation (#9 §5.2). A segment is shown as "from your map" only when its cited passage is found, verbatim and
 * whole, in the turn's server-verified evidence set. The model's text is never inserted into a quotation, and its own
 * account of coverage never suppresses an Unknown. Both the AI answerer and the deterministic one go through here.
 */

export const RETRIEVAL_LABEL = "AI answer unavailable — matching items from your map";

const MAX_INFERENCE_CHARS = 1200;
const MAX_MODEL_GAPS = 5;
const MAX_GAP_CHARS = 300;
const MAX_RETRIEVED_PER_ANSWER = 12;
const DRAFT_MAX_ITEMS = 20;
const DRAFT_MAX_CHARS = 8000;

// ------------------------------------------------------------------ evidence set

export type CitedPlace = "title" | "body" | "evidence";

export interface VerifiedQuote {
  nodeId: string;
  nodeTitle: string;
  where: CitedPlace;
  anchorId: string | null;
  /** The stored passage, verbatim. */
  text: string;
  lines: { start: number; end: number } | null;
  source: { id: string; name: string } | null;
  attribution: { origin: ClaimAttribution["origin"]; speaker: string | null };
  status: NodeStatus;
}

export interface DraftQuote extends Omit<VerifiedQuote, "status" | "where" | "anchorId" | "lines" | "source"> {
  where: "title" | "body";
  proposalId: string;
  reviewSeq: number;
  opId: string;
  draftId: string;
}

/** One stored field the model could see: the passages (whole text, then complete sentences) it may be quoted as. */
interface Unit {
  quote: VerifiedQuote;
  passages: string[];
}

export interface EvidenceSet {
  /** nodeId → units in the order title, body, evidence. */
  units: Map<string, Unit[]>;
  nodes: Map<string, RetrievedNode>;
  edges: RetrievedEdge[];
}

export interface DraftEvidenceItem {
  proposalId: string;
  reviewSeq: number;
  opId: string;
  draftId: string;
  /** Hash of the exact title and body the snapshot holds. */
  digest: string;
  type: string;
  title: string;
  body: string;
  claim: { origin: ClaimAttribution["origin"]; speaker: string | null };
}

const SENTENCE_RE = /[^.!?。！？\n]+[.!?。！？]*/g;

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t ]+/g, " ").replace(/\n+/g, "\n").trim();
}

/** The whole text and, when it is stored complete, each complete sentence of it. A cut-off tail is never a passage. */
function passagesOf(text: string, truncated: boolean): string[] {
  const out: string[] = [];
  const whole = normalize(text);
  if (!whole) return out;
  if (!truncated) out.push(whole);
  const parts = (whole.match(SENTENCE_RE) ?? []).map((s) => s.trim()).filter(Boolean);
  const complete = truncated ? parts.slice(0, -1) : parts;
  for (const p of complete) if (!out.includes(p)) out.push(p);
  return out;
}

function claimOf(c: ClaimAttribution | null | undefined): VerifiedQuote["attribution"] {
  return { origin: c?.origin ?? "unknown", speaker: c?.speaker ?? null };
}

/**
 * What the model could see: only the packed lines are citable, so a field #20 retrieved but its pack left out cannot be
 * cited. IDs, text, attribution and line ranges come from Explorer's own retrieval, never from the model.
 */
export function buildEvidenceSet(nodes: readonly RetrievedNode[], edges: readonly RetrievedEdge[], packText: string): EvidenceSet {
  const bodies = new Map<string, { text: string; truncated: boolean }>();
  const evidenceShown = new Set<string>();
  const shownNodes = new Set<string>();
  for (const raw of packText.split("\n")) {
    if (!raw.startsWith("{")) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.t === "node" && typeof row.id === "string") shownNodes.add(row.id);
    else if (row.t === "body" && typeof row.node === "string" && typeof row.body === "string") bodies.set(row.node, { text: row.body, truncated: row.truncated !== undefined });
    else if (row.t === "evidence" && typeof row.node === "string") {
      const ref = row.ref as { anchorId?: string | null; sourceId?: string } | undefined;
      const lines = row.lines as [number, number] | undefined;
      evidenceShown.add(`${row.node}|${ref?.anchorId ?? ""}|${ref?.sourceId ?? ""}|${lines?.[0]}-${lines?.[1]}`);
    }
  }
  const units = new Map<string, Unit[]>();
  const kept = new Map<string, RetrievedNode>();
  for (const n of nodes) {
    if (!shownNodes.has(n.id)) continue;
    kept.set(n.id, n);
    const base = { nodeId: n.id, nodeTitle: n.title, attribution: claimOf(n.claim), status: n.status };
    const list: Unit[] = [{ quote: { ...base, where: "title", anchorId: null, text: n.title, lines: null, source: null }, passages: passagesOf(n.title, false) }];
    const body = bodies.get(n.id);
    if (body) list.push({ quote: { ...base, where: "body", anchorId: null, text: body.text, lines: null, source: null }, passages: passagesOf(body.text, body.truncated) });
    for (const ev of n.evidence) {
      if (!ev.quoteVerified) continue;
      if (!evidenceShown.has(`${n.id}|${ev.ref.anchorId ?? ""}|${ev.ref.sourceId}|${ev.lineStart}-${ev.lineEnd}`)) continue;
      list.push({
        quote: {
          ...base,
          attribution: claimOf(ev.extractedClaim ?? ev.nodeClaim),
          where: "evidence",
          anchorId: ev.ref.anchorId,
          text: ev.quote,
          lines: { start: ev.lineStart, end: ev.lineEnd },
          source: { id: ev.source.id, name: ev.source.name },
        },
        passages: passagesOf(ev.quote, ev.quoteTruncated === true),
      });
    }
    units.set(n.id, list);
  }
  return { units, nodes: kept, edges: edges.filter((e) => kept.has(e.sourceId) && kept.has(e.targetId)) };
}

// ------------------------------------------------------------------ relevance and coverage

const YEAR_RE = /\b(?:19|20)\d{2}\b/g;

function termSet(text: string): Set<string> {
  return new Set(termFrequencies(text, { query: true }).keys());
}

/**
 * Deterministic relevance of one passage to one question (or one part of it). Needs the question's subject *and* relation or
 * topic (at least two shared terms when it has two), and an explicitly requested year must not contradict the passage.
 * An entity match alone does not pass. Relevance permits displaying a quote; it does not say the quote answers the question.
 */
export function isRelevant(question: string, passage: string, nodeTitle: string): { ok: boolean; matched: string[] } {
  const q = termSet(question);
  if (q.size === 0) return { ok: false, matched: [] };
  const p = termSet(`${passage}\n${nodeTitle}`);
  const matched = [...q].filter((t) => p.has(t));
  const years: string[] = question.match(YEAR_RE) ?? [];
  const found: string[] = `${passage} ${nodeTitle}`.match(YEAR_RE) ?? [];
  const yearOk = years.length === 0 || found.length === 0 || found.some((y) => years.includes(y));
  return { ok: yearOk && matched.length >= Math.min(2, q.size), matched };
}

/** The question's separately answerable parts: the question itself, or each sentence of a multi-part one. */
export function questionParts(question: string): string[] {
  const parts = question.split(/[?？;；\n]+/).map((s) => s.trim()).filter((s) => termSet(s).size > 0);
  return parts.length ? parts : [question.trim()];
}

// ------------------------------------------------------------------ the validated answer

export type CitationVerdict = "kept" | "stripped" | "downgraded";

export interface ReportedCitation {
  segment: number;
  nodeId: string;
  where: string;
  verdict: CitationVerdict;
  /** Why a citation was not kept as retrieved. */
  reason?: "unknown_node" | "not_shown" | "not_in_evidence_set" | "passage_not_found" | "text_not_verbatim" | "not_relevant" | "draft_changed";
  relevance?: { ok: boolean; matched: string[] };
}

export type ServedSegment =
  | { kind: "retrieved"; quote: VerifiedQuote }
  | { kind: "related"; quote: VerifiedQuote; reason: string }
  | { kind: "draft"; quote: DraftQuote }
  | { kind: "inference"; text: string; quotes: VerifiedQuote[] }
  | { kind: "unknown"; text: string; origin: "coverage" | "model" | "none" };

export interface ConflictGroup {
  /** The cited claim the disagreement is about. */
  about: string;
  edgeId: string;
  quote: VerifiedQuote;
}

export interface AnswerReport {
  citations: ReportedCitation[];
  modelCoverage: string | null;
  coverage: "answered" | "partial" | "none";
  parts: Array<{ part: string; covered: boolean }>;
  stripped: Array<{ segment: number; reason: string }>;
  conflictsAdded: number;
  draftSnapshot: Array<{ proposalId: string; reviewSeq: number; opId: string; draftId: string; digest: string }>;
}

export interface ValidatedAnswer {
  answerer: "ai" | "retrieval";
  label: string | null;
  coverage: "answered" | "partial" | "none";
  segments: ServedSegment[];
  conflicts: ConflictGroup[];
  report: AnswerReport;
}

interface Resolved {
  quote: VerifiedQuote;
}

function resolveAccepted(set: EvidenceSet, c: { nodeId: string; where: string; anchorId: string | null; support: string }): { found: Resolved } | { reason: ReportedCitation["reason"] } {
  const units = set.units.get(c.nodeId);
  if (!units) return { reason: set.nodes.has(c.nodeId) ? "not_shown" : "unknown_node" };
  const where = c.where as CitedPlace;
  const candidates = units.filter((u) => u.quote.where === where && (where !== "evidence" || c.anchorId === null || u.quote.anchorId === c.anchorId));
  if (candidates.length === 0) return { reason: "not_in_evidence_set" };
  const support = normalize(c.support);
  for (const u of candidates) {
    const hit = u.passages.find((p) => p === support);
    if (hit !== undefined) return { found: { quote: { ...u.quote, text: hit } } };
  }
  return { reason: "passage_not_found" };
}

/** A draft claim's title or body, as of the snapshot. Only reached for an id that belongs to the snapshot. */
function resolveDraft(items: readonly DraftEvidenceItem[], c: { nodeId: string; where: string; support: string }): { quote: DraftQuote } | { reason: ReportedCitation["reason"] } {
  const item = items.find((i) => i.draftId === c.nodeId);
  if (!item) return { reason: "draft_changed" };
  if (c.where !== "title" && c.where !== "body") return { reason: "not_in_evidence_set" };
  const text = c.where === "title" ? item.title : item.body;
  const support = normalize(c.support);
  const hit = passagesOf(text, false).find((p) => p === support);
  if (hit === undefined) return { reason: "passage_not_found" };
  return {
    quote: { nodeId: item.draftId, nodeTitle: item.title, where: c.where, text: hit, attribution: item.claim, proposalId: item.proposalId, reviewSeq: item.reviewSeq, opId: item.opId, draftId: item.draftId },
  };
}

export interface ValidateInput {
  question: string;
  output: AnswerOutput;
  set: EvidenceSet;
  drafts: readonly DraftEvidenceItem[];
  includeDrafts: boolean;
  answerer: "ai" | "retrieval";
}

/**
 * Applies §5.2 to a proposed answer. Pure: the same inputs always give the same report, and the model's own coverage
 * claim is only recorded.
 */
export function validateAnswer(input: ValidateInput): ValidatedAnswer {
  const { question, output, set } = input;
  // Without includeDrafts the draft scope is empty, so any draft citation is rejected (§5.2).
  const drafts: readonly DraftEvidenceItem[] = input.includeDrafts ? input.drafts : [];
  const citations: ReportedCitation[] = [];
  const stripped: AnswerReport["stripped"] = [];
  const segments: ServedSegment[] = [];
  const keptAccepted: VerifiedQuote[] = [];
  const seen = new Set<string>();
  const draftIds = new Set(drafts.map((d) => d.draftId));
  const key = (q: { nodeId: string; where: string; anchorId?: string | null; text: string }) => `${q.nodeId}|${q.where}|${q.anchorId ?? ""}|${q.text}`;
  let retrieved = 0;

  output.segments.forEach((seg, index) => {
    if (seg.kind === "unknown") {
      const text = seg.text.trim().slice(0, MAX_GAP_CHARS);
      if (text) segments.push({ kind: "unknown", text, origin: "model" });
      return;
    }
    if (seg.kind === "inference") {
      const quotes: VerifiedQuote[] = [];
      for (const c of seg.citations) {
        const r = acceptedOrReport(c, index);
        if (r && "quote" in r) quotes.push(r.quote);
      }
      const text = seg.text.trim().slice(0, MAX_INFERENCE_CHARS);
      if (text) segments.push({ kind: "inference", text, quotes: dedupe(quotes) });
      return;
    }
    // from_map: the segment text and the passage must be the same complete stored passage.
    const first = seg.citations[0];
    if (!first) {
      stripped.push({ segment: index, reason: "no_citation" });
      return;
    }
    const verdict = classify(first, index);
    if (!verdict) return;
    if ("draft" in verdict) {
      if (normalize(seg.text) !== verdict.draft.text) {
        mark(index, first, "stripped", "text_not_verbatim");
        stripped.push({ segment: index, reason: "text_not_verbatim" });
        return;
      }
      const dk = key(verdict.draft);
      if (!seen.has(dk)) {
        seen.add(dk);
        segments.push({ kind: "draft", quote: verdict.draft });
      }
      mark(index, first, "kept");
      return;
    }
    const quote = verdict.quote;
    if (normalize(seg.text) !== quote.text) {
      // The passage is real but the model's wording is not: show the stored passage as related context, never the model's text as a quote.
      mark(index, first, "downgraded", "text_not_verbatim");
      stripped.push({ segment: index, reason: "text_not_verbatim" });
      pushRelated(quote, "The answer's wording differed from this passage.");
      return;
    }
    const rel = isRelevant(question, quote.text, quote.nodeTitle);
    if (!rel.ok) {
      mark(index, first, "downgraded", "not_relevant", rel);
      pushRelated(quote, "Mentions the same things but may not answer the question.");
      return;
    }
    mark(index, first, "kept", undefined, rel);
    if (retrieved >= MAX_RETRIEVED_PER_ANSWER) return;
    const k = key(quote);
    if (seen.has(k)) return;
    seen.add(k);
    retrieved++;
    keptAccepted.push(quote);
    segments.push({ kind: "retrieved", quote });
  });

  function mark(segment: number, c: AnswerCitationOutput, verdict: CitationVerdict, reason?: ReportedCitation["reason"], relevance?: { ok: boolean; matched: string[] }): void {
    citations.push({ segment, nodeId: c.nodeId, where: c.where, verdict, ...(reason ? { reason } : {}), ...(relevance ? { relevance } : {}) });
  }
  function pushRelated(quote: VerifiedQuote, reason: string): void {
    const k = `related|${key(quote)}`;
    if (seen.has(k) || seen.has(key(quote))) return;
    seen.add(k);
    segments.push({ kind: "related", quote, reason });
  }
  function dedupe(list: VerifiedQuote[]): VerifiedQuote[] {
    const done = new Set<string>();
    return list.filter((q) => (done.has(key(q)) ? false : (done.add(key(q)), true)));
  }
  /** Resolves one citation against the right scope, recording the verdict when it cannot be used. */
  function classify(c: AnswerCitationOutput, index: number): { quote: VerifiedQuote } | { draft: DraftQuote } | null {
    if (draftIds.has(c.nodeId)) {
      const r = resolveDraft(drafts, c);
      if ("quote" in r) return { draft: r.quote };
      mark(index, c, "stripped", r.reason);
      return null;
    }
    const r = resolveAccepted(set, c);
    if ("found" in r) return { quote: r.found.quote };
    mark(index, c, "stripped", r.reason);
    return null;
  }
  function acceptedOrReport(c: AnswerCitationOutput, index: number): { quote: VerifiedQuote } | null {
    const v = classify(c, index);
    if (v && "quote" in v) {
      mark(index, c, "kept");
      return v;
    }
    if (v && "draft" in v) mark(index, c, "kept");
    return null;
  }

  // Coverage is decided by Explorer from the accepted, relevant quotes that were kept. Drafts never count toward it.
  const parts = questionParts(question).map((part) => ({ part, covered: keptAccepted.some((q) => isRelevant(part, q.text, q.nodeTitle).ok) }));
  const uncovered = parts.filter((p) => !p.covered);
  const coverage: ValidatedAnswer["coverage"] = keptAccepted.length === 0 ? "none" : uncovered.length === 0 ? "answered" : "partial";
  for (const p of uncovered) {
    segments.push({
      kind: "unknown",
      origin: keptAccepted.length === 0 ? "none" : "coverage",
      text: `Your map has no accepted statement that answers: ${p.part}`,
    });
  }
  for (const gap of output.gaps.slice(0, MAX_MODEL_GAPS)) {
    const text = gap.trim().slice(0, MAX_GAP_CHARS);
    if (text) segments.push({ kind: "unknown", text, origin: "model" });
  }

  // A cited claim's disagreements come from `contradicts` edges between accepted claims that were both served; never from title similarity.
  const conflicts: ConflictGroup[] = [];
  const cited = new Set(keptAccepted.map((q) => q.nodeId));
  const seenEdges = new Set<string>();
  for (const e of set.edges) {
    if (e.type !== "contradicts" || seenEdges.has(e.id)) continue;
    const pairs: Array<[string, string]> = [];
    if (cited.has(e.sourceId)) pairs.push([e.sourceId, e.targetId]);
    if (cited.has(e.targetId)) pairs.push([e.targetId, e.sourceId]);
    for (const [about, other] of pairs) {
      const title = set.units.get(other)?.find((u) => u.quote.where === "title");
      const aboutTitle = set.units.get(about)?.find((u) => u.quote.where === "title");
      if (!title || !aboutTitle || seenEdges.has(e.id)) continue;
      seenEdges.add(e.id);
      conflicts.push({ about: aboutTitle.quote.text, edgeId: e.id, quote: title.quote });
    }
  }

  return {
    answerer: input.answerer,
    label: input.answerer === "retrieval" ? RETRIEVAL_LABEL : null,
    coverage,
    segments,
    conflicts,
    report: {
      citations,
      modelCoverage: output.coverage,
      coverage,
      parts,
      stripped,
      conflictsAdded: conflicts.length,
      draftSnapshot: drafts.map((d) => ({ proposalId: d.proposalId, reviewSeq: d.reviewSeq, opId: d.opId, draftId: d.draftId, digest: d.digest })),
    },
  };
}

// ------------------------------------------------------------------ reading the model's answer

/** Parses the runtime's answer one segment at a time. A malformed segment is dropped; an unparseable structure is a contract mismatch. */
export function toAnswerOutput(raw: unknown): AnswerOutput {
  const parsed = RuntimeAnswerOutputSchema.safeParse(raw);
  if (!parsed.success) throw new ProducerError("The AI service returned an answer that does not match the contract. Nothing was saved; you can retry.", "report_contract_mismatch", true, true);
  const segments: AnswerOutput["segments"] = [];
  for (const raw of parsed.data.segments) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Record<string, unknown>;
    const kind = s.kind === "from_map" || s.kind === "inference" || s.kind === "unknown" ? s.kind : null;
    if (!kind || typeof s.text !== "string") continue;
    const citations: AnswerOutput["segments"][number]["citations"] = [];
    for (const c of Array.isArray(s.citations) ? s.citations : []) {
      const r = c as Record<string, unknown>;
      if (typeof r?.nodeId !== "string" || typeof r.support !== "string") continue;
      const where = r.where === "title" || r.where === "body" || r.where === "evidence" ? r.where : null;
      if (!where) continue;
      citations.push({ nodeId: r.nodeId, where, anchorId: typeof r.anchorId === "string" ? r.anchorId : null, support: r.support });
    }
    segments.push({ kind, text: s.text, citations });
  }
  const coverage = parsed.data.coverage === "answered" || parsed.data.coverage === "partial" || parsed.data.coverage === "none" ? parsed.data.coverage : "none";
  return { coverage, segments, gaps: parsed.data.gaps ?? [] };
}

// ------------------------------------------------------------------ the no-AI answer (§5.4)

/**
 * The deterministic answerer: the ranked context nodes as citations, with each node's title and the first relevant verified
 * evidence quote, then the same validation as any answer. It writes no prose of its own.
 */
export function retrievalAnswerOutput(question: string, set: EvidenceSet, drafts: readonly DraftEvidenceItem[], order: readonly string[]): AnswerOutput {
  const segments: AnswerOutput["segments"] = [];
  let nodes = 0;
  for (const id of order) {
    const units = set.units.get(id);
    if (!units) continue;
    const title = units.find((u) => u.quote.where === "title")!;
    const relevantBody = units.find((u) => u.quote.where === "body" && u.passages.some((p) => isRelevant(question, p, title.quote.text).ok));
    const relevantEvidence = units.find((u) => u.quote.where === "evidence" && u.passages.some((p) => isRelevant(question, p, title.quote.text).ok));
    if (!isRelevant(question, title.quote.text, "").ok && !relevantBody && !relevantEvidence) continue;
    const add = (u: Unit | undefined, passage: string | undefined) => {
      if (u && passage) segments.push({ kind: "from_map", text: passage, citations: [{ nodeId: id, where: u.quote.where, anchorId: u.quote.anchorId, support: passage }] });
    };
    add(title, title.passages[0]);
    add(relevantBody, relevantBody?.passages.find((p) => isRelevant(question, p, title.quote.text).ok));
    add(relevantEvidence, relevantEvidence?.passages.find((p) => isRelevant(question, p, title.quote.text).ok));
    if (++nodes >= 8) break;
  }
  for (const d of drafts) {
    if (!isRelevant(question, `${d.title}\n${d.body}`, "").ok) continue;
    segments.push({ kind: "from_map", text: d.title, citations: [{ nodeId: d.draftId, where: "title", anchorId: null, support: d.title }] });
  }
  return { coverage: "none", segments, gaps: [] };
}

// ------------------------------------------------------------------ draft snapshot

export interface DraftCandidate {
  proposalId: string;
  reviewSeq: number;
  opId: string;
  draftId: string;
  type: string;
  title: string;
  body: string;
  claim: { origin: ClaimAttribution["origin"]; speaker: string | null };
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Picks the drafts an `includeDrafts` ask may use: those that match the question lexically or that sit on a claim in the accepted
 * evidence set, ranked deterministically and bounded. The result is the snapshot the answer is validated against; it is
 * taken once, so a draft edited, rejected or committed while the run is in flight cannot change what was cited.
 */
export async function selectDraftSnapshot(question: string, candidates: readonly DraftCandidate[], acceptedNodeIds: ReadonlySet<string>, relatedToAccepted: ReadonlySet<string>): Promise<DraftEvidenceItem[]> {
  const q = termSet(question);
  const scored = candidates
    .map((c) => {
      const terms = termSet(`${c.title}\n${c.body}`);
      const matched = [...q].filter((t) => terms.has(t)).length;
      const linked = relatedToAccepted.has(c.draftId) || acceptedNodeIds.has(c.draftId) ? 1 : 0;
      return { c, matched, linked };
    })
    .filter((s) => s.matched > 0 || s.linked > 0)
    .sort((a, b) => b.matched + b.linked - (a.matched + a.linked) || a.c.proposalId.localeCompare(b.c.proposalId) || a.c.opId.localeCompare(b.c.opId));
  const out: DraftEvidenceItem[] = [];
  let chars = 0;
  for (const { c } of scored) {
    const size = c.title.length + c.body.length;
    if (out.length >= DRAFT_MAX_ITEMS || chars + size > DRAFT_MAX_CHARS) continue;
    chars += size;
    out.push({ ...c, digest: await sha256(`${c.title}\u0000${c.body}`) });
  }
  return out;
}

/** The labelled draft section handed to the answerer: pending claims, not accepted, with their draft ids. */
export function draftContextText(items: readonly DraftEvidenceItem[]): string {
  if (items.length === 0) return "";
  return [
    "The following JSON Lines are PENDING DRAFT claims. They are not accepted, may change, and must be cited only as drafts.",
    ...items.map((d) => JSON.stringify({ t: "draft_node", id: d.draftId, proposal: d.proposalId, reviewSeq: d.reviewSeq, type: d.type, title: d.title, body: d.body, claim: d.claim })),
  ].join("\n");
}
