/**
 * Patch-document `op` statements (spec-graph-dsl §4.4): parser and printer for the eleven #6 verbs, driven by
 * the same per-verb tables. Lowers to the #16 wire op (`patchOperationSchema`), never to anything executable.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Cursor, Fail, Rec, TEMP_WORD, mergeSpan } from "./cursor";
import {
  claimField,
  enumField,
  get,
  numField,
  parseLinesQuote,
  printLinesQuote,
  refsField,
  strField,
  textField,
  type FieldDef,
  type ParseEnv,
  type PrintCtx,
  type Rec_,
} from "./fields";
import type { Span, Tok } from "./lexer";
import { commaList, idTok, jsonTok, nullableStrTok, refTok, strTok, textTok } from "./text";

type Path = Array<string | number>;

/** The #6 knowledge fields usable in `set` / `expect` of `update node` and `expect` of `remove node`. */
export function knowledgeDefs(base: Path): FieldDef[] {
  return [
    enumField("type", [...base, "type"]),
    strField("title", [...base, "title"]),
    strField("body", [...base, "body"]),
    enumField("status", [...base, "status"]),
    strField("stop", [...base, "stopNote"], true),
    numField("confidence", [...base, "confidence"], true),
    textField("domain", [...base, "domain"]),
    claimField([...base, "claimAttribution"], "declared"),
    refsField("refs", [...base, "sourceRefs"]),
  ];
}

const FRONTIER_OP_KEYS: Array<[string, string, "level" | "text"]> = [
  ["potential", "potential", "level"],
  ["uncertainty", "uncertainty", "level"],
  ["next", "nextAction", "text"],
  ["blocked-by", "blockedBy", "text"],
  ["reopen", "reopenCondition", "text"],
];

/** `potential|uncertainty|next|blocked-by|reopen` fields of `set-frontier`, `clear-frontier` and `add node … frontier`. */
export function frontierDefs(base: Path): FieldDef[] {
  return FRONTIER_OP_KEYS.map(([kw, key, kind]) => (kind === "level" ? enumField(kw, [...base, key], true) : strField(kw, [...base, key], true)));
}

const LEVEL_KEYS = FRONTIER_OP_KEYS.map(([, key]) => key);

/** Spec §4.4: an omitted key of a frontier object is an explicit null (matches #6 `parseFrontierKnowledge`). */
function fillFrontier(r: Rec, base: Path, span: Span): void {
  let target: any = r.value;
  for (const key of base) target = target?.[key as string];
  if (!target || typeof target !== "object") return;
  for (const key of LEVEL_KEYS) if (target[key] === undefined) target[key] = null;
  void span;
}

interface Clause {
  path: Path;
  defs: FieldDef[];
  /** `expect none` is allowed (set-frontier): the clause value is null. */
  allowNone?: boolean;
  fill?: boolean;
}

export interface OpSpec {
  kind: string;
  /** Verb words as written, e.g. `add node`; used by the generated grammar. */
  headShape: string;
  /** Wire-op JSON paths the verb head encodes (positional values). */
  headCovers: string[];
  /** Parses the verb-specific head after the verb words; returns nothing, writes into `r`. */
  head(c: Cursor, r: Rec, kw: Tok): void;
  /** Top-level fields (besides `after`). */
  fields: FieldDef[];
  clauses: Record<string, Clause>;
}

function createdRef(c: Cursor, r: Rec, path: Path, what: string): void {
  const id = c.ref(what);
  r.set(path, id.v, id.span);
  if (!TEMP_WORD.test(id.v)) {
    c.issues.push(new Fail("INVALID_CREATED_ID", id.span, `${what} must be a temp ID such as $${id.v.slice(0, 20)}: real IDs are minted when the patch is imported`));
  }
}

function setRef(c: Cursor, r: Rec, path: Path, what: string): string {
  const id = c.ref(what);
  r.set(path, id.v, id.span);
  return id.v;
}

