/**
 * Token printers (spec-graph-dsl §4.7). Pure, deterministic. Every function returns the text of one token; a token that
 * contains a line break is a `"""` block and must be the last thing on its line (see `joinTokens`).
 */
import { canonicalize } from "../canonical";
import { FIELD_WORDS } from "./keywords";

export const BLOCK_INDENT = "    ";
const BARE = /^[A-Za-z0-9._:-]+$/;

/** Escapes one code point for a single-line string. */
function escapeOne(ch: string): string {
  switch (ch) {
    case "\\":
      return "\\\\";
    case '"':
      return '\\"';
    case "\n":
      return "\\n";
    case "\t":
      return "\\t";
    case "\r":
      return "\\r";
  }
  const code = ch.codePointAt(0)!;
  if (code < 0x20 || code === 0x7f) return `\\u{${code.toString(16)}}`;
  return ch;
}

/** Block strings: a line break is structure, a quote is literal (see `blockLineAtoms` for the line-start guard). */
function escapeBlockOne(ch: string): string {
  return ch === '"' ? '"' : escapeOne(ch);
}

/** Printed atoms of one logical line of a block string, with the indentation and `"""` guards applied. */
function blockLineAtoms(line: string): string[] {
  const atoms = Array.from(line, escapeBlockOne);
  let end = atoms.length;
  while (end > 0 && atoms[end - 1] === " ") atoms[--end] = "\\u{20}";
  if (atoms[0] === " ") atoms[0] = "\\u{20}";
  return atoms;
}

/** Splits atoms into physical lines of at most `width` characters (indentation included), each but the last ending in `\`. */
function foldAtoms(atoms: string[], width: number, guardQuote: boolean): string[] {
  const budget = width - BLOCK_INDENT.length - 1; // room for the continuation backslash
  const out: string[] = [];
  let current = "";
  const total = atoms.reduce((n, a) => n + a.length, 0);
  if (total <= width - BLOCK_INDENT.length) {
    const first = atoms[0] === '"' && guardQuote ? ['\\"', ...atoms.slice(1)] : atoms;
    return [BLOCK_INDENT + first.join("")];
  }
  for (let i = 0; i < atoms.length; i++) {
    let atom = atoms[i]!;
    if (current === "" && atom === '"' && guardQuote) atom = '\\"';
    if (current.length + atom.length > budget && current !== "") {
      out.push(`${BLOCK_INDENT}${current}\\`);
      current = "";
      if (atom === '"' && guardQuote) atom = '\\"';
    }
    current += atom;
  }
  out.push(BLOCK_INDENT + current);
  return out;
}

/** `"…"` for short single-line values, a `"""` block otherwise. `width` is the fold width (spec §4.7). */
export function strTok(value: string, width = 4096): string {
  if (!value.includes("\n") && value.length <= width) return `"${Array.from(value, escapeOne).join("")}"`;
  const lines: string[] = [];
  for (const logical of value.split("\n")) {
    if (logical === "") {
      lines.push("");
      continue;
    }
    lines.push(...foldAtoms(blockLineAtoms(logical), width, true));
  }
  return `"""\n${lines.join("\n")}\n${BLOCK_INDENT}"""`;
}

export const nullableStrTok = (value: string | null, width = 4096): string => (value === null ? "null" : strTok(value, width));

export const tsTok = (value: string | null): string => (value === null ? "null" : `"${value}"`);

export const numTok = (value: number | null): string => (value === null ? "null" : canonicalize(value));

export const boolTok = (value: boolean): string => (value ? "true" : "false");

/** Bare when it is a plain identifier-like word that is not reserved; quoted otherwise. */
export function idTok(id: string): string {
  return BARE.test(id) && !FIELD_WORDS.has(id) ? id : `"${Array.from(id, escapeOne).join("")}"`;
}

/** Temp IDs (`$name`) are always bare when they fit the #16 pattern. */
export function refTok(id: string): string {
  return /^\$[A-Za-z0-9._:-]{1,127}$/.test(id) ? id : idTok(id);
}

/** Names and domains: bare when plain, quoted otherwise. `null`, `true` and `false` are always quoted. */
export function textTok(value: string, width = 4096): string {
  return BARE.test(value) && !FIELD_WORDS.has(value) ? value : strTok(value, width);
}

/** A JSON literal: compact canonical JSON on one line, folded into a block when long (spec §4.7). */
export function jsonTok(value: unknown, width = 4096): string {
  const text = canonicalize(value);
  if (text.length <= width && !text.startsWith('"') && !text.endsWith('"')) return `json """${text}"""`;
  const atoms: string[] = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] === "\\") {
      const len = text[i + 1] === "u" ? 6 : 2;
      atoms.push(text.slice(i, i + len));
      i += len;
    } else {
      const cp = text.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      atoms.push(ch);
      i += ch.length;
    }
  }
  const lines = foldAtoms(atoms, width, false);
  return `json """\n${lines.join("\n")}\n${BLOCK_INDENT}"""`;
}

/** Joins tokens with spaces; a block token ends its line, so the next token starts a new indented line. */
export function joinTokens(tokens: string[], continuation = "  "): string {
  let out = "";
  let prevBlock = false;
  let lineLen = 0; // length of the current physical line
  for (const token of tokens) {
    if (out === "") {
      out = token;
      lineLen = token.length;
    } else if (prevBlock) {
      out += `\n${continuation}${token}`;
      lineLen = continuation.length + token.length;
    } else if (lineLen + 1 + token.length > FOLD_LINE_CHARS) {
      // Continuation lines are newline-insensitive, so a long list (e.g. `refs`) folds between any two tokens and
      // never produces a physical line the reader's line limit would refuse.
      out += `\n${continuation}${token}`;
      lineLen = continuation.length + token.length;
    } else {
      out += ` ${token}`;
      lineLen += 1 + token.length;
    }
    prevBlock = token.includes("\n");
    if (prevBlock) lineLen = token.length - token.lastIndexOf("\n") - 1;
  }
  return out;
}

const FOLD_LINE_CHARS = 1024;

/** Appends the list separators: `a, b, c`. A block token ends its line, so its comma becomes a token of its own. */
export function commaList(tokens: string[]): string[] {
  const out: string[] = [];
  tokens.forEach((token, i) => {
    out.push(token);
    if (i < tokens.length - 1) {
      if (token.includes("\n")) out.push(",");
      else out[out.length - 1] = `${token},`;
    }
  });
  return out;
}
