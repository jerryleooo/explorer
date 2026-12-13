/**
 * Token cursor and record builder used by the statement parsers (`fields.ts`, `parser.ts`).
 * Statements are newline-insensitive: all tokens of a statement (its first line and its indented continuation lines)
 * are one stream; only `"""` blocks care about lines.
 */
import { MAX_ECHO, type DiagnosticCode } from "../diagnostics";
import type { Span, Tok } from "./lexer";
import { FIELD_WORDS, FORGED_WORDS } from "./keywords";

export class Fail extends Error {
  constructor(
    public code: DiagnosticCode,
    public span: Span,
    message: string,
    public severity: "error" | "warning" | "info" = "error",
  ) {
    super(message);
  }
}

export const ID_WORD = /^[A-Za-z0-9._:-]+$/;
/** Exactly #16 `TEMP_ID_PATTERN`: `$` + 1-127 ID characters. */
export const TEMP_WORD = /^\$[A-Za-z0-9._:-]{1,127}$/;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const INT = /^(0|[1-9]\d*)$/;

const echo = (s: string) => (s.length > MAX_ECHO ? `${s.slice(0, MAX_ECHO - 1)}…` : s);

export function mergeSpan(a: Span, b: Span): Span {
  return { line: a.line, column: a.column, endLine: b.endLine, endColumn: b.endColumn };
}

/** Builds one JSON value and remembers the source span of every pointer it assigned. */
export class Rec {
  value: Record<string, unknown> = {};
  spans = new Map<string, Span>();
  constructor(public span: Span) {}

  set(path: Array<string | number>, v: unknown, span: Span): void {
    let target: Record<string, unknown> | unknown[] = this.value;
    let pointer = "";
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]!;
      pointer += `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
      const bag = target as Record<string, unknown>;
      let next = bag[key as string];
      if (typeof next !== "object" || next === null) {
        next = {};
        bag[key as string] = next;
        this.spans.set(pointer, span);
      }
      target = next as Record<string, unknown>;
    }
    const last = path[path.length - 1]!;
    pointer += `/${String(last).replace(/~/g, "~0").replace(/\//g, "~1")}`;
    (target as Record<string, unknown>)[last as string] = v;
    this.spans.set(pointer, span);
  }

  /** Records the span of a pointer without assigning (for pointers that are filled later). */
  mark(path: Array<string | number>, span: Span): void {
    this.spans.set(path.map((p) => `/${String(p).replace(/~/g, "~0").replace(/\//g, "~1")}`).join(""), span);
  }
}

export class Cursor {
  pos = 0;
  /** Field keywords already used in this statement (a repeated field is ambiguous, spec §7). */
  private seen = new Set<string>();
  /** Non-fatal problems found while parsing this statement (the statement is still read to its end). */
  issues: Fail[] = [];
  constructor(
    public toks: Tok[],
    public statementSpan: Span,
  ) {}

  private lastSpan(): Span {
    return this.toks[Math.max(0, Math.min(this.pos, this.toks.length) - 1)]?.span ?? this.statementSpan;
  }

  peek(offset = 0): Tok | undefined {
    return this.toks[this.pos + offset];
  }

  atEnd(): boolean {
    return this.pos >= this.toks.length;
  }

  next(what = "a value"): Tok {
    const t = this.toks[this.pos];
    if (!t) throw new Fail("DSL_SYNTAX", this.lastSpan(), `unexpected end of statement; expected ${what}`);
    if (t.k === "error") throw new Fail("DSL_SYNTAX", t.span, "", "info"); // already reported by the lexer
    this.pos++;
    return t;
  }

  /** True when the next token is the bare (unquoted) word `v`. */
  isWord(v: string): boolean {
    const t = this.toks[this.pos];
    return t !== undefined && t.k === "word" && t.v === v;
  }

  takeWord(v: string): Tok | null {
    if (!this.isWord(v)) return null;
    return this.next();
  }

  expectWord(v: string): Tok {
    const t = this.takeWord(v);
    if (!t) throw new Fail("DSL_SYNTAX", this.peek()?.span ?? this.lastSpan(), `expected \`${v}\``);
    return t;
  }

  /** A bare word that is not a number; used for enum positions (validity is checked against the #16 schema later). */
  enumWord(what: string): { v: string; span: Span } {
    const t = this.next(what);
    if (t.k !== "word") throw new Fail("DSL_SYNTAX", t.span, `expected ${what}`);
    return { v: t.v, span: t.span };
  }

  /** Nullable enum: the bare word `null` is JSON null. */
  nullableEnum(what: string, nullable: boolean): { v: string | null; span: Span } {
    const w = this.enumWord(what);
    if (w.v === "null") {
      if (!nullable) throw new Fail("INVALID_NULL", w.span, `${what} cannot be null`);
      return { v: null, span: w.span };
    }
    return w;
  }

  id(what = "an ID"): { v: string; span: Span } {
    const t = this.next(what);
    if (t.k === "str") return { v: t.v, span: t.span };
    if (t.k === "word" && ID_WORD.test(t.v)) return { v: t.v, span: t.span };
    throw new Fail("DSL_SYNTAX", t.span, t.k === "word" ? `\`${echo(t.v)}\` is not a valid bare ID; quote it` : `expected ${what}`);
  }

