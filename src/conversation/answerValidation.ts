import type { ClaimAttribution } from "../domain/types";
import { termFrequencies } from "../retrieval/tokenize";
import type { RetrievedEdge, RetrievedNode } from "../retrieval/types";
import type { AnswerCitationOutput, AnswerOutput } from "./answerContract";
import { AnswerOutputSchema } from "./answerContract";
import type { AnswerReport, CitedPlace, CitationVerdict, ConflictGroup, DraftOp, DraftQuote, ReportedCitation, ServedSegment, ValidatedAnswer, VerifiedQuote } from "./answerTypes";
import { ProducerError } from "./errors";

export type { AnswerReport, ConflictGroup, DraftQuote, ReportedCitation, ServedSegment, ValidatedAnswer, VerifiedQuote } from "./answerTypes";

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
  /** The citable id of this draft change: the new claim's id, or the operation id for an update or attachment. */
  draftId: string;
  op: DraftOp;
  /** The accepted claim an update or attachment is about. */
  targetNodeId: string | null;
  /** Hash of the exact title, body, lines and operation the snapshot holds. */
  digest: string;
  type: string;
  /** What a citation to `title` may quote; empty when this change does not set a title. */
  title: string;
  /** What a citation to `body` may quote (for proposed evidence, its quote); empty when none. */
  body: string;
  /** The claim this draft is about, for display. */
  displayTitle: string;
  lines: { start: number; end: number } | null;
  claim: { origin: ClaimAttribution["origin"]; speaker: string | null };
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+/g, " ").replace(/\n+/g, "\n").trim();
}

/** Abbreviations after which a full stop does not end a sentence. */
const ABBREVIATIONS = new Set(["e.g", "i.e", "etc", "vs", "mr", "mrs", "ms", "dr", "prof", "inc", "ltd", "co", "no", "fig", "approx", "est", "u.s", "u.k", "a.m", "p.m", "st", "jr", "sr", "cf", "al"]);

