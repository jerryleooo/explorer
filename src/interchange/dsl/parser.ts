/**
 * EGDL parser (spec-graph-dsl §4.2–§4.5): tokens → statements. LL(1) per line: the keyword at column 1 selects the
 * production and each field keyword fixes its value shape. No backtracking, nothing is evaluated or fetched.
 *
 * `parseEgdl` is pure and writes nothing (D2). It produces the statement-level AST (`EgdlAst`); `lowerEgdl`
 * (`lower.ts`) turns it into the EGF JSON object it denotes.
 */
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { diag, excerpt, type Diagnostic } from "../diagnostics";
import { Cursor, Fail, Rec, mergeSpan } from "./cursor";
import {
  anchorFields,
  anchorFieldsReadable,
  edgeFieldsReadable,
  nodeFieldsReadable,
  sourceFieldsReadable,
  edgeFields,
  outsideField,
  nodeFields,
  parseFields,
  parseJsonLiteral,
  sourceFields,
  finalizeAttribution,
  type FieldDef,
  type ParseEnv,
} from "./fields";
import { DEFAULT_FORMAT_VERSION, FORGED_WORDS, GRAMMAR_MAJOR, GRAMMAR_MINOR, HEADER_WORDS, STATEMENT_WORDS } from "./keywords";
import { lex, spanDiag, type Comment, type Span, type Tok } from "./lexer";
import { dslLimitsFor, type DslLimits } from "./limits";
import { parseOp } from "./ops";

export type DocKind = "graph" | "patch";
export type Profile = "full" | "readable";
export type StatementKind = "source" | "node" | "edge" | "anchor" | "boundary" | "op";

export interface Statement {
  kind: StatementKind;
  /** Stable key used to carry comments through formatting, e.g. `node:n_1`. */
  key: string;
  rec: Rec;
  span: Span;
}

export interface EgdlAst {
  grammar: { major: number; minor: number };
  kind: DocKind;
  profile: Profile;
  /** Header values in artifact shape (`namespace`, `generator`, `revision`/`base`, …), with their source spans. */
  header: Rec;
  /** Header lines as written, in order (for comment placement and `fmt`). */
  headerLines: Array<{ kw: string; span: Span }>;
  /** The `digest` line as written, if any. */
  digest: { value: string; span: Span } | null;
  /** The header line that opened the document (`egdl 1.0 graph …`). */
  openingSpan: Span;
  statements: Statement[];
  comments: Comment[];
  /** Comments keyed by the statement/header line they travel with; `""` holds trailing comments. */
  commentsByKey: Map<string, string[]>;
}

export interface ParseOptions {
  limits?: InterchangeLimits;
  /** Override the DSL bounds (tests). */
  dslLimits?: DslLimits;
}

export interface ParseResult {
  ast?: EgdlAst;
  diagnostics: Diagnostic[];
}

const MAX_INTERNAL_DIAGNOSTICS = 1_000;

const headerSpan = (a: Tok, b: Tok): Span => mergeSpan(a.span, b.span);

