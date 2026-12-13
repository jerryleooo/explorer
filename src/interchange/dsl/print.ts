/**
 * EGDL printer / formatter (spec-graph-dsl §4.7). Pure and deterministic: the same EGF object and profile always
 * yield byte-identical text (D5), and `printEgdl(lowered)` is a fixed point of `parse → print`.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { diag } from "../diagnostics";
import { anchorFields, anchorFieldsReadable, edgeFields, edgeFieldsReadable, nodeFields, nodeFieldsReadable, outsideField, printFields, sourceFields, sourceFieldsReadable, type PrintCtx, type Rec_ } from "./fields";
import { DEFAULT_FORMAT_VERSION, GRAMMAR_VERSION } from "./keywords";
import { DSL_API_LIMITS, type DslLimits } from "./limits";
import { printOp } from "./ops";
import type { Profile } from "./parser";
import { commaList, idTok, joinTokens, jsonTok, strTok, textTok } from "./text";

export class PrintError extends Error {
  readonly code = "DSL_EXPORT_TOO_LARGE" as const;
  constructor(message: string) {
    super(message);
  }
  toDiagnostic() {
    return diag("DSL_EXPORT_TOO_LARGE", "", this.message);
  }
}

export interface PrintOptions {
  profile?: Profile;
  /** `undefined`: print the artifact's own `contentDigest`; `null`: no digest line; a string: print it as given (fmt). */
  digest?: string | null;
  /** Comments to emit before the statement/header line with that key (`node:n_1`, `header:namespace`, `""` = trailing). */
  comments?: ReadonlyMap<string, readonly string[]>;
  limits?: DslLimits;
  /** `fmt` keeps what the author wrote, including an explicitly empty `refs` (readable). */
  keepEmpty?: boolean;
  /** Readable profile: who submits the text (`generator app|human|ai "name"`, spec §5.3). Kept by `fmt`. */
  submitter?: { kind: string; name: string };
}

const MAX_LINE = 120;
const noEnv = () => ({ jsonDepth: 32 });

