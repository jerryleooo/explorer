/**
 * EGDL lexer (spec-graph-dsl §4.1). Single pass over the lines of the document, no backtracking.
 * It never evaluates, includes or fetches anything: it only turns text into tokens with positions.
 */
import { isWellFormedString } from "../canonical";
import { diag, type Diagnostic } from "../diagnostics";
import type { DslLimits } from "./limits";

/** 1-based line/column; `endColumn` is exclusive. Columns count UTF-16 code units of the line. */
export interface Span {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export type Tok =
  | { k: "word"; v: string; span: Span }
  | { k: "str"; v: string; span: Span; block: boolean }
  | { k: "json"; raw: string; span: Span }
  | { k: "comma"; span: Span }
  /** A lexical error was already reported; the parser skips the statement without a second diagnostic. */
  | { k: "error"; span: Span };

export interface Comment {
  line: number;
  column: number;
  /** Text including the leading `#`, trailing whitespace removed. */
  text: string;
  /** True when no token precedes it on its line. */
  ownLine: boolean;
}

export interface LexResult {
  tokens: Tok[];
  comments: Comment[];
  diagnostics: Diagnostic[];
  /** Lexing stopped early (limit or unterminated block); the document must not be used. */
  fatal: boolean;
  lineCount: number;
}

export function spanDiag(code: "DSL_SYNTAX" | "DSL_LIMIT" | "INVALID_UTF8", span: Span, message: string, extra: Partial<Diagnostic> = {}): Diagnostic {
  return { ...diag(code, "", message), ...extra, location: { line: span.line, column: span.column, endLine: span.endLine, endColumn: span.endColumn } };
}

/** `String.prototype.trim` also strips U+2028 and friends, which are ordinary text in a block; only spaces and tabs are blank here. */
const trimBlank = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, "");

const HEX = /^[0-9a-fA-F]{1,6}$/;

/** Decodes the DSL escapes of `"…"` and `"""` strings. Returns an error message with the offset of the bad escape. */
export function decodeEscapes(raw: string): { value: string } | { error: string; offset: number } {
  if (!raw.includes("\\")) return { value: raw };
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = raw[i + 1];
    if (n === undefined) return { error: "dangling backslash", offset: i };
    switch (n) {
      case '"':
        out += '"';
        i++;
        break;
      case "\\":
        out += "\\";
        i++;
        break;
      case "n":
        out += "\n";
        i++;
        break;
      case "t":
        out += "\t";
        i++;
        break;
      case "r":
        out += "\r";
        i++;
        break;
      case "u": {
        if (raw[i + 2] !== "{") return { error: "\\u must be written \\u{hex}", offset: i };
        const close = raw.indexOf("}", i + 3);
        const hex = close === -1 ? "" : raw.slice(i + 3, close);
        if (!HEX.test(hex)) return { error: "\\u{…} needs 1-6 hex digits", offset: i };
        const code = parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return { error: "\\u{…} must be a Unicode scalar value (no surrogates)", offset: i };
        out += String.fromCodePoint(code);
        i = close;
        break;
      }
      default:
        return { error: `unknown escape \\${n.length > 0 ? n : ""}`, offset: i };
    }
  }
  return { value: out };
}

function trailingBackslashes(line: string): number {
  let n = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) n++;
  return n;
}

/**
 * Turns the physical lines of a `"""` block into the raw (still escaped) text: removes the common leading indentation
 * (spaces only), joins continuation lines (an odd number of trailing backslashes) and joins the others with `\n`.
 */
export function blockRaw(lines: string[]): { raw: string } | { error: string; lineOffset: number } {
  let common = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (trimBlank(line) === "") continue;
    if (line[0] === "\t") return { error: "tabs are not allowed in block indentation", lineOffset: i };
    let n = 0;
    while (line[n] === " ") n++;
    if (n < common) common = n;
  }
  if (common === Infinity) common = 0;
  let raw = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    line = trimBlank(line) === "" ? line.slice(Math.min(common, line.length)) : line.slice(common);
    const continued = trailingBackslashes(line) % 2 === 1;
    if (continued) {
      if (i === lines.length - 1) return { error: "line continuation on the last line of a block", lineOffset: i };
      raw += line.slice(0, -1);
    } else {
      raw += line;
      if (i < lines.length - 1) raw += "\n";
    }
  }
  return { raw };
}

