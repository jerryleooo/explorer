/**
 * Field keyword table for graph-document records (spec-graph-dsl §4.3, §4.6). Each entry carries the parser *and* the
 * printer for one field, so the two can not drift; `covers` lists the #16 schema paths it encodes (coverage test).
 *
 * All values are plain JSON (`any`) here on purpose: the parser builds partial records and the printer prints whatever
 * keys are present; validity is the #16 schema's job (D1).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { CLAIM_ORIGINS } from "../../domain/types";
import { Cursor, Fail, Rec, mergeSpan } from "./cursor";
import type { Span, Tok } from "./lexer";
import { boolTok, commaList, idTok, jsonTok, nullableStrTok, numTok, strTok, textTok, tsTok } from "./text";

export type Path = Array<string | number>;
export type Rec_ = Record<string, any>;

export interface PrintCtx {
  /** Fold width for block strings and JSON literals. */
  width: number;
  /** `fmt` of a readable document: a written empty `refs` is an edit (clear the references), so it is kept. */
  keepEmpty?: boolean;
}

export interface FieldDef {
  kw: string;
  /** Record-relative JSON paths this field encodes (`*` matches an array index). */
  covers: string[];
  /** Grammar shape for `docs/egdl/grammar.ebnf`. */
  shape: string;
  parse(c: Cursor, r: Rec, kw: Tok): void;
  /** Tokens of this field (keyword first), or null when the record has no such field. */
  print(rec: Rec_, ctx: PrintCtx): string[] | null;
}

export const get = (obj: any, path: Path): any => {
  let cur = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[key as string];
  }
  return cur;
};

export const hasKey = (obj: any, path: Path): boolean => get(obj, path) !== undefined;

/** Parses a bounded JSON literal value (depth is checked before `JSON.parse`, #16 `jsonDepth`). */
export function parseJsonLiteral(raw: string, span: Span, maxDepth: number): unknown {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      if (++depth > maxDepth) throw new Fail("DSL_LIMIT", span, `JSON nesting deeper than ${maxDepth}`);
    } else if (ch === "}" || ch === "]") depth--;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Fail("DSL_SYNTAX", span, `not valid JSON: ${(error instanceof Error ? error.message : "parse error").slice(0, 100)}`);
  }
}

export interface ParseEnv {
  jsonDepth: number;
}

// ---------------------------------------------------------------------------------------------- shared pieces

/** `claim <origin> [speaker S|null] [evidence S|null] [basis B]` (spec §4.3). */
export type ClaimMode =
  /** Snapshot records: origin required, absent speaker/evidence are null, `basis` allowed. */
  | "persisted"
  /** `update node set/expect claim …`: origin required, absent speaker/evidence are null, no basis. */
  | "declared"
  /** `add node` / `attach`: every key optional, absent stays absent. */
  | "partial";

export function parseClaim(c: Cursor, r: Rec, base: Path, mode: ClaimMode, kw: Tok): void {
  let origin: { v: string; span: Span } | null = null;
  const next = c.peek();
  if (mode === "partial") {
    if (next && next.k === "word" && (CLAIM_ORIGINS as readonly string[]).includes(next.v)) origin = c.enumWord("a claim origin");
  } else {
    origin = c.enumWord("a claim origin");
  }
  let span = origin ? mergeSpan(kw.span, origin.span) : kw.span;
  const parts = new Map<string, { v: unknown; span: Span }>();
  for (;;) {
    const t = c.peek();
    if (!t || t.k !== "word") break;
    if (t.v === "speaker" || t.v === "evidence") {
      if (parts.has(t.v)) throw new Fail("DSL_AMBIGUOUS", t.span, `\`${t.v}\` is written twice in one claim`);
      c.next();
      const value = c.str(t.v, true);
      parts.set(t.v, value);
      span = mergeSpan(span, value.span);
    } else if (t.v === "basis" && mode === "persisted") {
      if (parts.has("basis")) throw new Fail("DSL_AMBIGUOUS", t.span, "`basis` is written twice in one claim");
      c.next();
      const value = c.enumWord("a claim basis");
      parts.set("basis", value);
      span = mergeSpan(span, value.span);
    } else break;
  }
  r.set(base, {}, span);
  if (origin) r.set([...base, "origin"], origin.v, origin.span);
  for (const key of ["speaker", "evidence"] as const) {
    const part = parts.get(key);
    if (part) r.set([...base, key], part.v, part.span);
    else if (mode !== "partial") r.set([...base, key], null, span);
  }
  const basis = parts.get("basis");
  if (basis) r.set([...base, "basis"], basis.v, basis.span);
}