const addNodeFields = (): FieldDef[] => [
  strField("body", ["op", "node", "body"]),
  textField("domain", ["op", "node", "domain"]),
  numField("confidence", ["op", "node", "confidence"], true),
  enumField("status", ["op", "node", "status"]),
  strField("stop", ["op", "node", "stopNote"], true),
  enumField("generation", ["op", "node", "generationType"]),
  {
    kw: "anchor",
    covers: ["op/node/anchor/lineStart", "op/node/anchor/lineEnd", "op/node/anchor/quote"],
    shape: "anchor (none | lines range quote string)",
    parse: (c, r, kw) => {
      if (c.takeWord("none")) {
        r.set(["op", "node", "anchor"], null, kw.span);
        return;
      }
      const lines = c.expectWord("lines");
      parseLinesQuote(c, r, ["op", "node", "anchor"], lines);
    },
    print: (rec, ctx) => {
      const a = get(rec, ["op", "node", "anchor"]);
      if (a === undefined) return null;
      return a === null ? ["anchor", "none"] : ["anchor", ...printLinesQuote(a, ctx)];
    },
  },
  claimField(["op", "node", "claimAttribution"], "partial"),
  {
    kw: "frontier",
    covers: LEVEL_KEYS.map((k) => `op/node/frontier/${k}`),
    shape: "frontier (none | [potential (level|null)] [uncertainty (level|null)] [next (string|null)] [blocked-by (string|null)] [reopen (string|null)])",
    parse: (c, r, kw) => {
      if (c.takeWord("none")) {
        r.set(["op", "node", "frontier"], null, kw.span);
        return;
      }
      r.set(["op", "node", "frontier"], {}, kw.span);
      const defs = new Map(frontierDefs(["op", "node", "frontier"]).map((d) => [d.kw, d]));
      for (;;) {
        const t = c.peek();
        const def = t && t.k === "word" ? defs.get(t.v) : undefined;
        if (!def || !t) break;
        c.next();
        def.parse(c, r, t);
      }
    },
    print: (rec, ctx) => {
      const f = get(rec, ["op", "node", "frontier"]);
      if (f === undefined) return null;
      if (f === null) return ["frontier", "none"];
      const out = ["frontier"];
      for (const def of frontierDefs(["op", "node", "frontier"])) {
        const t = def.print(rec, ctx);
        if (t) out.push(...t);
      }
      return out;
    },
  },
  numField("x", ["op", "node", "x"], true),
  numField("y", ["op", "node", "y"], true),
  {
    kw: "duplicate-of",
    covers: ["op/possibleDuplicateOf/nodeId", "op/possibleDuplicateOf/reason"],
    shape: "duplicate-of id reason string",
    parse: (c, r, kw) => {
      const id = c.id("the possible duplicate's node ID");
      c.expectWord("reason");
      const reason = c.str("a reason");
      r.set(["op", "possibleDuplicateOf"], {}, mergeSpan(kw.span, reason.span));
      r.set(["op", "possibleDuplicateOf", "nodeId"], id.v, id.span);
      r.set(["op", "possibleDuplicateOf", "reason"], reason.v, reason.span);
    },
    print: (rec, ctx) => {
      const d = get(rec, ["op", "possibleDuplicateOf"]);
      return d === undefined ? null : ["duplicate-of", idTok(d.nodeId), "reason", strTok(d.reason, ctx.width)];
    },
  },
];

const expectType = (): Clause => ({ path: ["op", "expect"], defs: [enumField("type", ["op", "expect", "type"])] });

