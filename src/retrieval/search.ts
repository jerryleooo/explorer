import { perspectiveBucket } from "../domain/attribution";
import { RetrievalError } from "./errors";
import { postingsOf, type PostingField } from "./postings";
import { compareRank, fieldWeight } from "./rank";
import { AnchorWindows, NodeStates, Round } from "./reader";
import type { Session } from "./session";
import { termPostings, type NodeState } from "./statements";
import { TOKENIZER_VERSION, compareBytes } from "./tokenize";
import type { Filters, RetrievalPurpose } from "./types";

/** Postings read per term; a term with more is a common term and is skipped (§5.4). */
export const POSTING_CAP = 400;
const NODE_CHUNK = 90;
export const ANCHORS_INDEXED = 32;

export interface Scored {
  node: NodeState;
  score: number;
  fields: Set<PostingField>;
  terms: Set<string>;
}

export interface LexicalParams {
  terms: string[];
  purpose: RetrievalPurpose;
  filters?: Filters;
  /** Items wanted after the cursor; `limit + 1` valid items are collected to detect `hasMore`. */
  limit: number;
  after?: { score: number; nodeId: string };
  omittedQueryTerms: number;
}

export interface LexicalResult {
  items: Scored[];
  hasMore: boolean;
  coverage: { matchedTerms: string[]; unmatchedTerms: string[]; skippedTerms: string[]; omittedQueryTerms: number };
}

export function passesFilters(node: NodeState, f: Filters | undefined): boolean {
  if (!f) return true;
  if (f.nodeTypes && !f.nodeTypes.includes(node.type)) return false;
  if (f.statuses && !f.statuses.includes(node.status)) return false;
  if (f.domains && !f.domains.includes(node.domain)) return false;
  if (f.perspectives && !f.perspectives.includes(perspectiveBucket(node.claimAttribution))) return false;
  return true;
}

function indexUnavailable(session: Session): void {
  const idx = session.index;
  if (!idx) throw new RetrievalError("SEARCH_INDEX_UNAVAILABLE", { reason: "missing" as never });
  if (idx.status !== "ready") throw new RetrievalError("SEARCH_INDEX_UNAVAILABLE", { reason: "building" });
  if (idx.tokenizer_version !== TOKENIZER_VERSION) throw new RetrievalError("SEARCH_INDEX_UNAVAILABLE", { reason: "tokenizer" });
}

/** Scores one node from `state_r` with the same posting function the index writer uses (R4). */
export function rescore(node: NodeState, anchors: Array<{ id: string; anchor: { quote: string } | null }>, terms: ReadonlySet<string>, purpose: RetrievalPurpose): Scored {
  const rows = postingsOf(
    { id: node.id, title: node.title, domain: node.domain, stopNote: node.stopNote, body: node.body, provenanceQuote: node.provenance.anchor?.quote ?? null },
    anchors.map((a) => ({ id: a.id, quote: a.anchor?.quote ?? null })),
  );
  const out: Scored = { node, score: 0, fields: new Set(), terms: new Set() };
  for (const r of rows) {
    if (!terms.has(r.term)) continue;
    out.score += fieldWeight(purpose, r.field) * r.tfw;
    out.fields.add(r.field);
    out.terms.add(r.term);
  }
  return out;
}

/**
 * Lexical candidates at r (§5.4): bounded per-term posting reads, in-memory aggregation, and exact rescoring of every
 * node the index may not reflect. `round1` may already hold other statements (e.g. focus node reads).
 */