export function printClaim(claim: Rec_, mode: ClaimMode, ctx: PrintCtx): string[] {
  const out = ["claim"];
  if (claim.origin !== undefined) out.push(String(claim.origin));
  for (const key of ["speaker", "evidence"] as const) {
    const v = claim[key];
    if (v === undefined) continue;
    if (v === null && mode !== "partial") continue; // absent = null in snapshot/declared claims
    out.push(key, nullableStrTok(v, ctx.width));
  }
  if (claim.basis !== undefined && mode === "persisted") out.push("basis", String(claim.basis));
  return out;
}

export function claimField(base: Path, mode: ClaimMode): FieldDef {
  return {
    kw: "claim",
    covers: [...["origin", "speaker", "evidence"].map((k) => [...base, k].join("/")), ...(mode === "persisted" ? [[...base, "basis"].join("/")] : [])],
    shape: mode === "partial" ? "claim [origin] [speaker (string|null)] [evidence (string|null)]" : `claim origin [speaker (string|null)] [evidence (string|null)]${mode === "persisted" ? " [basis basis]" : ""}`,
    parse: (c, r, kw) => parseClaim(c, r, base, mode, kw),
    print: (rec, ctx) => {
      const claim = get(rec, base);
      return claim && typeof claim === "object" ? printClaim(claim, mode, ctx) : null;
    },
  };
}

/** A required-or-optional scalar field: `kw value`. */
function scalar(
  kw: string,
  path: Path,
  shape: string,
  read: (c: Cursor) => { v: unknown; span: Span },
  print: (v: any, ctx: PrintCtx) => string,
): FieldDef {
  return {
    kw,
    covers: [path.join("/")],
    shape: `${kw} ${shape}`,
    parse: (c, r, t) => {
      const value = read(c);
      r.set(path, value.v, mergeSpan(t.span, value.span));
    },
    print: (rec, ctx) => {
      const v = get(rec, path);
      return v === undefined ? null : [kw, print(v, ctx)];
    },
  };
}

export const strField = (kw: string, path: Path, nullable = false): FieldDef =>
  scalar(kw, path, nullable ? "(string|null)" : "string", (c) => c.str(kw, nullable), (v, ctx) => (v === null ? "null" : strTok(v, ctx.width)));
export const textField = (kw: string, path: Path): FieldDef => scalar(kw, path, "name", (c) => c.text(kw), (v, ctx) => textTok(v, ctx.width));
export const enumField = (kw: string, path: Path, nullable = false): FieldDef =>
  scalar(kw, path, nullable ? "(word|null)" : "word", (c) => c.nullableEnum(kw, nullable), (v) => (v === null ? "null" : String(v)));
export const numField = (kw: string, path: Path, nullable = false): FieldDef =>
  scalar(kw, path, nullable ? "(number|null)" : "number", (c) => c.num(kw, nullable), (v) => numTok(v));
export const tsField = (kw: string, path: Path, nullable = false): FieldDef =>
  scalar(kw, path, nullable ? "(timestamp|null)" : "timestamp", (c) => c.str(kw, nullable), (v) => tsTok(v));

export function jsonField(kw: string, path: Path, covers: string[] = [path.join("/")], objectOnly = true, parseEnv: () => ParseEnv = () => ({ jsonDepth: 32 })): FieldDef {
  return {
    kw,
    covers,
    shape: `${kw} json-literal`,
    parse: (c, r, t) => {
      const lit = c.json(`${kw} json """…"""`);
      const value = parseJsonLiteral(lit.raw, lit.span, parseEnv().jsonDepth);
      if (objectOnly && (typeof value !== "object" || value === null || Array.isArray(value))) throw new Fail("DSL_SYNTAX", lit.span, `${kw} must be a JSON object`);
      r.set(path, value, mergeSpan(t.span, lit.span));
    },
    print: (rec, ctx) => {
      const v = get(rec, path);
      return v === undefined ? null : [kw, jsonTok(v, ctx.width)];
    },
  };
}

// ---------------------------------------------------------------------------------------------- anchors

/** `lines <a>-<b> quote <s>` into a `{lineStart, lineEnd, quote}` object (all required). */
export function parseLinesQuote(c: Cursor, r: Rec, base: Path, kw: Tok): void {
  const range = c.range("a line range");
  c.expectWord("quote");
  const quote = c.str("a quote");
  const span = mergeSpan(kw.span, quote.span);
  r.set(base, {}, span);
  r.set([...base, "lineStart"], range.start, range.span);
  r.set([...base, "lineEnd"], range.end, range.span);
  r.set([...base, "quote"], quote.v, quote.span);
}