export const SPECS: Record<string, OpSpec> = {
  "add node": {
    kind: "add_node",
    headShape: "add node temp-id node-type string",
    headCovers: ["op/nodeId", "op/node/type", "op/node/title"],
    head(c, r) {
      createdRef(c, r, ["op", "nodeId"], "a new node's temp ID");
      const type = c.enumWord("a node type");
      const title = c.str("a title");
      r.set(["op", "node", "type"], type.v, type.span);
      r.set(["op", "node", "title"], title.v, title.span);
    },
    fields: addNodeFields(),
    clauses: {},
  },
  "add edge": {
    kind: "add_edge",
    headShape: "add edge temp-id ref edge-type ref",
    headCovers: ["op/edgeId", "op/sourceId", "op/type", "op/targetId"],
    head(c, r) {
      createdRef(c, r, ["op", "edgeId"], "a new edge's temp ID");
      setRef(c, r, ["op", "sourceId"], "the source node");
      const type = c.enumWord("an edge type");
      r.set(["op", "type"], type.v, type.span);
      setRef(c, r, ["op", "targetId"], "the target node");
    },
    fields: [enumField("generation", ["op", "generationType"])],
    clauses: {},
  },
  "update node": {
    kind: "update_node",
    headShape: "update node ref",
    headCovers: ["op/nodeId"],
    head: (c, r) => void setRef(c, r, ["op", "nodeId"], "the node to update"),
    fields: [],
    clauses: { set: { path: ["op", "set"], defs: knowledgeDefs(["op", "set"]) }, expect: { path: ["op", "expect"], defs: knowledgeDefs(["op", "expect"]) } },
  },
  "remove node": {
    kind: "remove_node",
    headShape: "remove node id",
    headCovers: ["op/nodeId"],
    head: (c, r) => void setRef(c, r, ["op", "nodeId"], "the node to remove"),
    fields: [],
    clauses: { expect: { path: ["op", "expect"], defs: knowledgeDefs(["op", "expect"]) } },
  },
  "update edge": {
    kind: "update_edge",
    headShape: "update edge id",
    headCovers: ["op/edgeId"],
    head: (c, r) => void setRef(c, r, ["op", "edgeId"], "the edge to update"),
    fields: [],
    clauses: { set: { path: ["op", "set"], defs: [enumField("type", ["op", "set", "type"])] }, expect: expectType() },
  },
  "remove edge": {
    kind: "remove_edge",
    headShape: "remove edge id",
    headCovers: ["op/edgeId"],
    head: (c, r) => void setRef(c, r, ["op", "edgeId"], "the edge to remove"),
    fields: [],
    clauses: { expect: expectType() },
  },
  merge: {
    kind: "merge_nodes",
    headShape: "merge ref into ref",
    headCovers: ["op/fromId", "op/intoId"],
    head(c, r) {
      setRef(c, r, ["op", "fromId"], "the node to merge");
      c.expectWord("into");
      setRef(c, r, ["op", "intoId"], "the node to merge into");
    },
    fields: [],
    clauses: {},
  },
  attach: {
    kind: "attach_source",
    headShape: "attach ref",
    headCovers: ["op/nodeId"],
    head: (c, r) => void setRef(c, r, ["op", "nodeId"], "the node to attach to"),
    fields: [
      {
        kw: "source",
        covers: ["op/sourceId"],
        shape: "source id",
        parse: (c, r) => {
          const id = c.id("a source ID");
          r.set(["op", "sourceId"], id.v, id.span);
        },
        print: (rec) => (get(rec, ["op", "sourceId"]) === undefined ? null : ["source", idTok(get(rec, ["op", "sourceId"]))]),
      },
      {
        kw: "lines",
        covers: ["op/anchor/lineStart", "op/anchor/lineEnd", "op/anchor/quote"],
        shape: "lines range quote string",
        parse: (c, r, kw) => parseLinesQuote(c, r, ["op", "anchor"], kw),
        print: (rec, ctx) => {
          const a = get(rec, ["op", "anchor"]);
          return a === undefined || a === null ? null : printLinesQuote(a, ctx);
        },
      },
      {
        kw: "anchor",
        covers: ["op/anchor"],
        shape: "anchor none",
        parse: (c, r, kw) => {
          c.expectWord("none");
          r.set(["op", "anchor"], null, kw.span);
        },
        print: (rec) => (get(rec, ["op", "anchor"]) === null ? ["anchor", "none"] : null),
      },
      claimField(["op", "claimAttribution"], "partial"),
    ],
    clauses: {},
  },
  "set-frontier": {
    kind: "set_frontier",
    headShape: "set-frontier ref",
    headCovers: ["op/nodeId"],
    head: (c, r) => void setRef(c, r, ["op", "nodeId"], "the node"),
    fields: [],
    clauses: {
      set: { path: ["op", "set"], defs: frontierDefs(["op", "set"]), fill: true },
      expect: { path: ["op", "expect"], defs: frontierDefs(["op", "expect"]), allowNone: true, fill: true },
    },
  },
  "clear-frontier": {
    kind: "clear_frontier",
    headShape: "clear-frontier ref",
    headCovers: ["op/nodeId"],
    head: (c, r) => void setRef(c, r, ["op", "nodeId"], "the node"),
    fields: [],
    clauses: { expect: { path: ["op", "expect"], defs: frontierDefs(["op", "expect"]), fill: true } },
  },
  "set-status": {
    kind: "set_status",
    headShape: "set-status ref status",
    headCovers: ["op/nodeId", "op/status"],
    head(c, r) {
      setRef(c, r, ["op", "nodeId"], "the node");
      const status = c.enumWord("a status");
      r.set(["op", "status"], status.v, status.span);
    },
    fields: [strField("stop", ["op", "stopNote"], true)],
    clauses: { expect: { path: ["op", "expect"], defs: [enumField("status", ["op", "expect", "status"])] } },
  },
};