const BLOCK_START = /^\s*(?:[-*+•]\s|\d+[.)]\s|#{1,6}\s|>|\||(?:user|assistant|human|ai|me|you|用户|助手|我|你)\s*[:：])/i;
const TERMINATOR_END = /[.!?。！？]["'’”)\]]*\s*$/;

/**
 * Whether the line break at `index` ends a block. A single break inside a wrapped sentence does not: the lines before and after
 * it are one sentence, so a qualifier ("It is false that", "According to Bob,") cannot be separated from what it qualifies.
 * A break ends a block after a blank line, after a line that ends a sentence, or before a list item, heading, quote, table row
 * or speaker label.
 */
/** A full stop at `i` (the run of closers ends at `end`) that does not end a sentence: an abbreviation, an initial, or a lowercase continuation. */
function stopContinues(text: string, i: number, end: number): boolean {
  const word = /([A-Za-z][A-Za-z.]*)$/.exec(text.slice(0, i))?.[1]?.toLowerCase() ?? "";
  // Quote and list markers in front of the next line are not part of what follows.
  const rest = text.slice(end).replace(/^(?:[\s>]|[-*+•]\s)+/, "");
  return ABBREVIATIONS.has(word) || /^[A-Za-z]$/.test(word) || (rest !== "" && /^\p{Ll}/u.test(rest));
}

function isHardBreak(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const before = text.slice(lineStart, index);
  if (!before.trim()) return true;
  if (TERMINATOR_END.test(before)) {
    // The same decision as the punctuation path: "Dr." at the end of a line does not end the sentence.
    const trimmed = before.trimEnd();
    let runStart = trimmed.length;
    while (runStart > 0 && ".!?。！？\"')]”’".includes(trimmed[runStart - 1]!)) runStart--;
    const first = [...trimmed.slice(runStart)].findIndex((c) => ".!?。！？".includes(c));
    const at = lineStart + runStart + first;
    if (text[at] !== "." || !stopContinues(text, at, lineStart + trimmed.length)) return true;
  }
  const nextEnd = text.indexOf("\n", index + 1);
  const next = text.slice(index + 1, nextEnd === -1 ? text.length : nextEnd);
  // A wrapped list item or quote continues on the next line; only a heading or a table row is complete on its own line.
  if (!next.trim() || /^\s*(?:#{1,6}\s|\|)/.test(before)) return true;
  // Adjacent lines of one blockquote, at the same depth, are one quote.
  const depth = (line: string) => (/^\s*((?:>\s*)+)/.exec(line)?.[1]?.match(/>/g) ?? []).length;
  if (depth(before) > 0 && depth(before) === depth(next) && next.replace(/^[\s>]+/, "").trim()) return false;
  if (BLOCK_START.test(next)) return true;
  return false;
}

/**
 * The complete sentences of a text, as the exact spans of the stored text (never reformatted). A full stop ends a sentence only
 * when whitespace follows it and what follows does not continue the sentence (a lowercase letter), and never inside a number
 * ("10.5%"), an abbreviation ("e.g.", "U.S.") or an initial. When in doubt it does not split: a missed boundary only makes
 * the sentence a longer passage, while a false one would let a fragment pass as a whole sentence.
 */
export function sentenceSpans(text: string): string[] {
  const spans: string[] = [];
  let start = 0;
  const push = (end: number) => {
    const span = text.slice(start, end).trim();
    if (span) spans.push(span);
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") {
      if (isHardBreak(text, i)) push(i);
      continue;
    }
    if ("!?。！？".includes(ch) || ch === ".") {
      let end = i + 1;
      while (end < text.length && ".!?。！？\"')]”’".includes(text[end]!)) end++;
      const next = text[end];
      const cjk = ch === "。" || ch === "！" || ch === "？";
      if (next !== undefined && !cjk && !/\s/.test(next)) {
        i = end - 1;
        continue; // "10.5", "a.b", "v2.0": no boundary inside a token
      }
      if (ch === "." && stopContinues(text, i, end)) {
        i = end - 1;
        continue;
      }
      push(end);
      i = end - 1;
    }
  }
  push(text.length);
  return spans;
}

/** The whole text and, when it is stored complete, each complete sentence of it. A cut-off tail is never a passage. */
function passagesOf(text: string, truncated: boolean): string[] {
  const out: string[] = [];
  const whole = text.trim();
  if (!whole) return out;
  if (!truncated) out.push(whole);
  const parts = sentenceSpans(text);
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
const QUANTITY_RE = /\b(?:how many|how much|percent(?:age)?|proportion|rate|number of|count|share of)\b|多少|几个|比例|百分|率/i;
const HAS_QUANTITY = /\d|[一二三四五六七八九十百千万半]/;

function termSet(text: string): Set<string> {
  return new Set(termFrequencies(text, { query: true }).keys());
}

/**
 * Deterministic relevance of one passage to one question (or one part of it). The passage's own words must carry the
 * question's subject *and* relation (at least two shared terms when it has two); a node title that merely shares the words
 * does not count. A requested year must appear in the passage or its claim's title (a missing one fails, as does a different
 * one), and a question asking for a quantity needs a number in the passage. A passage that is itself a question is never an
 * answer. Relevance permits displaying a quote; it does not say the quote answers the question.
 */
export function isRelevant(question: string, passage: string, nodeTitle: string): { ok: boolean; matched: string[] } {
  const q = termSet(question);
  if (q.size === 0) return { ok: false, matched: [] };
  if (/[?？]\s*$/.test(passage.trim())) return { ok: false, matched: [] };
  const p = termSet(passage);
  const matched = [...q].filter((t) => p.has(t));
  const years: string[] = question.match(YEAR_RE) ?? [];
  const found: string[] = `${passage} ${nodeTitle}`.match(YEAR_RE) ?? [];
  const yearOk = years.length === 0 || found.some((y) => years.includes(y));
  const quantityOk = !QUANTITY_RE.test(question) || HAS_QUANTITY.test(passage);
  return { ok: yearOk && quantityOk && matched.length >= Math.min(2, q.size), matched };
}

const NEGATION_RE = /\b(?:not|no|never|none|nothing|without|cannot|lack(?:s|ed|ing)?|unknown|unmeasured|unavailable|unreported|pending|deferred|delayed|postponed|withheld|forthcoming|tbd|n't)\b|n't\b|没有|未(?!来)|无法|不是|不能|不会|不曾|并非|从未|尚未|没能|没/i;
/** A stated reason. "Since" is not here: it is as often a time as a cause. */
const CAUSAL_RE = /\b(?:because|due to|owing to|as a result|caused?|causes|reasons?|therefore|thus|leads? to|led to|result(?:s|ed)? in|so that)\b|因为|由于|导致|原因|所以|因此|造成|引起/i;
const WHY_RE = /\bwhy\b|\bhow come\b|为什么|为何|怎么会|原因/i;
const WHEN_RE = /\bwhen\b|什么时候|何时|哪一年|哪天/i;
/** A question for a ratio: only a percentage or fraction states one. */
const RATE_RE = /\b(?:percent(?:age)?|proportion|rate|share of)\b|比例|百分|率/i;
/** A question for a count: a number counting the thing asked about. */
const COUNT_RE = /\b(?:how many|number of|count)\b|多少|几个/i;
const PERCENT_IN = /\d[\d,.]*\s*(?:%|％|‰|percent\b|per cent\b)|\b\d+\s*(?:\/|out of)\s*\d+\b|百分之|[一二三四五六七八九十]成/i;
const DATE_IN = /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d|\bq[1-4]\b|\b\d{1,2}[/-]\d{1,2}\b|\b(?:day|week|month|year)s?\s+\d+|\d+\s*(?:年|月|日|号|天|周)/i;


/** Words that may sit between a measure and its number: "churn rate WAS 12%", "put the rate AT 12%", "fell TO 4%". */
const LINKING = new Set(["was", "is", "were", "are", "be", "been", "at", "to", "of", "by", "from", "stood", "fell", "rose", "grew", "dropped", "hit", "around", "about", "roughly", "approximately", "nearly", "up", "down", "a", "an", "the", "remained", "increased", "decreased", "declined", "climbed", "totaled", "totalled", "as", "high", "low", "only", "just", "now", "currently"]);
/** Words that may follow a rate without naming something else ("12% in 2025", "12% during onboarding"). */
const AFTER_RATE = new Set(["in", "during", "for", "among", "across", "over", "after", "before", "at", "by", "from", "to", "on", "and", "but", "or", "with", "as", "versus", "vs", "than", "up", "down", "higher", "lower", "of", "per", "each", "every", "this", "last", "the", "a", "an", "is", "was", "were", "are"]);

/**
 * A percentage or fraction that is the rate of the thing asked about. The number must be tied to the requested measure: the word
 * before it (skipping "was", "at", "fell to"…) names what is asked ("churn rate was 12%", "put the churn rate at 12%"), and what
 * follows it does not name something else ("90% completion"). "40% of new users" counts when the new users are what was asked
 * about; "90% of cohorts" and "the report reached 90%" never do.
 */
const CLAUSE_CUT = /[,;，；]/;
/** Words that end a measure phrase: what comes before them is another sentence part ("the report FOUND the conversion rate…"). */
const PHRASE_BREAK = new Set(["found", "reported", "report", "reports", "showed", "shows", "said", "says", "noted", "that", "put", "puts", "covered", "reached", "with", "and", "but", "while", "because", "although", "which", "where", "stated", "states", "estimated", "measured", "saw", "had", "has", "have", "finds", "finding", "study", "survey", "analysis", "found"]);
/** A number that is a change, not a level: "12% lower", "fell by 4%", "up from". */
const RELATIVE_AFTER = new Set(["lower", "higher", "less", "more", "fewer", "greater", "smaller", "larger", "points", "point", "pp", "increase", "decrease", "drop", "rise", "growth", "change", "improvement", "reduction", "reduced", "increased", "decreased", "better", "worse", "below", "above"]);
/**
 * What may stand before a figure that states a level: the measure itself, a copula or preposition, an attribution ("the report
 * found"), a date. Anything else ("we want", "assuming", "ideally", "unless", "rumor has it", "估计", "希望") is a mood or a
 * qualifier the validator does not understand, so the figure is not taken as the measured level.
 */
const LEVEL_WORDS = new Set(["the", "a", "an", "in", "for", "during", "of", "at", "by", "from", "to", "on", "as", "that", "this", "was", "were", "is", "are", "be", "been", "report", "reports", "reported", "put", "puts", "found", "finds", "showed", "shows", "show", "measured", "recorded", "noted", "stated", "according", "study", "survey", "data", "analysis", "average", "overall", "annual", "yearly", "monthly", "total", "current", "final", "stood", "fell", "rose", "hit", "remained", "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december", "q1", "q2", "q3", "q4"]);
const CJK_LEVEL_TEXT = /报告|数据|显示|表明|统计|全年|平均|整体|当前|目前|达到|约为|大约|仅为|根据|据|为|是|达|占|约|的|在|中|该|此|年|月|日|度|季/g;

function isLevelLead(before: string, askedWords: ReadonlySet<string>): boolean {
  if (/\p{Script=Han}/u.test(before)) {
    const keep = new Set(askedWords);
    const rest = before.replace(YEAR_RE, " ").replace(/[\d\s.,，。；;:：%（）()\-]/g, "").replace(CJK_LEVEL_TEXT, "");
    return [...rest].every((ch) => keep.has(ch));
  }
  return (before.match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => {
    const word = w.toLowerCase();
    return /^\d/.test(word) || LEVEL_WORDS.has(word) || LINKING.has(word) || askedWords.has(word) || [...termSet(word)].some((t) => askedWords.has(t));
  });
}

/** Before a figure: bounds, changes, targets and hypotheticals, which are not the measured level. */
const CJK_NOT_A_LEVEL = /超过|超出|低于|高于|不到|不足|至少|最高|最低|最多|最少|下降|上升|增长|减少|提高|降低|同比|环比|目标|预计|预期|预测|计划|假设|如果|不超过|大于|小于/;
const ENGLISH_NOT_A_LEVEL = /\b(?:target(?:s|ed|ing)?|goal|aims?|aimed|forecast|projected|expected|predicted|planned|budget(?:ed)?|would|could|should|might|if|whether|hope[sd]?|wish(?:es|ed)?)\b/i;
const RELATIVE_BEFORE = new Set(["over", "under", "above", "below", "least", "most", "than", "exceeding", "between", "by", "up", "down", "fell", "rose", "grew", "dropped", "increased", "decreased", "declined", "climbed", "improved", "reduced", "cut", "gained", "lost"]);

function statesRate(question: string, passage: string): boolean {
  const asked = termSet(question);
  const names = (w: string) => [...termSet(w)].some((t) => asked.has(t)) || RATE_RE.test(w);
  // What distinguishes the requested metric or event: everything asked except the year and the generic word for a ratio
  // ("churn" in "churn rate", not "rate"). All of it must belong to the same phrase as the number.
  const distinct = [
    ...termSet(
      question
        .replace(YEAR_RE, " ")
        .replace(/是多少|多少|是什么|什么|为什么|为何|占比|占|的|年/g, " ")
        .replace(new RegExp(RATE_RE.source, "gi"), " ")
        .replace(/\b(?:was|were|is|are|did|does|do|has|have|had|been|be|what|which|how|much|many)\b/gi, " "),
    ),
  ];
  // The head of the requested measure is the word right before the ratio word ("churn" in "churn rate"): it must name the
  // measure the number belongs to, so a conversion rate in a churn report is not a churn rate.
  const headWord = /([\p{L}\p{N}-]+)\s+(?:rate|percentage|proportion)\b/iu.exec(question.replace(YEAR_RE, " "))?.[1]?.toLowerCase() ?? null;
  const head = headWord && !/^(?:the|a|an|of|what|was|were|is|are|did|does|do|this|that|its|their|our)$/.test(headWord) ? termSet(headWord) : new Set<string>();
  const askedWords = new Set<string>([...(question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []), ...[...question].filter((ch) => /\p{Script=Han}/u.test(ch))]);
  const holdsAll = (text: string) => {
    const have = termSet(text);
    return distinct.every((t) => have.has(t));
  };
  const clean = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  for (const m of passage.matchAll(new RegExp(PERCENT_IN.source, "gi"))) {
    const at = m.index ?? 0;
    const afterText = passage.slice(at + m[0].length).trimStart();
    const after = afterText.split(/\s+/).filter(Boolean);
    const next = clean(after[0] ?? "");
    if (next === "of") {
      // "40% of new users churn during onboarding": the thing counted and the event belong to this clause.
      // The clause after "of" must say exactly what was asked and nothing else: "avoided churn", "who churn … return later",
      // "say churn" are different statements with the same words.
      const clause = (afterText.split(CLAUSE_CUT)[0] ?? "").replace(/^\s*of\s+/i, "").replace(/[.。!?！？]+\s*$/, "");
      const said = [...termSet(clause.replace(YEAR_RE, " "))];
      if (said.length === distinct.length && said.every((t, i) => t === distinct[i])) return true;
      continue;
    }
    if (RELATIVE_AFTER.has(next)) continue;
    if (next && !/^\p{Script=Han}/u.test(next) && !AFTER_RATE.has(next) && ![...termSet(next)].some((t) => asked.has(t))) continue;
    const beforeText = passage.slice(0, at);
    if (/\p{Script=Han}$/u.test(beforeText.trimEnd())) {
      // A level is stated with "为/是/达到/占" right before it; bounds, changes, targets and hypotheticals are not the rate.
      const lead = beforeText.trimEnd().split(/[，。；,;]/).pop() ?? "";
      const tail = (afterText.split(/[，。；,;]/)[0] ?? "").replace(YEAR_RE, " ").replace(/[年月日（）()\s的时中]/g, "");
      if (/(?:为|是|达到|达|占)$/.test(lead) && !CJK_NOT_A_LEVEL.test(beforeText) && isLevelLead(beforeText, askedWords) && !/^(?:以上|以下|以内)/.test(afterText) && tail === "" && holdsAll(lead)) return true;
      continue;
    }
    if (/\bas\s+(?:high|low|much|many|great|large|small)\s+as\s*$/i.test(beforeText) || ENGLISH_NOT_A_LEVEL.test(beforeText) || /\bmay\b/.test(beforeText) || !isLevelLead(beforeText, askedWords)) continue;
    const raw = beforeText.split(/\s+/).filter(Boolean);
    if (raw.length && RELATIVE_BEFORE.has(clean(raw[raw.length - 1]!))) continue;
    if (raw.length > 1 && clean(raw[raw.length - 1]!) === "to" && clean(raw[raw.length - 2]!) === "up") continue;
    // Nothing may narrow the figure after it ("12% in the pilot cohort only"); a year, a preposition or the asked words may.
    if (!/^\p{Script=Han}/u.test(next)) {
      const tail = (afterText.split(CLAUSE_CUT)[0] ?? "").replace(YEAR_RE, " ");
      const allowed = new Set([...asked, ...[...AFTER_RATE].flatMap((w) => [...termSet(w)])]);
      if ([...termSet(tail)].some((t) => !allowed.has(t))) continue;
    }
    // The measure phrase: the words right before the number, past "was"/"at"/"fell to", up to a verb or clause that starts another phrase.
    let end = raw.length;
    while (end > 0 && LINKING.has(clean(raw[end - 1]!))) end--;
    const phrase: string[] = [];
    for (let i = end - 1; i >= 0 && phrase.length < 6; i--) {
      const w = clean(raw[i]!);
      if (!w || PHRASE_BREAK.has(w)) break;
      phrase.unshift(w);
      if (/[,;:.]$/.test(raw[i]!) && i < end - 1) { phrase.shift(); break; }
    }
    const named = termSet(phrase.join(" "));
    if (phrase.length && names(phrase[phrase.length - 1]!) && [...head].every((t) => named.has(t)) && holdsAll(beforeText)) return true;
  }
  return false;
}

/** The numbers of a passage with the three words after each (what they count). */
function countedThings(passage: string): Array<{ following: string[]; preceding: string }> {
  const out: Array<{ following: string[]; preceding: string }> = [];
  for (const m of passage.matchAll(/\d[\d,.]*%?|[一二三四五六七八九十百千万半]+/gu)) {
    const rest = passage.slice((m.index ?? 0) + m[0].length);
    out.push({ following: rest.split(/\s+/).filter(Boolean).slice(0, 3), preceding: passage.slice(0, m.index ?? 0).split(/\s+/).filter(Boolean).slice(-1)[0] ?? "" });
  }
  return out;
}

/**
 * Whether a relevant passage actually supplies what the question asks for. Words in common are enough to *show* a passage
 * (as related context) but not to say it answers: a passage that denies, or says something was not measured, never answers an
 * affirmative question; a "why" needs a stated reason; a ratio needs a percentage or fraction; a count needs a number that
 * counts what was asked about; a "when" needs a date. A year the question named is not itself an answer. When this cannot be
 * established the passage stays related context and the question keeps its Unknown.
 */
export function supplies(question: string, passage: string, nodeTitle: string): boolean {
  if (!isRelevant(question, passage, nodeTitle).ok) return false;
  if (NEGATION_RE.test(passage) && !NEGATION_RE.test(question)) return false;
  if (WHY_RE.test(question) && !CAUSAL_RE.test(passage)) return false;
  const years: string[] = question.match(YEAR_RE) ?? [];
  const withoutYears = years.reduce((acc, y) => acc.split(y).join(" "), passage);
  if (RATE_RE.test(question) && !statesRate(question, withoutYears)) return false;
  if (COUNT_RE.test(question)) {
    const asked = termSet(question);
    const counts = countedThings(withoutYears).some((c) => c.following.some((w) => [...termSet(w)].some((t) => asked.has(t))) || [...termSet(c.preceding)].some((t) => asked.has(t)));
    if (!counts) return false;
  }
  if (WHEN_RE.test(question) && !DATE_IN.test(passage)) return false;
  return true;
}

/** The question's separately answerable parts: the question itself, or each sentence of a multi-part one. */
export function questionParts(question: string): string[] {
  const parts = question.split(/[?？;；\n]+/).map((s) => s.trim()).filter((s) => termSet(s).size > 0);
  return parts.length ? parts : [question.trim()];
}

// ------------------------------------------------------------------ the validated answer

interface Resolved {
  quote: VerifiedQuote;
}

function resolveAccepted(set: EvidenceSet, c: { nodeId: string; where: string; anchorId: string | null; support: string }): { found: Resolved } | { reason: ReportedCitation["reason"] } {
  const units = set.units.get(c.nodeId);
  if (!units) return { reason: set.nodes.has(c.nodeId) ? "not_shown" : "unknown_node" };
  const where = c.where as CitedPlace;
  const candidates = units.filter((u) => u.quote.where === where && (where !== "evidence" || u.quote.anchorId === c.anchorId));
  if (candidates.length === 0) return { reason: "not_in_evidence_set" };
  const support = normalize(c.support);
  for (const u of candidates) {
    const hit = u.passages.find((p) => normalize(p) === support);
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
  const hit = passagesOf(text, false).find((p) => normalize(p) === support);
  if (hit === undefined) return { reason: "passage_not_found" };
  return {
    quote: {
      nodeId: item.draftId,
      nodeTitle: item.displayTitle,
      where: c.where,
      text: hit,
      attribution: item.claim,
      proposalId: item.proposalId,
      reviewSeq: item.reviewSeq,
      opId: item.opId,
      draftId: item.draftId,
      op: item.op,
      targetNodeId: item.targetNodeId,
      lines: item.lines,
    },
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
      if (normalize(seg.text) !== normalize(verdict.draft.text)) {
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
    if (normalize(seg.text) !== normalize(quote.text)) {
      // The passage is real but the model's wording is not: show the stored passage as related context, never the model's text as a quote.
      mark(index, first, "downgraded", "text_not_verbatim");
      stripped.push({ segment: index, reason: "text_not_verbatim" });
      pushRelated(quote, "The answer's wording differed from this passage.");
      return;
    }
    const asks = quote.where === "title" && set.nodes.get(quote.nodeId)?.type === "question";
    const rel = asks ? { ok: false, matched: [] as string[] } : isRelevant(question, quote.text, quote.nodeTitle);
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
  const partTexts = questionParts(question);
  const partTerms = partTexts.map(termSet);
  const used = new Set<VerifiedQuote>();
  const parts = partTexts.map((part, i) => {
    // With several parts, a quote must speak to what is particular to this part, not only to the subject they share,
    // and one quote covers one part.
    const distinctive = partTerms.length > 1 ? [...partTerms[i]!].filter((t) => partTerms.some((other, j) => j !== i && !other.has(t))) : [];
    const hit = keptAccepted.find((q) => {
      if (used.has(q) || (q.where === "title" && set.nodes.get(q.nodeId)?.type === "question")) return false;
      if (!supplies(part, q.text, q.nodeTitle)) return false;
      if (distinctive.length === 0) return true;
      const own = termSet(q.text);
      return distinctive.some((t) => own.has(t));
    });
    if (hit) used.add(hit);
    return { part, covered: hit !== undefined };
  });
  const uncovered = parts.filter((p) => !p.covered);
  const coverage: ValidatedAnswer["coverage"] = uncovered.length === parts.length ? "none" : uncovered.length === 0 ? "answered" : "partial";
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

/**
 * Reads the capability's answer against the published artifact schema. A schema violation anywhere (a null segment, a missing
 * field, an unknown kind or place, a non-string anchor) fails the whole turn as a retryable contract mismatch: nothing is
 * repaired or partially kept. A well-formed citation that Explorer cannot ground is not a schema problem; it becomes a
 * validation verdict later.
 */
export function toAnswerOutput(raw: unknown): AnswerOutput {
  const parsed = AnswerOutputSchema.safeParse(raw);
  if (!parsed.success) throw new ProducerError("The AI service returned an answer that does not match the contract. Nothing was saved; you can retry.", "report_contract_mismatch", true, true);
  return parsed.data;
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
    const place = d.title && isRelevant(question, d.title, "").ok ? "title" : d.body && isRelevant(question, d.body, "").ok ? "body" : null;
    if (!place) continue;
    const text = place === "title" ? d.title : d.body;
    segments.push({ kind: "from_map", text, citations: [{ nodeId: d.draftId, where: place, anchorId: null, support: text }] });
  }
  return { coverage: "none", segments, gaps: [] };
}

// ------------------------------------------------------------------ draft snapshot

export type DraftCandidate = Omit<DraftEvidenceItem, "digest">;

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Picks the pending draft operations an `includeDrafts` ask may use, across every open proposal: those that match the question
 * lexically or that sit on a claim in the accepted evidence set. They are ranked first and bounded after, so a matching draft
 * is never hidden behind unrelated ones; what does not fit is counted and reported. The result is the snapshot the answer is
 * validated against; it is taken once, so a draft edited, rejected or committed while the run is in flight cannot change what was cited.
 */
export async function selectDraftSnapshot(
  question: string,
  candidates: readonly DraftCandidate[],
  acceptedNodeIds: ReadonlySet<string>,
  relatedToAccepted: ReadonlySet<string>,
): Promise<{ items: DraftEvidenceItem[]; omitted: number }> {
  const q = termSet(question);
  const scored = candidates
    .map((c) => {
      const terms = termSet(`${c.title}\n${c.body}\n${c.displayTitle}`);
      const matched = [...q].filter((t) => terms.has(t)).length;
      const linked = relatedToAccepted.has(c.draftId) || (c.targetNodeId !== null && acceptedNodeIds.has(c.targetNodeId)) ? 1 : 0;
      return { c, matched, linked };
    })
    .filter((s) => s.matched > 0 || s.linked > 0)
    .sort((a, b) => b.matched + b.linked - (a.matched + a.linked) || a.c.proposalId.localeCompare(b.c.proposalId) || a.c.opId.localeCompare(b.c.opId));
  const items: DraftEvidenceItem[] = [];
  let chars = 0;
  let omitted = 0;
  for (const { c } of scored) {
    const size = c.title.length + c.body.length;
    if (items.length >= DRAFT_MAX_ITEMS || chars + size > DRAFT_MAX_CHARS) {
      omitted++;
      continue;
    }
    chars += size;
    items.push({ ...c, digest: await sha256([c.op, c.targetNodeId ?? "", c.title, c.body, c.lines ? `${c.lines.start}-${c.lines.end}` : ""].join("\u0000")) });
  }
  return { items, omitted };
}

/** The labelled draft section handed to the answerer: pending claims, not accepted, with their draft ids. */
export function draftContextText(items: readonly DraftEvidenceItem[]): string {
  if (items.length === 0) return "";
  return [
    "The following JSON Lines are PENDING DRAFT changes. They are not accepted, may change, and must be cited only as drafts, by their draft id.",
    ...items.map((d) =>
      JSON.stringify({ t: "draft_change", id: d.draftId, op: d.op, about: d.targetNodeId, proposal: d.proposalId, reviewSeq: d.reviewSeq, type: d.type, title: d.title, body: d.body, lines: d.lines, claim: d.claim }),
    ),
  ].join("\n");
}