export const rangeTok = (a: number | null, b: number | null): string => (a === null && b === null ? "null" : `${a ?? "null"}-${b ?? "null"}`);

export function printLinesQuote(anchor: Rec_, ctx: PrintCtx): string[] {
  return ["lines", rangeTok(anchor.lineStart ?? null, anchor.lineEnd ?? null), "quote", nullableStrTok(anchor.quote ?? null, ctx.width)];
}

/** `anchor [<source>] [lines a-b quote "…"]` inside a node/edge: provenance.sourceId + provenance.anchor. */
export function provenanceAnchorField(base: Path): FieldDef {
  const prov = [...base, "provenance"];
  return {
    kw: "anchor",
    covers: [[...prov, "sourceId"].join("/"), [...prov, "anchor", "lineStart"].join("/"), [...prov, "anchor", "lineEnd"].join("/"), [...prov, "anchor", "quote"].join("/")],
    shape: "anchor [source-id] [lines range quote string]",
    parse: (c, r, kw) => {
      const first = c.peek();
      let span = kw.span;
      if (first && !(first.k === "word" && first.v === "lines")) {
        const id = c.id("a source ID");
        r.set([...prov, "sourceId"], id.v, id.span);
        span = mergeSpan(span, id.span);
      }
      if (c.isWord("lines")) {
        const lines = c.next();
        parseLinesQuote(c, r, [...prov, "anchor"], lines);
      } else if (span === kw.span) {
        throw new Fail("DSL_SYNTAX", kw.span, "`anchor` needs a source ID or `lines … quote …`");
      }
    },
    print: (rec, ctx) => {
      const sourceId = get(rec, [...prov, "sourceId"]);
      const anchor = get(rec, [...prov, "anchor"]);
      if (sourceId === undefined && anchor === undefined) return null;
      const out = ["anchor"];
      if (sourceId !== undefined) out.push(idTok(sourceId));
      if (anchor !== undefined) out.push(...printLinesQuote(anchor, ctx));
      return out;
    },
  };
}

// ---------------------------------------------------------------------------------------------- attribution

/** `by <authorship> generation <type> approved-history <bool> at <ts|null>` (snapshot node/edge attribution). */
export function byField(base: Path): FieldDef {
  const a = [...base];
  return {
    kw: "by",
    covers: ["authorship", "generationType", "approvedByHuman", "approvedAt"].map((k) => [...a, k].join("/")).concat([[...a, "provenance", "generationType"].join("/")]),
    shape: "by authorship generation generation-type approved-history bool at (timestamp|null)",
    parse: (c, r, kw) => {
      const authorship = c.enumWord("an authorship");
      c.expectWord("generation");
      const gen = c.enumWord("a generation type");
      c.expectWord("approved-history");
      const approved = c.bool("approved-history");
      c.expectWord("at");
      const at = c.str("an approval time", true);
      r.set([...a, "authorship"], authorship.v, authorship.span);
      r.set([...a, "generationType"], gen.v, gen.span);
      r.set([...a, "approvedByHuman"], approved.v, approved.span);
      r.set([...a, "approvedAt"], at.v, at.span);
      // provenance.generationType defaults to the same value (see `finalizeAttribution`)
      void kw;
    },
    print: (rec) => {
      const at = get(rec, a);
      if (!at || at.authorship === undefined) return null;
      return ["by", String(at.authorship), "generation", String(at.generationType), "approved-history", boolTok(at.approvedByHuman), "at", tsTok(at.approvedAt ?? null)];
    },
  };
}