export function parseOp(c: Cursor, r: Rec, env: ParseEnv): void {
  void env;
  const head = c.next("an operation ID");
  if (head.k !== "word") throw new Fail("DSL_SYNTAX", head.span, "expected an operation ID followed by `:`");
  let opId = head.v;
  if (opId.endsWith(":")) opId = opId.slice(0, -1);
  else if (c.isWord(":")) c.next();
  else throw new Fail("DSL_SYNTAX", head.span, "expected `:` after the operation ID");
  if (opId === "") throw new Fail("DSL_SYNTAX", head.span, "the operation ID is empty");
  r.set(["opId"], opId, head.span);
  r.value.dependsOn = [];
  r.set(["op"], {}, head.span);

  const verbTok = c.next("an operation verb");
  if (verbTok.k !== "word") throw new Fail("DSL_SYNTAX", verbTok.span, "expected an operation verb");
  let key = verbTok.v;
  if (key === "add" || key === "update" || key === "remove") {
    const target = c.enumWord("`node` or `edge`");
    if (target.v !== "node" && target.v !== "edge") throw new Fail("DSL_SYNTAX", target.span, `\`${key}\` takes \`node\` or \`edge\``);
    key = `${key} ${target.v}`;
  }
  const spec = Object.hasOwn(SPECS, key) ? SPECS[key] : undefined; // own keys only: `constructor` is not a verb
  if (!spec) {
    c.unknownField(verbTok, "an operation");
    return;
  }
  r.set(["op", "kind"], spec.kind, verbTok.span);
  spec.head(c, r, verbTok);

  const fields = new Map(spec.fields.map((d) => [d.kw, d]));
  while (!c.atEnd()) {
    const t = c.peek()!;
    if (t.k !== "word") c.unknownField(t, `\`${key}\``);
    const word = t.v;
    if (word === "after") {
      c.next();
      c.use("after", t.span);
      const ids = c.idList("an operation ID");
      if (ids.length === 0) throw new Fail("DSL_SYNTAX", t.span, "`after` needs at least one operation ID");
      r.value.dependsOn = ids.map((i) => i.v);
      r.set(["dependsOn"], ids.map((i) => i.v), mergeSpan(t.span, ids[ids.length - 1]!.span));
      ids.forEach((id, i) => r.set(["dependsOn", i], id.v, id.span));
      continue;
    }
    const clause = Object.hasOwn(spec.clauses, word) ? spec.clauses[word] : undefined;
    if (clause) {
      c.next();
      c.use(word, t.span);
      parseClause(c, r, t, clause, word);
      continue;
    }
    const def = fields.get(word);
    if (!def) c.unknownField(t, `\`${key}\``);
    c.next();
    c.use(def.kw, t.span);
    def.parse(c, r, t);
  }
}