const byKey = <T>(key: (t: T) => string) => (a: T, b: T) => {
  const x = key(a);
  const y = key(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

function statement(head: string[], fields: string[][], comments: readonly string[] | undefined): string {
  const lines = comments?.length ? comments.map((c) => `${c}\n`).join("") : "";
  const headStr = joinTokens(head, "  ");
  const fieldStrs = fields.map((f) => joinTokens(f, "    "));
  const multi = headStr.includes("\n") || fieldStrs.some((s) => s.includes("\n"));
  const oneLine = [headStr, ...fieldStrs].join(" ");
  if (!multi && oneLine.length <= MAX_LINE) return `${lines}${oneLine}\n`;
  return `${lines}${headStr}\n${fieldStrs.map((s) => `  ${s}\n`).join("")}`;
}

export function printEgdl(artifact: Record<string, any>, options: PrintOptions = {}): string {
  const profile = options.profile ?? "full";
  const readable = profile === "readable";
  const limits = options.limits ?? DSL_API_LIMITS;
  const ctx: PrintCtx = { width: limits.foldChars, ...(options.keepEmpty ? { keepEmpty: true } : {}) };
  const comments = options.comments;
  const kind = artifact.kind === "patch" ? "patch" : "graph";
  const out: string[] = [];
  const headerComments = (kw: string) => comments?.get(`header:${kw}`);

  const line = (kw: string, tokens: string[]) => {
    const c = headerComments(kw);
    out.push(`${c?.length ? c.map((x) => `${x}\n`).join("") : ""}${joinTokens(tokens, "  ")}\n`);
  };
  line("egdl", ["egdl", GRAMMAR_VERSION, kind, `profile=${profile}`]);
  // readable text carries no format version unless it is not the default: `fmt` must not change what a document says
  if (artifact.formatVersion !== undefined && (!readable || String(artifact.formatVersion) !== DEFAULT_FORMAT_VERSION)) line("format-version", ["format-version", String(artifact.formatVersion)]);
  if (typeof artifact.namespace === "string") line("namespace", ["namespace", idTok(artifact.namespace)]);
  if (readable && options.submitter) line("generator", ["generator", options.submitter.kind, strTok(options.submitter.name, ctx.width)]);
  const g = readable ? undefined : artifact.generator;
  if (g && typeof g === "object") {
    const keys = Object.keys(g);
    if (keys.length === 3 && g.name !== undefined && g.version !== undefined && g.schemaLevel !== undefined) {
      line("generator", ["generator", textTok(g.name, ctx.width), strTok(g.version, ctx.width), "schema-level", strTok(g.schemaLevel, ctx.width)]);
    } else {
      line("generator-json", ["generator-json", jsonTok(g, ctx.width)]);
    }
  }
  if (artifact.generatedAt !== undefined && !readable) line("generated-at", ["generated-at", `"${artifact.generatedAt}"`]);
  if (kind === "graph") {
    const r = artifact.revision;
    if (r && r.seq !== undefined && r.revisionId !== undefined) {
      line("revision", readable ? ["revision", String(r.seq), idTok(r.revisionId)] : ["revision", String(r.seq), idTok(r.revisionId), "history-complete", r.historyComplete ? "true" : "false"]);
    }
    if (artifact.scope !== undefined && !readable) line("scope", ["scope", artifact.scope === null ? "none" : jsonTok(artifact.scope, ctx.width)]);
    if (artifact.sourceMetadata !== undefined && !readable) line("source-metadata", ["source-metadata", jsonTok(artifact.sourceMetadata, ctx.width)]);
  } else if (artifact.base && artifact.base.seq !== undefined && artifact.base.revisionId !== undefined) {
    line("base", ["base", String(artifact.base.seq), idTok(artifact.base.revisionId)]);
  }
  const names = (list: unknown) => (Array.isArray(list) ? commaList(list.map((f: string) => textTok(f, ctx.width))) : []);
  if (!readable) {
    line("features", ["features", ...names(artifact.features)]);
    line("requires", ["requires", ...names(artifact.requires)]);
    if (artifact.extensions !== undefined) line("extensions", ["extensions", jsonTok(artifact.extensions, ctx.width)]);
  }
  const digest = options.digest === undefined ? artifact.contentDigest : options.digest;
  if (typeof digest === "string" && !readable) line("digest", ["digest", digest]);

  const body: string[] = [];
  const sourceDefs = readable ? sourceFieldsReadable() : sourceFields();
  for (const s of [...(artifact.sources ?? [])].sort(byKey((x: Rec_) => x.id))) {
    // readable: optional citation fields that are null are not printed (writing one adds it)
    const fields = printFields(s, sourceDefs, ctx).filter((t) => !(readable && t.length === 2 && t[1] === "null" && ["author", "publisher", "original-url", "published-at"].includes(t[0]!)));
    body.push(statement(["source", idTok(s.id), String(s.kind), String(s.origin), strTok(s.name, ctx.width), ...(s.contentHash && !readable ? [s.contentHash] : [])], fields, comments?.get(`source:${s.id}`)));
  }
  if (kind === "graph") {
    const nodeDefs = readable ? nodeFieldsReadable() : nodeFields(noEnv);
    const frontiers = new Map<string, Rec_>((artifact.frontiers ?? []).map((f: Rec_) => [f.nodeId, f]));
    const nodes = [...(artifact.nodes ?? [])].sort((a: Rec_, b: Rec_) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const n of nodes) {
      const rec = { ...n, ...(frontiers.has(n.id) ? { frontier: frontiers.get(n.id) } : {}) };
      body.push(statement(["node", idTok(n.id), String(n.type), strTok(n.title, ctx.width)], printFields(rec, nodeDefs, ctx), comments?.get(`node:${n.id}`)));
    }
    const edgeDefs = readable ? edgeFieldsReadable() : edgeFields(noEnv);
    for (const e of [...(artifact.edges ?? [])].sort(byKey((x: Rec_) => x.id))) {
      body.push(statement(["edge", idTok(e.id), idTok(e.sourceId), String(e.type), idTok(e.targetId)], printFields(e, edgeDefs, ctx), comments?.get(`edge:${e.id}`)));
    }
    if (readable) {
      const anchorDefs = anchorFieldsReadable();
      const sortKey = (a: Rec_) => `${a.nodeId}\u0000${a.sourceId}\u0000${String(a.lineStart ?? "").padStart(12, "0")}\u0000${String(a.lineEnd ?? "").padStart(12, "0")}\u0000${a.quote ?? ""}\u0000${a.id}`;
      [...(artifact.anchors ?? [])].sort(byKey(sortKey)).forEach((a: Rec_, i: number) => {
        body.push(statement(["anchor", idTok(a.nodeId), idTok(a.sourceId)], printFields(a, anchorDefs, ctx), comments?.get(`anchor:${a.nodeId}:${a.sourceId}:${i}`)));
      });
    }
    const anchorDefs = anchorFields();
    for (const a of readable ? [] : [...(artifact.anchors ?? [])].sort(byKey((x: Rec_) => x.id))) {
      body.push(statement(["anchor", idTok(a.id), idTok(a.nodeId), idTok(a.sourceId)], printFields(a, anchorDefs, ctx), comments?.get(`anchor:${a.id}`)));
    }
    const boundaryDefs = [...edgeFields(noEnv, ["edge"]), outsideField];
    for (const b of readable ? [] : [...(artifact.boundary ?? [])].sort(byKey((x: Rec_) => x.edge.id))) {
      const e = b.edge;
      body.push(statement(["boundary", idTok(e.id), idTok(e.sourceId), String(e.type), idTok(e.targetId)], printFields(b, boundaryDefs, ctx), comments?.get(`boundary:${e.id}`)));
    }
  } else {
    for (const operation of artifact.operations ?? []) {
      const printed = printOp(operation, ctx, readable);
      if (printed) body.push(statement(printed.head, printed.fields, comments?.get(`op:${operation.opId}`)));
    }
  }
  const trailing = comments?.get("");
  const text = `${out.join("")}${body.map((b) => `\n${b}`).join("")}${trailing?.length ? `\n${trailing.join("\n")}\n` : ""}`;
  const bytes = text.length * 3 > limits.documentBytes ? new TextEncoder().encode(text).length : 0;
  if (bytes > limits.documentBytes) throw new PrintError(`the printed document is ${bytes} bytes; the limit is ${limits.documentBytes} (use JSON)`);
  if (text.length > limits.lineChars) {
    for (const physical of text.split("\n")) {
      if (physical.length > limits.lineChars) throw new PrintError(`a printed line is ${physical.length} characters; the limit is ${limits.lineChars} (use JSON)`);
    }
  }
  return text;
}