export async function lexicalSearch(session: Session, states: NodeStates, p: LexicalParams, round1: Round): Promise<LexicalResult> {
  const termSet = new Set(p.terms);
  const posting = new Map<string, Array<{ node_id: string; field: PostingField; tfw: number }> | null>();
  for (const term of p.terms) {
    round1.add(termPostings(session.ws, term, POSTING_CAP + 1), (rows) => posting.set(term, rows as never));
  }
  await round1.run(session);
  if (p.terms.length > 0) indexUnavailable(session);

  const skipped: string[] = [];
  const matchedTerms = new Set<string>();
  const clean = new Map<string, Scored>();
  for (const term of p.terms) {
    const rows = posting.get(term);
    if (!rows || rows.length > POSTING_CAP) {
      skipped.push(term);
      session.markPartial(rows ? "term_postings_capped" : "work_cap");
      continue;
    }
    for (const r of rows) {
      let s = clean.get(r.node_id);
      if (!s) clean.set(r.node_id, (s = { node: undefined as never, score: 0, fields: new Set(), terms: new Set() }));
      s.score += fieldWeight(p.purpose, r.field) * r.tfw;
      s.fields.add(r.field);
      s.terms.add(term);
    }
    if (rows.length) matchedTerms.add(term);
  }

  // Nodes whose postings may differ from their text at r are rescored from state_r and dropped from the sum.
  const dirty = p.terms.length ? [...session.dirtyNodeIds()].sort(compareBytes) : [];
  for (const id of dirty) clean.delete(id);
  const ranked = [...clean].map(([nodeId, s]) => ({ nodeId, ...s })).sort(compareRank).filter((c) => !p.after || compareRank(c, p.after) > 0);

  const anchors = new AnchorWindows(session);
  const dirtyDone = new Map<string, Scored | null>();
  const validClean: Scored[] = [];
  let cursor = 0;
  let pendingDirty = dirty.length > 0;

  while ((pendingDirty || (validClean.length < p.limit + 1 && cursor < ranked.length)) && (pendingDirty || !session.exhausted())) {
    const round = new Round();
    if (pendingDirty) {
      states.want(round, dirty);
      for (const id of dirty) {
        const w = anchors.result.get(id);
        if (!w) anchors.want(round, id, ANCHORS_INDEXED);
        else if (!w.exact) anchors.want(round, id, ANCHORS_INDEXED, anchors.inexact().find((x) => x.nodeId === id)?.window);
      }
    }
    const chunk = ranked.slice(cursor, cursor + NODE_CHUNK).filter((c) => !states.has(c.nodeId));
    if (validClean.length < p.limit + 1) states.want(round, chunk.map((c) => c.nodeId));
    const hadStatements = round.size;
    await round.run(session);

    if (pendingDirty) {
      const inexact = new Set(anchors.inexact().map((x) => x.nodeId));
      const unresolved = dirty.filter((id) => !dirtyDone.has(id) && (!states.has(id) || !anchors.result.has(id) || inexact.has(id)) && !states.unknown.has(id));
      for (const id of dirty) {
        if (dirtyDone.has(id)) continue;
        const node = states.get(id);
        if (states.has(id) && !node) {
          dirtyDone.set(id, null);
          continue;
        }
        const w = anchors.result.get(id);
        if (!states.has(id) || !w) continue;
        if (!w.exact && !session.exhausted() && unresolved.includes(id)) continue;
        if (!w.exact) session.markPartial("scan_window");
        dirtyDone.set(id, passesFilters(node!, p.filters) ? rescore(node!, w.items.slice(0, ANCHORS_INDEXED), termSet, p.purpose) : null);
      }
      pendingDirty = dirty.some((id) => !dirtyDone.has(id) && !states.unknown.has(id)) && !session.exhausted();
      if (!pendingDirty && dirty.some((id) => !dirtyDone.has(id))) session.markPartial("work_cap");
    }

    // Clean candidates are consumed in rank order; invalid (filtered/invisible) ones are skipped.
    while (cursor < ranked.length && validClean.length < p.limit + 1) {
      const c = ranked[cursor]!;
      if (!states.has(c.nodeId)) {
        if (states.unknown.has(c.nodeId)) {
          cursor++;
          continue;
        }
        break;
      }
      cursor++;
      const node = states.get(c.nodeId);
      if (node && passesFilters(node, p.filters)) validClean.push({ node, score: c.score, fields: c.fields, terms: c.terms });
    }
    if (hadStatements === 0) break;
  }
  if (cursor < ranked.length && validClean.length < p.limit + 1) session.markPartial("work_cap");

  const dirtyScored = [...dirtyDone.values()].filter((s): s is Scored => !!s && s.score > 0);
  for (const s of dirtyScored) for (const t of s.terms) matchedTerms.add(t);
  const afterOk = (s: Scored) => !p.after || compareRank({ score: s.score, nodeId: s.node.id }, p.after) > 0;
  const merged = [...validClean, ...dirtyScored.filter(afterOk)].sort((a, b) => compareRank({ score: a.score, nodeId: a.node.id }, { score: b.score, nodeId: b.node.id }));
  const items = merged.slice(0, p.limit);
  const processed = p.terms.filter((t) => !skipped.includes(t));
  return {
    items,
    hasMore: merged.length > p.limit,
    coverage: {
      matchedTerms: processed.filter((t) => matchedTerms.has(t)),
      unmatchedTerms: processed.filter((t) => !matchedTerms.has(t)),
      skippedTerms: skipped,
      omittedQueryTerms: p.omittedQueryTerms,
    },
  };
}
