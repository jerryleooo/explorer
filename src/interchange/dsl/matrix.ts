/**
 * The field matrix and the grammar documents, generated from the same tables the parser and printer run on
 * (spec-graph-dsl §4.5, §4.6): `docs/egdl/grammar.ebnf` and `docs/egdl/fields.md` can not drift from the code.
 */
import { anchorFields, anchorFieldsReadable, edgeFields, edgeFieldsReadable, nodeFields, nodeFieldsReadable, outsideField, sourceFields, sourceFieldsReadable, type FieldDef } from "./fields";
import { GRAMMAR_VERSION } from "./keywords";
import { SPECS } from "./ops";

export interface MatrixRow {
  /** Record or statement kind: `header`, `source`, `node`, … or `op add node`. */
  record: string;
  keyword: string;
  shape: string;
  /** JSON paths (relative to the EGF record, `*` = array element) this keyword encodes. */
  covers: string[];
  /** `positional` rows are written right after the statement keyword; the rest are fields. */
  position: "positional" | "field" | "clause";
  profiles: Array<"full" | "readable">;
}

const env = () => ({ jsonDepth: 32 });

/** Envelope paths each header line encodes. `format`, `kind` and `profile` are implied by `egdl … graph|patch`. */
export const HEADER_ROWS: Array<{ keyword: string; shape: string; covers: string[] }> = [
  { keyword: "egdl", shape: 'egdl version ("graph" | "patch") ["profile=" ("full" | "readable")]', covers: ["format", "kind", "profile"] },
  { keyword: "format-version", shape: "format-version version", covers: ["formatVersion"] },
  { keyword: "namespace", shape: "namespace id", covers: ["namespace", "revision/namespace", "base/namespace"] },
  { keyword: "generator", shape: 'generator name string "schema-level" string', covers: ["generator/name", "generator/version", "generator/schemaLevel"] },
  { keyword: "generator-json", shape: "generator-json json-literal", covers: ["generator"] },
  { keyword: "generated-at", shape: "generated-at timestamp", covers: ["generatedAt"] },
  { keyword: "revision", shape: 'revision int id "history-complete" bool', covers: ["revision/seq", "revision/revisionId", "revision/historyComplete"] },
  { keyword: "base", shape: "base int id", covers: ["base/seq", "base/revisionId"] },
  { keyword: "scope", shape: '"scope" (json-literal | "none")', covers: ["scope"] },
  { keyword: "source-metadata", shape: "source-metadata json-literal", covers: ["sourceMetadata"] },
  { keyword: "features", shape: 'features [name {"," name}]', covers: ["features/*"] },
  { keyword: "requires", shape: 'requires [name {"," name}]', covers: ["requires/*"] },
  { keyword: "extensions", shape: "extensions json-literal", covers: ["extensions"] },
  { keyword: "digest", shape: "digest sha256", covers: ["contentDigest"] },
];

/** Keywords the readable profile keeps, per record (spec §2: no attribution, provenance, timestamps, layout or extensions). */
const READABLE_FIELDS: Record<string, Set<string>> = {
  source: new Set(sourceFieldsReadable().map((d) => d.kw)),
  node: new Set(nodeFieldsReadable().map((d) => d.kw)),
  edge: new Set(edgeFieldsReadable().map((d) => d.kw)),
  anchor: new Set(anchorFieldsReadable().map((d) => d.kw)),
};
const READABLE_HEADERS = new Set(["egdl", "format-version", "namespace", "base"]);
/** `add` op fields that carry attribution or layout: filled by the compiler in readable documents. */
const READABLE_OP_DROPPED = new Set(["generation", "x", "y"]);

const fieldRow = (record: string, d: FieldDef): MatrixRow => {
  const readable = record.startsWith("op ") ? !READABLE_OP_DROPPED.has(d.kw) : (READABLE_FIELDS[record]?.has(d.kw) ?? false);
  return { record, keyword: d.kw, shape: d.shape, covers: d.covers, position: "field", profiles: readable ? ["full", "readable"] : ["full"] };
};

