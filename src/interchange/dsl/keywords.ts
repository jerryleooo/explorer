/**
 * The reserved words of EGDL 1.0 (spec-graph-dsl §4). One table: the parser stops keyword-delimited lists on it,
 * the printer quotes IDs and names that collide with it, and `docs/egdl/grammar.ebnf` is generated from `fields.ts`.
 */

export const GRAMMAR_VERSION = "1.0";
export const GRAMMAR_MAJOR = 1;
export const GRAMMAR_MINOR = 0;
/** EGF `formatVersion` that grammar 1.0 lowers to when the header omits `format-version`. */
export const DEFAULT_FORMAT_VERSION = "1.0";

export const HEADER_WORDS = [
  "egdl",
  "format-version",
  "namespace",
  "generator",
  "generator-json",
  "generated-at",
  "revision",
  "base",
  "scope",
  "source-metadata",
  "features",
  "requires",
  "extensions",
  "digest",
] as const;

export const STATEMENT_WORDS = ["source", "node", "edge", "anchor", "boundary", "op"] as const;

/** Field and clause keywords (and the marker words inside composite fields). */
const FIELD_LIST = [
  "status",
  "domain",
  "claim",
  "body",
  "confidence",
  "stop",
  "refs",
  "frontier",
  "by",
  "provenance",
  "created",
  "updated",
  "at",
  "metadata",
  "outside",
  "author",
  "publisher",
  "original-url",
  "published-at",
  "text",
  // op clauses
  "after",
  "set",
  "expect",
  "add",
  "update",
  "remove",
  "merge",
  "attach",
  "set-frontier",
  "clear-frontier",
  "set-status",
  "into",
  "generation",
  "lines",
  "quote",
  "type",
  "title",
  "potential",
  "uncertainty",
  "next",
  "blocked-by",
  "reopen",
  "x",
  "y",
  "duplicate-of",
  "reason",
  // markers
  "speaker",
  "evidence",
  "basis",
  "pinned",
  "none",
  "null",
  "true",
  "false",
  "json",
  "side",
  "explored",
  "approved-history",
  "history-complete",
  "schema-level",
] as const;

export const FIELD_WORDS: ReadonlySet<string> = new Set<string>([...HEADER_WORDS, ...STATEMENT_WORDS, ...FIELD_LIST]);

/** Syntax that would let a document claim a review decision (D3). Always `FORGED_APPROVAL`. */
export const FORGED_WORDS: ReadonlySet<string> = new Set([
  "approved",
  "accepted",
  "rejected-by",
  "decision",
  "commit",
  "committed",
  "review-log",
  "approved-by-human",
  "approved-history",
]);

export const OP_VERBS = ["add", "update", "remove", "merge", "attach", "set-frontier", "clear-frontier", "set-status"] as const;