export function parseEgdl(text: string, options: ParseOptions = {}): ParseResult {
  const limits = options.limits ?? API_LIMITS;
  const dsl = options.dslLimits ?? dslLimitsFor(limits);
  const env: ParseEnv = { jsonDepth: limits.jsonDepth };
  const envFn = () => env;
  const lexed = lex(text, dsl);
  const diagnostics: Diagnostic[] = [...lexed.diagnostics];
  if (lexed.fatal) return { diagnostics };

  // group tokens into statements: a token in column 1 starts one
  const groups: Tok[][] = [];
  for (const token of lexed.tokens) {
    if (token.span.column === 1 || groups.length === 0) groups.push([token]);
    else groups[groups.length - 1]!.push(token);
  }
  if (groups.length === 0) {
    diagnostics.push(spanDiag("DSL_SYNTAX", { line: 1, column: 1, endLine: 1, endColumn: 1 }, "the document is empty: it must start with `egdl 1.0 graph|patch`"));
    return { diagnostics };
  }

  const report = (fail: Fail) => {
    if (fail.severity === "info" && fail.message === "") return; // reported by the lexer
    if (diagnostics.length >= MAX_INTERNAL_DIAGNOSTICS) return;
    diagnostics.push({ ...diag(fail.code, "", fail.message, { severity: fail.severity }), location: { line: fail.span.line, column: fail.span.column, endLine: fail.span.endLine, endColumn: fail.span.endColumn } });
  };
  const limit = (name: string, max: number, span: Span): never => {
    throw new Fail("DSL_LIMIT", span, `more than ${max} ${name} in one document`);
  };

  // ---- opening line
  const first = groups[0]!;
  const open = new Cursor(first, mergeSpan(first[0]!.span, first[first.length - 1]!.span));
  let kind: DocKind = "graph";
  let profile: Profile = "full";
  let grammar = { major: GRAMMAR_MAJOR, minor: GRAMMAR_MINOR };
  const openingSpan = mergeSpan(first[0]!.span, first[first.length - 1]!.span);
  try {
    if (!open.isWord("egdl")) throw new Fail("DSL_SYNTAX", first[0]!.span, "a document starts with `egdl 1.0 graph|patch`");
    open.next();
    const version = open.enumWord("a grammar version");
    const m = /^(\d+)\.(\d+)$/.exec(version.v);
    if (!m) throw new Fail("DSL_SYNTAX", version.span, "the grammar version must be MAJOR.MINOR");
    grammar = { major: Number(m[1]), minor: Number(m[2]) };
    if (grammar.major !== GRAMMAR_MAJOR) throw new Fail("UNSUPPORTED_VERSION", version.span, `grammar version ${excerpt(version.v)} is not supported (this reader supports ${GRAMMAR_MAJOR}.x)`);
    const k = open.enumWord("`graph` or `patch`");
    if (k.v !== "graph" && k.v !== "patch") throw new Fail("DSL_SYNTAX", k.span, "expected `graph` or `patch`");
    kind = k.v;
    if (!open.atEnd()) {
      const p = open.next();
      if (p.k !== "word" || (p.v !== "profile=full" && p.v !== "profile=readable")) throw new Fail("DSL_SYNTAX", p.span, "expected `profile=full` or `profile=readable`");
      profile = p.v === "profile=readable" ? "readable" : "full";
    }
    if (!open.atEnd()) throw new Fail("DSL_SYNTAX", open.peek()!.span, "unexpected text after the document header line");
  } catch (error) {
    if (error instanceof Fail) {
      report(error);
      return { diagnostics };
    }
    throw error;
  }
  const header = new Rec(openingSpan);
  const headerLines: EgdlAst["headerLines"] = [{ kw: "egdl", span: openingSpan }];
  let digest: EgdlAst["digest"] = null;
  const statements: Statement[] = [];
  const counts = { source: 0, node: 0, edge: 0, anchor: 0, boundary: 0, op: 0 };
  const caps: Record<StatementKind, number> = {
    source: limits.sources,
    node: limits.nodes,
    edge: limits.edges,
    anchor: limits.anchors,
    boundary: limits.edges,
    op: limits.operations,
  };
  const readable = profile === "readable";
  const nodeDefs = readable ? nodeFieldsReadable() : nodeFields(envFn);
  const edgeDefs = readable ? edgeFieldsReadable() : edgeFields(envFn);
  const boundaryDefs: FieldDef[] = [...edgeFields(envFn, ["edge"]), outsideField];
  const anchorDefs = readable ? anchorFieldsReadable() : anchorFields();
  const sourceDefs = readable ? sourceFieldsReadable() : sourceFields();
  let readableAnchors = 0;
  const seenHeader = new Set<string>();

  for (let g = 1; g < groups.length; g++) {
    const toks = groups[g]!;
    const span = mergeSpan(toks[0]!.span, toks[toks.length - 1]!.span);
    const c = new Cursor(toks, span);
    try {
      const head = toks[0]!;
      if (head.k !== "word") {
        if (head.k === "error") continue;
        throw new Fail("DSL_SYNTAX", head.span, "a statement starts with a keyword at column 1");
      }
      const kw = head.v;
      if ((HEADER_WORDS as readonly string[]).includes(kw)) {
        if (statements.length > 0) throw new Fail("DSL_SYNTAX", head.span, `\`${kw}\` is a header line and must come before the first statement`);
        if (kw === "egdl") throw new Fail("DSL_AMBIGUOUS", head.span, "`egdl` is written twice");
        if (seenHeader.has(kw)) throw new Fail("DSL_AMBIGUOUS", head.span, `\`${kw}\` is written twice in the header`);
        seenHeader.add(kw);
        c.next();
        if (readable && !READABLE_HEADER_WORDS.has(kw)) throw new Fail("DSL_AMBIGUOUS", head.span, `\`${kw}\` is not part of the readable profile (use profile=full)`);
        const result = parseHeaderLine(c, header, kind, kw, head, env, readable);
        if (kw === "digest") digest = result as EgdlAst["digest"];
        headerLines.push({ kw, span });
        if (!c.atEnd()) throw new Fail("DSL_SYNTAX", c.peek()!.span, `unexpected text after the \`${kw}\` line`);
        continue;
      }
      if (!(STATEMENT_WORDS as readonly string[]).includes(kw)) {
        if (FORGED_WORDS.has(kw)) throw new Fail("FORGED_APPROVAL", head.span, `\`${kw}\` cannot be written in a document: review decisions are made in Explorer`);
        throw new Fail("DSL_SYNTAX", head.span, `unknown statement keyword \`${kw.slice(0, 40)}\``);
      }
      const skind = kw as StatementKind;
      const graphOnly = skind === "node" || skind === "edge" || skind === "anchor" || skind === "boundary";
      if (readable && skind === "boundary") throw new Fail("DSL_AMBIGUOUS", head.span, "`boundary` is not part of the readable profile (use profile=full)");
      if (graphOnly && kind !== "graph") throw new Fail("DSL_SYNTAX", head.span, `\`${skind}\` statements belong in graph documents`);
      if (skind === "op" && kind !== "patch") throw new Fail("DSL_SYNTAX", head.span, "`op` statements belong in patch documents");
      if (++counts[skind] > caps[skind]) limit(skind === "op" ? "operations" : `${skind} statements`, caps[skind], head.span);
      c.next();
      const rec = new Rec(span);
      let key = "";
      switch (skind) {
        case "source": {
          const id = c.id("a source ID");
          const sk = c.enumWord("a source kind");
          const origin = c.enumWord("a source origin");
          const name = c.str("a source name");
          rec.set(["id"], id.v, id.span);
          rec.set(["kind"], sk.v, sk.span);
          rec.set(["origin"], origin.v, origin.span);
          rec.set(["name"], name.v, name.span);
          const hash = c.peek();
          if (hash && hash.k === "word" && hash.v.startsWith("sha256:")) {
            c.next();
            rec.set(["contentHash"], hash.v, hash.span);
          }
          parseFields(c, rec, sourceDefs, "a `source` statement");
          key = `source:${id.v}`;
          break;
        }
        case "node": {
          const id = c.id("a node ID");
          const type = c.enumWord("a node type");
          const title = c.str("a title");
          rec.set(["id"], id.v, id.span);
          rec.set(["type"], type.v, type.span);
          rec.set(["title"], title.v, title.span);
          parseFields(c, rec, nodeDefs, "a `node` statement");
          if (!readable) {
            if (rec.value.sourceRefs === undefined) rec.value.sourceRefs = [];
            finalizeAttribution(rec, ["attribution"]);
          }
          key = `node:${id.v}`;
          break;
        }
        case "edge": {
          const id = c.id("an edge ID");
          const source = c.id("the source node");
          const type = c.enumWord("an edge type");
          const target = c.id("the target node");
          rec.set(["id"], id.v, id.span);
          rec.set(["sourceId"], source.v, source.span);
          rec.set(["type"], type.v, type.span);
          rec.set(["targetId"], target.v, target.span);
          parseFields(c, rec, edgeDefs, "an `edge` statement");
          if (!readable) {
            if (rec.value.metadata === undefined) rec.value.metadata = {};
            finalizeAttribution(rec, ["attribution"]);
          }
          key = `edge:${id.v}`;
          break;
        }
        case "anchor": {
          // readable anchors have no ID of their own: `anchor <node> <source> lines … quote …`
          const id = readable ? null : c.id("an anchor ID");
          const node = c.id("the anchored node");
          const source = c.id("the source");
          if (id) rec.set(["id"], id.v, id.span);
          rec.set(["nodeId"], node.v, node.span);
          rec.set(["sourceId"], source.v, source.span);
          parseFields(c, rec, anchorDefs, "an `anchor` statement");
          key = id ? `anchor:${id.v}` : `anchor:${node.v}:${source.v}:${readableAnchors++}`;
          break;
        }
        case "boundary": {
          const id = c.id("the boundary edge ID");
          const source = c.id("the source node");
          const type = c.enumWord("an edge type");
          const target = c.id("the target node");
          rec.set(["edge", "id"], id.v, id.span);
          rec.set(["edge", "sourceId"], source.v, source.span);
          rec.set(["edge", "type"], type.v, type.span);
          rec.set(["edge", "targetId"], target.v, target.span);
          parseFields(c, rec, boundaryDefs, "a `boundary` statement");
          const edge = rec.value.edge as Record<string, unknown>;
          if (edge.metadata === undefined) edge.metadata = {};
          finalizeAttribution(rec, ["edge", "attribution"]);
          key = `boundary:${id.v}`;
          break;
        }
        case "op": {
          parseOp(c, rec, env);
          if (readable) {
            // the readable profile drops attribution and layout from `add` ops; the submitter header decides attribution (§5.3)
            for (const pointer of ["/op/node/generationType", "/op/generationType", "/op/node/x", "/op/node/y"]) {
              const span = rec.spans.get(pointer);
              if (span) throw new Fail("DSL_AMBIGUOUS", span, "this field is not part of the readable profile: attribution and layout are filled by the compiler (use profile=full)");
            }
          }
          key = `op:${String(rec.value.opId ?? "")}`;
          break;
        }
      }
      for (const issue of c.issues) report(issue);
      statements.push({ kind: skind, key, rec, span });
    } catch (error) {
      if (error instanceof Fail) {
        for (const issue of c.issues) report(issue);
        report(error);
        if (error.code === "DSL_LIMIT") break;
      } else throw error;
    }
  }

  // ---- comments travel with the statement/header line they precede (or sit inside)
  const commentsByKey = new Map<string, string[]>();
  const owners: Array<{ endLine: number; key: string }> = [
    ...headerLines.slice(1).map((h) => ({ endLine: h.span.endLine, key: `header:${h.kw}` })),
    ...statements.map((s) => ({ endLine: s.span.endLine, key: s.key })),
  ].sort((a, b) => a.endLine - b.endLine);
  let at = 0;
  for (const comment of lexed.comments) {
    if (comment.line <= openingSpan.endLine && comment.column > 1 && !comment.ownLine) {
      // trailing comment on the opening line
      push(commentsByKey, "header:egdl", comment.text);
      continue;
    }
    while (at < owners.length && owners[at]!.endLine < comment.line) at++;
    push(commentsByKey, at < owners.length ? owners[at]!.key : "", comment.text);
  }

  if (diagnostics.some((d) => d.severity === "error")) return { diagnostics };
  return {
    ast: { grammar, kind, profile, header, headerLines, digest, openingSpan, statements, comments: lexed.comments, commentsByKey },
    diagnostics,
  };
}