/** `provenance json """…"""`: every provenance key except `generationType` (when equal), `sourceId` and `anchor`. */
export function provenanceJsonField(base: Path, env: () => ParseEnv): FieldDef {
  const prov = [...base, "provenance"];
  return {
    kw: "provenance",
    covers: ["capabilityId", "capabilityVersion", "model", "traceId", "sessionId", "mergedCount", "interchange"].map((k) => [...prov, k].join("/")),
    shape: "provenance json-literal",
    parse: (c, r, kw) => {
      const lit = c.json("provenance json");
      const value = parseJsonLiteral(lit.raw, lit.span, env().jsonDepth);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Fail("DSL_SYNTAX", lit.span, "provenance must be a JSON object");
      const span = mergeSpan(kw.span, lit.span);
      for (const [key, v] of Object.entries(value)) r.set([...prov, key], v, span);
    },
    print: (rec, ctx) => {
      const p = get(rec, prov);
      if (!p || typeof p !== "object") return null;
      const extra: Rec_ = {};
      const generation = get(rec, [...base, "generationType"]);
      for (const [key, v] of Object.entries(p)) {
        if (key === "sourceId" || key === "anchor") continue;
        if (key === "generationType" && v === generation) continue;
        extra[key] = v;
      }
      return Object.keys(extra).length === 0 ? null : ["provenance", jsonTok(extra, ctx.width)];
    },
  };
}

/** Makes `provenance.generationType` equal `attribution.generationType` unless the document said otherwise. */
export function finalizeAttribution(r: Rec, base: Path): void {
  const a = get(r.value, base);
  if (!a || typeof a !== "object") return;
  const generation = a.generationType;
  if (generation === undefined) return;
  a.provenance ??= {};
  if (a.provenance.generationType === undefined) {
    a.provenance.generationType = generation;
    const span = r.spans.get(`/${base.join("/")}/generationType`);
    if (span) r.spans.set(`/${[...base, "provenance", "generationType"].join("/")}`, span);
  }
}

// ---------------------------------------------------------------------------------------------- layout, refs

export const atField: FieldDef = {
  kw: "at",
  covers: ["layout/x", "layout/y", "layout/pinned"],
  shape: "at ((number|null) (number|null) [pinned] | none)",
  parse: (c, r, kw) => {
    if (c.takeWord("none")) return;
    const x = c.num("x", true);
    const y = c.num("y", true);
    const pinned = c.takeWord("pinned");
    const span = mergeSpan(kw.span, pinned?.span ?? y.span);
    r.set(["layout"], {}, span);
    r.set(["layout", "x"], x.v, x.span);
    r.set(["layout", "y"], y.v, y.span);
    r.set(["layout", "pinned"], pinned !== null, pinned?.span ?? span);
  },
  print: (rec) => {
    const l = rec.layout;
    if (!l || typeof l !== "object") return null;
    return ["at", numTok(l.x ?? null), numTok(l.y ?? null), ...(l.pinned ? ["pinned"] : [])];
  },
};

/** `elideEmpty`: an empty list is the default and is not printed (snapshot nodes); in patches `refs` alone means `[]`. */
export function refsField(kw: string, path: Path, elideEmpty = false): FieldDef {
  return {
    kw,
    covers: [`${path.join("/")}/*`],
    shape: `${kw} [id {"," id}]`,
    parse: (c, r, t) => {
      const ids = c.idList("a source ID");
      const span = ids.length > 0 ? mergeSpan(t.span, ids[ids.length - 1]!.span) : t.span;
      r.set(path, ids.map((i) => i.v), span);
      ids.forEach((id, i) => r.set([...path, i], id.v, id.span));
    },
    print: (rec, ctx) => {
      const list = get(rec, path);
      if (!Array.isArray(list) || (list.length === 0 && elideEmpty && !ctx.keepEmpty)) return null;
      return [kw, ...commaList(list.map((id: string) => idTok(id)))];
    },
  };
}

// ---------------------------------------------------------------------------------------------- frontier (graph)

const FRONTIER_KEYS = ["potential", "uncertainty", "next", "blocked-by", "reopen"] as const;
const FRONTIER_FIELD: Record<(typeof FRONTIER_KEYS)[number], string> = {
  potential: "potential",
  uncertainty: "uncertainty",
  next: "nextAction",
  "blocked-by": "blockedBy",
  reopen: "reopenCondition",
};