const isSpace = (c: string) => c === " " || c === "\t";

export function lex(input: string, limits: DslLimits): LexResult {
  const tokens: Tok[] = [];
  const comments: Comment[] = [];
  const diagnostics: Diagnostic[] = [];
  const result = (fatal: boolean, lineCount: number): LexResult => ({ tokens, comments, diagnostics, fatal, lineCount });
  const whole = (message: string, code: "DSL_SYNTAX" | "DSL_LIMIT" | "INVALID_UTF8" = "DSL_SYNTAX", extra: Partial<Diagnostic> = {}) =>
    diagnostics.push(spanDiag(code, { line: 1, column: 1, endLine: 1, endColumn: 1 }, message, extra));

  if (input.charCodeAt(0) === 0xfeff) {
    whole("a byte order mark is not allowed");
    return result(true, 0);
  }
  const bytes = input.length * 3 > limits.documentBytes ? new TextEncoder().encode(input).length : 0;
  if (bytes > limits.documentBytes) {
    whole(`document is ${bytes} bytes; the limit is ${limits.documentBytes}`, "DSL_LIMIT", { limit: { name: "documentBytes", max: limits.documentBytes } });
    return result(true, 0);
  }
  if (!isWellFormedString(input)) {
    whole("document contains a lone surrogate", "INVALID_UTF8");
    return result(true, 0);
  }
  const lines = input.replace(/\r\n/g, "\n").split("\n");

  let fatal = false;
  const limitDiag = (line: number, name: string, max: number, message: string) => {
    diagnostics.push(spanDiag("DSL_LIMIT", { line, column: 1, endLine: line, endColumn: 1 }, message, { limit: { name, max } }));
    fatal = true;
  };

  for (let i = 0; i < lines.length && !fatal; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    if (line.length > limits.lineChars) {
      limitDiag(lineNo, "lineChars", limits.lineChars, `line ${lineNo} has ${line.length} characters; the limit is ${limits.lineChars}`);
      break;
    }
    let j = 0;
    let lineHasToken = false;
    const push = (token: Tok) => {
      tokens.push(token);
      lineHasToken = true;
      if (tokens.length > limits.tokens) limitDiag(lineNo, "tokens", limits.tokens, `more than ${limits.tokens} tokens`);
    };
    const fail = (column: number, endColumn: number, message: string) => {
      const span = { line: lineNo, column, endLine: lineNo, endColumn };
      diagnostics.push(spanDiag("DSL_SYNTAX", span, message));
      push({ k: "error", span });
    };

    while (j < line.length && !fatal) {
      const c = line[j]!;
      if (isSpace(c)) {
        j++;
        continue;
      }
      if (c === "\r" || c < " ") {
        fail(j + 1, j + 2, "control character outside a string");
        j = line.length;
        break;
      }
      if (c === "#") {
        comments.push({ line: lineNo, column: j + 1, text: line.slice(j).trimEnd(), ownLine: !lineHasToken });
        break;
      }
      if (c === ",") {
        push({ k: "comma", span: { line: lineNo, column: j + 1, endLine: lineNo, endColumn: j + 2 } });
        j++;
        continue;
      }
      if (c === '"') {
        if (line.startsWith('"""', j)) {
          const rest = line.slice(j + 3);
          const prev = tokens[tokens.length - 1];
          const jsonMode = lineHasToken && prev !== undefined && prev.k === "word" && prev.v === "json" && prev.span.endColumn <= j + 1 && prev.span.line === lineNo;
          const start = jsonMode && prev ? prev.span.column : j + 1;
          if (trimBlank(rest) === "") {
            // block: read until a line whose only non-blank content is """
            const content: string[] = [];
            let k = i + 1;
            let closed = false;
            for (; k < lines.length; k++) {
              const inner = lines[k]!;
              if (inner.length > limits.lineChars) {
                limitDiag(k + 1, "lineChars", limits.lineChars, `line ${k + 1} has ${inner.length} characters; the limit is ${limits.lineChars}`);
                break;
              }
              if (trimBlank(inner) === '"""') {
                closed = true;
                break;
              }
              content.push(inner);
            }
            if (fatal) break;
            if (!closed) {
              diagnostics.push(spanDiag("DSL_SYNTAX", { line: lineNo, column: j + 1, endLine: lineNo, endColumn: j + 4 }, 'unterminated """ block'));
              fatal = true;
              break;
            }
            const endLine = k + 1;
            const closeCol = lines[k]!.indexOf('"""') + 4;
            const span: Span = { line: lineNo, column: start, endLine, endColumn: closeCol };
            const raw = blockRaw(content);
            if ("error" in raw) {
              const at = { line: lineNo + 1 + raw.lineOffset, column: 1, endLine: lineNo + 1 + raw.lineOffset, endColumn: 1 };
              diagnostics.push(spanDiag("DSL_SYNTAX", at, raw.error));
              if (jsonMode) tokens.pop();
              push({ k: "error", span });
            } else if (jsonMode) {
              tokens.pop();
              push({ k: "json", raw: raw.raw, span });
            } else {
              const decoded = decodeEscapes(raw.raw);
              if ("error" in decoded) {
                diagnostics.push(spanDiag("DSL_SYNTAX", span, decoded.error));
                push({ k: "error", span });
              } else push({ k: "str", v: decoded.value, span, block: true });
            }
            i = k; // the outer loop's i++ moves past the closing line
            j = line.length;
            // comments/tokens can not follow a closing line; nothing else to read on the opening line
            break;
          }
          if (jsonMode) {
            const idx = rest.indexOf('"""');
            if (idx === -1) {
              fail(j + 1, j + 4, 'unterminated """ literal');
              j = line.length;
              break;
            }
            tokens.pop();
            push({ k: "json", raw: rest.slice(0, idx), span: { line: lineNo, column: start, endLine: lineNo, endColumn: j + 3 + idx + 4 } });
            j += 3 + idx + 3;
            continue;
          }
          fail(j + 1, j + 4, 'a """ block must end its line (only `json """…"""` may be written on one line)');
          j = line.length;
          break;
        }
        // single-line string
        let k = j + 1;
        let closed = false;
        for (; k < line.length; k++) {
          const d = line[k]!;
          if (d === "\\") {
            k++;
            continue;
          }
          if (d === '"') {
            closed = true;
            break;
          }
          if (d < " " && d !== "\t") break;
        }
        if (!closed) {
          const bad = line[k];
          fail(j + 1, Math.min(line.length, k + 1) + 1, bad !== undefined && bad < " " ? "raw control character in a string (use an escape)" : "unterminated string");
          j = line.length;
          break;
        }
        const span = { line: lineNo, column: j + 1, endLine: lineNo, endColumn: k + 2 };
        const decoded = decodeEscapes(line.slice(j + 1, k));
        if ("error" in decoded) {
          diagnostics.push(spanDiag("DSL_SYNTAX", span, decoded.error));
          push({ k: "error", span });
        } else push({ k: "str", v: decoded.value, span, block: false });
        j = k + 1;
        continue;
      }
      // word
      let k = j;
      while (k < line.length) {
        const d = line[k]!;
        if (d === '"' || d === "," || isSpace(d) || d < " ") break;
        k++;
      }
      push({ k: "word", v: line.slice(j, k), span: { line: lineNo, column: j + 1, endLine: lineNo, endColumn: k + 1 } });
      j = k;
    }
  }
  return result(fatal, lines.length);
}