function push(map: Map<string, string[]>, key: string, text: string): void {
  const list = map.get(key);
  if (list) list.push(text);
  else map.set(key, [text]);
}

/** One header line (everything after its keyword). Returns the `digest` value for `digest`. */
const READABLE_HEADER_WORDS: ReadonlySet<string> = new Set(["format-version", "namespace", "generator", "revision", "base"]);

function parseHeaderLine(c: Cursor, h: Rec, kind: DocKind, kw: string, head: Tok, env: ParseEnv, readable = false): unknown {
  switch (kw) {
    case "format-version": {
      const v = c.enumWord("a format version");
      h.set(["formatVersion"], v.v, v.span);
      return null;
    }
    case "namespace": {
      const v = c.id("a namespace");
      h.set(["namespace"], v.v, v.span);
      return null;
    }
    case "generator": {
      if (readable) {
        // `generator app|human|ai "name"`: who submits the text (spec §5.3); the EGF envelope generator is filled by the compiler
        const kindTok = c.enumWord("`app`, `human` or `ai`");
        if (kindTok.v !== "app" && kindTok.v !== "human" && kindTok.v !== "ai") throw new Fail("DSL_SYNTAX", kindTok.span, "expected `app`, `human` or `ai`");
        const label = c.str("a submitter name");
        h.set(["submitter"], { kind: kindTok.v, name: label.v }, mergeSpan(kindTok.span, label.span));
        h.set(["submitter", "kind"], kindTok.v, kindTok.span);
        h.set(["submitter", "name"], label.v, label.span);
        return null;
      }
      const name = c.text("a generator name");
      const version = c.str("a generator version");
      h.set(["generator", "name"], name.v, name.span);
      h.set(["generator", "version"], version.v, version.span);
      if (c.takeWord("schema-level")) {
        const level = c.str("a schema level");
        h.set(["generator", "schemaLevel"], level.v, level.span);
      }
      return null;
    }
    case "generator-json": {
      const lit = c.json("generator-json");
      const value = parseJsonLiteral(lit.raw, lit.span, env.jsonDepth);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Fail("DSL_SYNTAX", lit.span, "generator-json must be a JSON object");
      h.set(["generator"], value, lit.span);
      return null;
    }
    case "generated-at": {
      const v = c.str("a timestamp");
      h.set(["generatedAt"], v.v, v.span);
      return null;
    }
    case "revision": {
      if (kind !== "graph") throw new Fail("DSL_SYNTAX", head.span, "`revision` belongs in graph documents (a patch has `base`)");
      const seq = c.int("a revision number");
      const id = c.id("a revision ID");
      h.set(["revision", "seq"], seq.v, seq.span);
      h.set(["revision", "revisionId"], id.v, id.span);
      if (!readable) {
        c.expectWord("history-complete");
        const complete = c.bool("history-complete");
        h.set(["revision", "historyComplete"], complete.v, complete.span);
      }
      return null;
    }
    case "base": {
      if (kind !== "patch") throw new Fail("DSL_SYNTAX", head.span, "`base` belongs in patch documents (a graph has `revision`)");
      const seq = c.int("a revision number");
      const id = c.id("a revision ID");
      h.set(["base", "seq"], seq.v, seq.span);
      h.set(["base", "revisionId"], id.v, id.span);
      return null;
    }
    case "scope": {
      if (kind !== "graph") throw new Fail("DSL_SYNTAX", head.span, "`scope` belongs in graph documents");
      if (c.isWord("none")) {
        const none = c.next();
        h.set(["scope"], null, none.span);
        return null;
      }
      const lit = c.json("scope json");
      h.set(["scope"], parseJsonLiteral(lit.raw, lit.span, env.jsonDepth), lit.span);
      return null;
    }
    case "source-metadata": {
      if (kind !== "graph") throw new Fail("DSL_SYNTAX", head.span, "`source-metadata` belongs in graph documents");
      const lit = c.json("source-metadata json");
      h.set(["sourceMetadata"], parseJsonLiteral(lit.raw, lit.span, env.jsonDepth), lit.span);
      return null;
    }
    case "features":
    case "requires": {
      const names: string[] = [];
      const spans: Span[] = [];
      if (!c.atEnd()) {
        for (;;) {
          const t = c.text("a feature name");
          names.push(t.v);
          spans.push(t.span);
          if (c.peek()?.k === "comma") {
            c.next();
            continue;
          }
          break;
        }
      }
      h.set([kw], names, spans.length > 0 ? mergeSpan(spans[0]!, spans[spans.length - 1]!) : head.span);
      return null;
    }
    case "extensions": {
      const lit = c.json("extensions json");
      const value = parseJsonLiteral(lit.raw, lit.span, env.jsonDepth);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Fail("DSL_SYNTAX", lit.span, "extensions must be a JSON object");
      h.set(["extensions"], value, lit.span);
      return null;
    }
    case "digest": {
      const t = c.next("a digest");
      if (t.k !== "word" || !/^sha256:[0-9a-f]{64}$/.test(t.v)) throw new Fail("DSL_SYNTAX", t.span, "expected `sha256:<64 hex>`");
      return { value: t.v, span: headerSpan(head, t) };
    }
  }
  throw new Fail("DSL_SYNTAX", head.span, `unknown header line \`${kw}\``);
}

export { DEFAULT_FORMAT_VERSION };