function parseClause(c: Cursor, r: Rec, kw: Tok, clause: Clause, name: string): void {
  if (clause.allowNone && c.isWord("none")) {
    const none = c.next();
    r.set(clause.path, null, mergeSpan(kw.span, none.span));
    return;
  }
  if (name === "expect" && c.isWord("none")) throw new Fail("INVALID_NULL", c.peek()!.span, "`expect none` is not allowed here: the operation does not accept a null `expect`");
  r.set(clause.path, {}, kw.span);
  const defs = new Map(clause.defs.map((d) => [d.kw, d]));
  const used = new Set<string>();
  for (;;) {
    const t = c.peek();
    const def = t && t.k === "word" ? defs.get(t.v) : undefined;
    if (!def || !t) break;
    if (used.has(def.kw)) throw new Fail("DSL_AMBIGUOUS", t.span, `\`${def.kw}\` is written twice in \`${name}\``);
    used.add(def.kw);
    c.next();
    def.parse(c, r, t);
  }
  if (clause.fill) fillFrontier(r, clause.path, kw.span);
}

// ---------------------------------------------------------------------------------------------- printing

const KIND_KEY: Record<string, string> = Object.fromEntries(Object.entries(SPECS).map(([k, v]) => [v.kind, k]));

/** `{ head, fields }` of one operation: `head` goes on the first line, each `fields` entry on a continuation line. */
export function printOp(operation: Rec_, ctx: PrintCtx, readable = false): { head: string[]; fields: string[][] } | null {
  const op = operation.op;
  if (!op || typeof op !== "object") return null;
  const key = KIND_KEY[op.kind as string];
  const spec = key ? SPECS[key] : undefined;
  if (!spec) return null;
  const head = ["op", `${operation.opId}:`, ...key!.split(" ")];
  switch (op.kind) {
    case "add_node":
      head.push(refTok(op.nodeId), String(op.node?.type), strTok(op.node?.title ?? "", ctx.width));
      break;
    case "add_edge":
      head.push(refTok(op.edgeId), refTok(op.sourceId), String(op.type), refTok(op.targetId));
      break;
    case "update_node":
    case "remove_node":
    case "set_frontier":
    case "clear_frontier":
      head.push(refTok(op.nodeId));
      break;
    case "update_edge":
    case "remove_edge":
      head.push(idTok(op.edgeId));
      break;
    case "merge_nodes":
      head.push(refTok(op.fromId), "into", refTok(op.intoId));
      break;
    case "attach_source":
      head.push(refTok(op.nodeId));
      break;
    case "set_status":
      head.push(refTok(op.nodeId), String(op.status));
      break;
  }
  const fields: string[][] = [];
  if (Array.isArray(operation.dependsOn) && operation.dependsOn.length > 0) {
    fields.push(["after", ...commaList(operation.dependsOn.map((d: string) => textTok(d, ctx.width)))]);
  }
  for (const def of spec.fields) {
    // the readable profile drops attribution and layout from `add` ops (spec §5.3)
    if (readable && (def.kw === "generation" || def.kw === "x" || def.kw === "y")) continue;
    // `add node` head owns type/title; fields are everything else.
    const t = def.print(operation, ctx);
    if (t) fields.push(t);
  }
  for (const [name, clause] of Object.entries(spec.clauses)) {
    const value = get(operation, clause.path);
    if (value === undefined) continue;
    if (value === null) {
      fields.push([name, "none"]);
      continue;
    }
    const tokens: string[] = [name];
    for (const def of clause.defs) {
      const t = def.print(operation, ctx);
      if (t) tokens.push(...t);
    }
    fields.push(tokens);
  }
  void jsonTok;
  void nullableStrTok;
  return { head, fields };
}