/** `frontier potential … uncertainty … next … blocked-by … reopen … explored … by … generation … approved-history …` (all positional). */
export const frontierNodeField: FieldDef = {
  kw: "frontier",
  covers: ["potential", "uncertainty", "nextAction", "blockedBy", "reopenCondition", "lastExploredAt", "authorship", "generationType", "approvedByHuman"].map((k) => `frontier/${k}`),
  shape: "frontier none | frontier potential (level|null) uncertainty (level|null) next (string|null) blocked-by (string|null) reopen (string|null) explored timestamp by authorship generation generation-type approved-history bool",
  parse: (c, r, kw) => {
    if (c.takeWord("none")) return;
    const values: Array<[string, { v: unknown; span: Span }]> = [];
    for (const key of FRONTIER_KEYS) {
      c.expectWord(key);
      values.push([FRONTIER_FIELD[key], key === "potential" || key === "uncertainty" ? c.nullableEnum(key, true) : c.str(key, true)]);
    }
    c.expectWord("explored");
    const explored = c.str("an explored time");
    c.expectWord("by");
    const authorship = c.enumWord("an authorship");
    c.expectWord("generation");
    const gen = c.enumWord("a generation type");
    c.expectWord("approved-history");
    const approved = c.bool("approved-history");
    r.set(["frontier"], {}, mergeSpan(kw.span, approved.span));
    for (const [key, value] of values) r.set(["frontier", key], value.v, value.span);
    r.set(["frontier", "lastExploredAt"], explored.v, explored.span);
    r.set(["frontier", "authorship"], authorship.v, authorship.span);
    r.set(["frontier", "generationType"], gen.v, gen.span);
    r.set(["frontier", "approvedByHuman"], approved.v, approved.span);
  },
  print: (rec, ctx) => {
    const f = rec.frontier;
    if (!f || typeof f !== "object") return null;
    return [
      "frontier",
      "potential",
      f.potential ?? "null",
      "uncertainty",
      f.uncertainty ?? "null",
      "next",
      nullableStrTok(f.nextAction ?? null, ctx.width),
      "blocked-by",
      nullableStrTok(f.blockedBy ?? null, ctx.width),
      "reopen",
      nullableStrTok(f.reopenCondition ?? null, ctx.width),
      "explored",
      tsTok(f.lastExploredAt),
      "by",
      String(f.authorship),
      "generation",
      String(f.generationType),
      "approved-history",
      boolTok(f.approvedByHuman),
    ];
  },
};

export { FRONTIER_KEYS, FRONTIER_FIELD };

/** Readable frontier: the five knowledge keys only (no `explored`, `by`, `generation`, `approved-history`). */
export const frontierReadableField: FieldDef = {
  kw: "frontier",
  covers: ["potential", "uncertainty", "nextAction", "blockedBy", "reopenCondition"].map((k) => `frontier/${k}`),
  shape: "frontier none | frontier potential (level|null) uncertainty (level|null) next (string|null) blocked-by (string|null) reopen (string|null)",
  parse: (c, r, kw) => {
    if (c.takeWord("none")) {
      r.set(["frontier"], null, kw.span); // written `none`: the edit asks for no frontier (absent = untouched)
      return;
    }
    const values: Array<[string, { v: unknown; span: Span }]> = [];
    for (const key of FRONTIER_KEYS) {
      c.expectWord(key);
      values.push([FRONTIER_FIELD[key], key === "potential" || key === "uncertainty" ? c.nullableEnum(key, true) : c.str(key, true)]);
    }
    r.set(["frontier"], {}, mergeSpan(kw.span, values[values.length - 1]![1].span));
    for (const [key, value] of values) r.set(["frontier", key], value.v, value.span);
  },
  print: (rec, ctx) => {
    const f = rec.frontier;
    if (f === null) return ["frontier", "none"];
    if (!f || typeof f !== "object") return null;
    return [
      "frontier",
      "potential",
      f.potential ?? "null",
      "uncertainty",
      f.uncertainty ?? "null",
      "next",
      nullableStrTok(f.nextAction ?? null, ctx.width),
      "blocked-by",
      nullableStrTok(f.blockedBy ?? null, ctx.width),
      "reopen",
      nullableStrTok(f.reopenCondition ?? null, ctx.width),
    ];
  },
};

// ---------------------------------------------------------------------------------------------- record field tables

export function nodeFields(env: () => ParseEnv): FieldDef[] {
  return [
    enumField("status", ["status"]),
    textField("domain", ["domain"]),
    claimField(["claimAttribution"], "persisted"),
    strField("body", ["body"]),
    numField("confidence", ["confidence"], true),
    strField("stop", ["stopNote"], true),
    refsField("refs", ["sourceRefs"], true),
    provenanceAnchorField(["attribution"]),
    frontierNodeField,
    byField(["attribution"]),
    provenanceJsonField(["attribution"], env),
    tsField("created", ["createdAt"]),
    tsField("updated", ["updatedAt"]),
    atField,
  ];
}

