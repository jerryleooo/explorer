/** Lexical tokenizer, version `t1` (§5.2). One implementation shared by the index, the query and similarity. */
export const TOKENIZER_VERSION = "t1";

export const STOPWORDS: ReadonlySet<string> = new Set(["the", "a", "an", "of", "to", "in", "on", "and", "or", "is", "are", "for", "with", "does", "do", "why", "how", "what"]);

const WORD_RE = /[\p{Script=Latin}\p{Nd}]+/gu;
const CJK_RUN_RE = /[㐀-鿿豈-﫿]+/g;

export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** Latin/digit words of length >= 2 that are not stopwords, in order of appearance. */
export function latinWords(normalized: string): string[] {
  return (normalized.match(WORD_RE) ?? []).filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

export function cjkRuns(normalized: string): string[] {
  return normalized.match(CJK_RUN_RE) ?? [];
}

/** Characters of a CJK run, by code point (all of `cjkRuns` are BMP, so this is also the UTF-16 length). */
function bigrams(run: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  return out;
}

/**
 * Terms of `text` with their frequency, in order of first occurrence.
 * `short` fields (title, domain) also yield CJK unigrams; otherwise a run yields bigrams only, and a run of
 * length one yields itself only in queries (`query: true`).
 */
export function termFrequencies(text: string, opts: { short?: boolean; query?: boolean } = {}): Map<string, number> {
  const normalized = normalizeText(text);
  const out = new Map<string, number>();
  const add = (term: string) => out.set(term, (out.get(term) ?? 0) + 1);
  // Words and runs are interleaved by position so "first occurrence" is the position in the text.
  const events: Array<[number, string[]]> = [];
  for (const m of normalized.matchAll(WORD_RE)) {
    const w = m[0];
    if (w.length > 1 && !STOPWORDS.has(w)) events.push([m.index ?? 0, [w]]);
  }
  for (const m of normalized.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    const terms = bigrams(run);
    if (opts.short) for (const ch of run) terms.push(ch);
    else if (opts.query && run.length === 1) terms.push(run);
    events.push([m.index ?? 0, terms]);
  }
  events.sort((a, b) => a[0] - b[0]);
  for (const [, terms] of events) for (const t of terms) add(t);
  return out;
}

export const MAX_QUERY_TERMS = 64;

/** Deterministic selection of at most 64 query terms: frequency, then length, then lexical order (§5.2). */
export function selectQueryTerms(query: string): { terms: string[]; omitted: number } {
  const freq = termFrequencies(query, { query: true });
  const all = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const kept = all.slice(0, MAX_QUERY_TERMS).map(([t]) => t);
  return { terms: kept.sort(compareBytes), omitted: Math.max(0, all.length - MAX_QUERY_TERMS) };
}

const encoder = new TextEncoder();

/** UTF-8 byte order, the same as SQLite BINARY collation. */
export function compareBytes(a: string, b: string): number {
  if (a === b) return 0;
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length;
}