export function fieldMatrix(): MatrixRow[] {
  const rows: MatrixRow[] = HEADER_ROWS.map((h) => ({ record: "header", keyword: h.keyword, shape: h.shape, covers: h.covers, position: "field", profiles: READABLE_HEADERS.has(h.keyword) ? ["full", "readable"] : ["full"] }));
  rows.push({ record: "header", keyword: "generator", shape: 'generator ("app" | "human" | "ai") string', covers: [], position: "field", profiles: ["readable"] });
  rows.push({ record: "header", keyword: "revision", shape: "revision int id", covers: ["revision/seq", "revision/revisionId"], position: "field", profiles: ["readable"] });
  const both: Array<"full" | "readable"> = ["full", "readable"];
  const pos = (record: string, shape: string, covers: string[]): MatrixRow => ({ record, keyword: record.split(" ")[0]!, shape, covers, position: "positional", profiles: record === "boundary" ? ["full"] : both });
  rows.push(pos("source", "source id kind origin string [sha256]", ["id", "kind", "origin", "name", "contentHash"]));
  rows.push(...sourceFields().map((d) => fieldRow("source", d)));
  rows.push(pos("node", "node id node-type string", ["id", "type", "title"]));
  rows.push(...nodeFields(env).map((d) => fieldRow("node", d)));
  rows.push(pos("edge", "edge id id edge-type id", ["id", "sourceId", "type", "targetId"]));
  rows.push(...edgeFields(env).map((d) => fieldRow("edge", d)));
  rows.push({ ...pos("anchor", "anchor id id id", ["id", "nodeId", "sourceId"]), profiles: ["full"] });
  rows.push({ ...pos("anchor", "anchor id id", ["nodeId", "sourceId"]), profiles: ["readable"] }); // readable anchors have no ID of their own
  rows.push(...anchorFields().map((d) => fieldRow("anchor", d)));
  rows.push(pos("boundary", "boundary id id edge-type id", ["edge/id", "edge/sourceId", "edge/type", "edge/targetId"]));
  rows.push(...edgeFields(env, ["edge"]).map((d) => fieldRow("boundary", d)));
  rows.push(fieldRow("boundary", outsideField));
  for (const [verb, spec] of Object.entries(SPECS)) {
    const record = `op ${verb}`;
    rows.push({ record, keyword: verb, shape: `op id ":" ${spec.headShape}`, covers: [...spec.headCovers, "opId", "op/kind"], position: "positional", profiles: both });
    rows.push({ record, keyword: "after", shape: 'after id {"," id}', covers: ["dependsOn/*"], position: "field", profiles: both });
    for (const d of spec.fields) rows.push(fieldRow(record, d));
    for (const [name, clause] of Object.entries(spec.clauses)) {
      rows.push({ record, keyword: name, shape: `${name} ${clause.allowNone ? "(none | " : "("}${clause.defs.map((d) => `[${d.kw}…]`).join(" ")})`, covers: [], position: "clause", profiles: both });
      for (const d of clause.defs) rows.push({ ...fieldRow(`${record} ${name}`, d) });
    }
  }
  return rows;
}

/** `docs/egdl/grammar.ebnf`: one production per statement, generated from the keyword tables. */
export function grammarEbnf(): string {
  const lines: string[] = [
    `(* EGDL ${GRAMMAR_VERSION} -- generated by \`pnpm egdl:generate\` from src/interchange/dsl/*; do not edit. *)`,
    "(* Lexical: UTF-8 text; '#' starts a comment outside strings; a token at column 1 starts a statement; *)",
    "(* indented lines continue it. Strings are \"...\" or \"\"\" blocks; json literals are json \"\"\"...\"\"\". *)",
    "",
    'document   = header-line , { header-line } , { blank | comment | statement } ;',
  ];
  for (const h of HEADER_ROWS) lines.push(`(* header *)  ${h.keyword.padEnd(16)} = ${h.shape} ;`);
  lines.push("");
  const rows = fieldMatrix();
  const records = [...new Set(rows.filter((r) => r.record !== "header" && !/ (set|expect)$/.test(r.record)).map((r) => r.record))];
  for (const record of records) {
    const head = rows.find((r) => r.record === record && r.position === "positional" && r.profiles.includes("full"))!;
    const fields = rows.filter((r) => r.record === record && r.position !== "positional").map((r) => `( ${r.shape} )`);
    lines.push(`${record.replace(/ /g, "-").padEnd(20)} = ${head.shape} , { ${fields.join(" | ") || "(* no fields *)"} } ;`);
  }
  lines.push("");
  lines.push("(* Anything matching no production is DSL_SYNTAX. There are no variables, expressions, loops, includes, URLs to fetch or approval words. *)");
  return `${lines.join("\n")}\n`;
}

/** `docs/egdl/fields.md`: keyword ↔ EGF path matrix. */
export function fieldsMarkdown(): string {
  const rows = fieldMatrix();
  const out = [
    `# EGDL ${GRAMMAR_VERSION} field matrix`,
    "",
    "Generated by `pnpm egdl:generate` from the keyword tables the parser and printer run on. `tests/dslCoverage.test.ts` walks the #16 zod schemas and fails if a field has no keyword here.",
    "",
    "| Record | Keyword | Shape | Encodes (EGF path) | Profiles |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const r of rows) {
    out.push(`| ${r.record} | \`${r.keyword}\`${r.position === "positional" ? " (statement)" : ""} | \`${r.shape.replace(/\|/g, "\\|")}\` | ${r.covers.map((c) => `\`${c}\``).join(", ") || "-"} | ${r.profiles.join(", ")} |`);
  }
  out.push("");
  return out.join("\n");
}