/** The readable profile (spec §2): what a person edits. No attribution, provenance, timestamps, layout or extensions. */
export function nodeFieldsReadable(): FieldDef[] {
  return [
    enumField("status", ["status"]),
    textField("domain", ["domain"]),
    claimField(["claimAttribution"], "declared"),
    strField("body", ["body"]),
    numField("confidence", ["confidence"], true),
    strField("stop", ["stopNote"], true),
    refsField("refs", ["sourceRefs"], true),
    frontierReadableField,
  ];
}

export const edgeFieldsReadable = (): FieldDef[] => [];

/** `anchor <node> <source> lines a-b quote "…" [claim …]` (readable: no anchor ID, no timestamp). */
export function anchorFieldsReadable(): FieldDef[] {
  return [anchorFields()[0]!, anchorFields()[1]!, claimField(["claimAttribution"], "declared")];
}

export const sourceFieldsReadable = (): FieldDef[] => sourceFields().filter((d) => d.kw !== "created");

export function edgeFields(env: () => ParseEnv, prefix: Path = []): FieldDef[] {
  return [
    jsonField("metadata", [...prefix, "metadata"], [[...prefix, "metadata"].join("/")], true, env),
    provenanceAnchorField([...prefix, "attribution"]),
    byField([...prefix, "attribution"]),
    provenanceJsonField([...prefix, "attribution"], env),
    tsField("created", [...prefix, "createdAt"]),
  ];
}

/** Fields of a standalone `anchor` statement (a `node_source_anchors` record). */
export function anchorFields(): FieldDef[] {
  return [
    {
      kw: "lines",
      covers: ["lineStart", "lineEnd"],
      shape: "lines range",
      parse: (c, r, kw) => {
        const range = c.range("a line range");
        r.set(["lineStart"], range.start, mergeSpan(kw.span, range.span));
        r.set(["lineEnd"], range.end, mergeSpan(kw.span, range.span));
      },
      print: (rec) => (rec.lineStart === undefined && rec.lineEnd === undefined ? null : ["lines", rangeTok(rec.lineStart ?? null, rec.lineEnd ?? null)]),
    },
    strField("quote", ["quote"], true),
    claimField(["claimAttribution"], "persisted"),
    tsField("created", ["createdAt"]),
  ];
}

export function sourceFields(): FieldDef[] {
  return [
    tsField("created", ["createdAt"]),
    strField("author", ["author"], true),
    strField("publisher", ["publisher"], true),
    strField("original-url", ["originalUrl"], true),
    strField("published-at", ["publishedAt"], true),
    strField("text", ["content"]),
  ];
}

/** Fields of the `outside` stub of a `boundary` statement: `outside <id> <type> <title> domain <d> side <source|target>`. */
export const outsideField: FieldDef = {
  kw: "outside",
  covers: ["nodeId", "type", "title", "domain", "side"].map((k) => `outside/${k}`),
  shape: "outside id node-type string domain name side (source|target)",
  parse: (c, r, kw) => {
    const id = c.id("the outside node ID");
    const type = c.enumWord("a node type");
    const title = c.str("a title");
    c.expectWord("domain");
    const domain = c.text("a domain");
    c.expectWord("side");
    const side = c.enumWord("source or target");
    r.set(["outside"], {}, mergeSpan(kw.span, side.span));
    r.set(["outside", "nodeId"], id.v, id.span);
    r.set(["outside", "type"], type.v, type.span);
    r.set(["outside", "title"], title.v, title.span);
    r.set(["outside", "domain"], domain.v, domain.span);
    r.set(["outside", "side"], side.v, side.span);
  },
  print: (rec, ctx) => {
    const o = rec.outside;
    if (!o || typeof o !== "object") return null;
    return ["outside", idTok(o.nodeId), String(o.type), strTok(o.title, ctx.width), "domain", textTok(o.domain, ctx.width), "side", String(o.side)];
  },
};

/** Runs the field loop of one record statement. */
export function parseFields(c: Cursor, r: Rec, defs: FieldDef[], where: string): void {
  const byKw = new Map(defs.map((d) => [d.kw, d]));
  while (!c.atEnd()) {
    const t = c.peek()!;
    const def = t.k === "word" ? byKw.get(t.v) : undefined;
    if (!def) c.unknownField(t, where);
    c.next();
    c.use(def.kw, t.span);
    def.parse(c, r, t);
  }
}

/** Prints every present field of a record, in table order. */
export function printFields(rec: Rec_, defs: FieldDef[], ctx: PrintCtx): string[][] {
  const out: string[][] = [];
  for (const def of defs) {
    const tokens = def.print(rec, ctx);
    if (tokens) out.push(tokens);
  }
  return out;
}