  /** A canonical ID or a temp ID (`$name`). */
  ref(what = "an ID or a temp ID"): { v: string; span: Span } {
    const t = this.next(what);
    if (t.k === "str") return { v: t.v, span: t.span };
    if (t.k === "word" && (ID_WORD.test(t.v) || TEMP_WORD.test(t.v))) return { v: t.v, span: t.span };
    throw new Fail("DSL_SYNTAX", t.span, t.k === "word" ? `\`${echo(t.v)}\` is not a valid ID; quote it` : `expected ${what}`);
  }

  /** A quoted string, or `null` when the field is nullable. */
  str(what: string, nullable = false): { v: string | null; span: Span } {
    const t = this.next(what);
    if (t.k === "str") return { v: t.v, span: t.span };
    if (t.k === "word" && t.v === "null") {
      if (!nullable) throw new Fail("INVALID_NULL", t.span, `${what} cannot be null`);
      return { v: null, span: t.span };
    }
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what} as a quoted string${nullable ? " or null" : ""}`);
  }

  /** A bare word or a quoted string (domain names, generator names, feature names). */
  text(what: string): { v: string; span: Span } {
    const t = this.next(what);
    if (t.k === "str") return { v: t.v, span: t.span };
    if (t.k === "word") {
      if (t.v === "null") throw new Fail("INVALID_NULL", t.span, `${what} cannot be null`);
      return { v: t.v, span: t.span };
    }
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what}`);
  }

  num(what: string, nullable = false): { v: number | null; span: Span } {
    const t = this.next(what);
    if (t.k === "word") {
      if (t.v === "null") {
        if (!nullable) throw new Fail("INVALID_NULL", t.span, `${what} cannot be null`);
        return { v: null, span: t.span };
      }
      if (NUMBER.test(t.v)) {
        const n = Number(t.v);
        if (Number.isFinite(n)) return { v: n === 0 ? 0 : n, span: t.span };
      }
    }
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what} as a finite decimal number${nullable ? " or null" : ""}`);
  }

  int(what: string): { v: number; span: Span } {
    const t = this.next(what);
    if (t.k === "word" && INT.test(t.v) && Number.isSafeInteger(Number(t.v))) return { v: Number(t.v), span: t.span };
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what} as a non-negative integer`);
  }

  bool(what: string): { v: boolean; span: Span } {
    const t = this.next(what);
    if (t.k === "word" && (t.v === "true" || t.v === "false")) return { v: t.v === "true", span: t.span };
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what} (true or false)`);
  }

  /** A `json """…"""` literal; the caller parses `raw` with the bounded parser. */
  json(what: string): { raw: string; span: Span } {
    const t = this.next(what);
    if (t.k !== "json") throw new Fail("DSL_SYNTAX", t.span, `expected ${what} as json """…"""`);
    return { raw: t.raw, span: t.span };
  }

  /** `a-b`, `null-b`, `a-null` or `null`: both ends of an anchor line range. */
  range(what: string): { start: number | null; end: number | null; span: Span } {
    const t = this.next(what);
    if (t.k === "word") {
      if (t.v === "null") return { start: null, end: null, span: t.span };
      const m = /^(\d+|null)-(\d+|null)$/.exec(t.v);
      if (m) {
        const part = (s: string) => (s === "null" ? null : Number(s));
        const a = part(m[1]!);
        const b = part(m[2]!);
        if ((a === null || Number.isSafeInteger(a)) && (b === null || Number.isSafeInteger(b))) return { start: a, end: b, span: t.span };
      }
    }
    throw new Fail("DSL_SYNTAX", t.span, `expected ${what} as <line>-<line>`);
  }

  /** `a, b, c` after a keyword; empty when the next token is a reserved keyword or the end. */
  idList(what: string, refs = false): Array<{ v: string; span: Span }> {
    const out: Array<{ v: string; span: Span }> = [];
    const first = this.peek();
    if (!first || (first.k === "word" && FIELD_WORDS.has(first.v) && !TEMP_WORD.test(first.v))) return out;
    for (;;) {
      out.push(refs ? this.ref(what) : this.id(what));
      if (this.peek()?.k === "comma") {
        this.next();
        continue;
      }
      return out;
    }
  }

  /** Marks `kw` as used; a second use in the same statement is ambiguous. */
  use(kw: string, span: Span): void {
    if (this.seen.has(kw)) throw new Fail("DSL_AMBIGUOUS", span, `\`${kw}\` is written twice in this statement`);
    this.seen.add(kw);
  }

  /** Throws the right error for a keyword that is not a field of this statement. */
  unknownField(t: Tok, where: string): never {
    if (t.k === "word" && FORGED_WORDS.has(t.v)) {
      throw new Fail("FORGED_APPROVAL", t.span, `\`${t.v}\` cannot be written in a document: review decisions are made in Explorer`);
    }
    if (t.k === "word" && t.v.endsWith(":") && (FORGED_WORDS.has(t.v.slice(0, -1)) || t.v === "status:")) {
      throw new Fail("FORGED_APPROVAL", t.span, `\`${t.v}\` cannot be written in a document: review decisions are made in Explorer`);
    }
    if (t.k === "word") throw new Fail("DSL_SYNTAX", t.span, `unknown keyword \`${echo(t.v)}\` in ${where}`);
    throw new Fail("DSL_SYNTAX", t.span, `unexpected ${t.k === "comma" ? "`,`" : "value"} in ${where}; a field keyword was expected`);
  }
}
