/**
 * Lowering (spec-graph-dsl §2, §4.2): statement AST → the EGF JSON object it denotes, plus a source map from
 * JSON Pointers to DSL spans. Pure and total on a parsed document; validity is #16's job (D1).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { CanonicalError, artifactDigest, contentHashOf } from "../canonical";
import { diag, type Diagnostic } from "../diagnostics";
import { EGF_FORMAT } from "../schema";
import { Fail, TEMP_WORD, type Rec } from "./cursor";
import { DEFAULT_FORMAT_VERSION } from "./keywords";
import type { Span } from "./lexer";
import type { EgdlAst, Statement } from "./parser";

export class SourceMap {
  constructor(
    private readonly spans: Map<string, Span>,
    private readonly opIds: ReadonlyMap<string, number> = new Map(),
  ) {}

  /** The span of the statement that declares a patch operation (for diagnostics #6 reports with an empty pointer). */
  opSpan(opId: string): Span | undefined {
    const index = this.opIds.get(opId);
    return index === undefined ? undefined : this.spans.get(`/operations/${index}`);
  }

  /** The span of a JSON Pointer, or of its nearest ancestor that has one. */
  lookup(pointer: string): Span | undefined {
    let p = pointer;
    for (;;) {
      const hit = this.spans.get(p);
      if (hit) return hit;
      const cut = p.lastIndexOf("/");
      if (cut < 0) return this.spans.get("");
      p = p.slice(0, cut);
    }
  }

  get size(): number {
    return this.spans.size;
  }

  entries(): IterableIterator<[string, Span]> {
    return this.spans.entries();
  }
}

export interface LowerResult {
  /** The EGF Snapshot or Patch object (with a recomputed `contentDigest`). Absent when lowering itself failed. */
  artifact?: Record<string, any>;
  sourceMap: SourceMap;
  diagnostics: Diagnostic[];
  /** The document's `digest` line equals the recomputed digest (an unedited export). Undefined without a digest line. */
  unedited?: boolean;
}

const byKey = <T>(key: (t: T) => string) => (a: T, b: T) => {
  const x = key(a);
  const y = key(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

function place(map: Map<string, Span>, rec: Rec, prefix: string, skip?: (pointer: string) => boolean): void {
  map.set(prefix, rec.span);
  for (const [pointer, span] of rec.spans) {
    if (skip?.(pointer)) continue;
    map.set(prefix + pointer, span);
  }
}

const here = (span: Span): Diagnostic["location"] => ({ line: span.line, column: span.column, endLine: span.endLine, endColumn: span.endColumn });

const at = (code: Diagnostic["code"], span: Span, message: string, severity: Diagnostic["severity"] = "error", path = ""): Diagnostic => ({
  ...diag(code, path, message, { severity }),
  location: here(span),
});

export async function lowerEgdl(ast: EgdlAst): Promise<LowerResult> {
  const spans = new Map<string, Span>();
  const diagnostics: Diagnostic[] = [];
  const h = ast.header.value as Record<string, any>;
  spans.set("", ast.openingSpan);
  for (const [pointer, span] of ast.header.spans) spans.set(pointer, span);

  const art: Record<string, any> = {
    format: EGF_FORMAT,
    formatVersion: h.formatVersion ?? DEFAULT_FORMAT_VERSION,
    kind: ast.kind === "graph" ? "snapshot" : "patch",
    profile: "knowledge",
    namespace: h.namespace,
    features: h.features ?? [],
    requires: h.requires ?? [],
    generator: h.generator,
  };
  for (const key of ["generatedAt", "extensions"]) if (h[key] !== undefined) art[key] = h[key];
  const nsSpan = ast.header.spans.get("/namespace") ?? ast.openingSpan;

  const stmts = (kind: Statement["kind"]) => ast.statements.filter((s) => s.kind === kind);

  if (ast.kind === "graph") {
    if (h.revision !== undefined) {
      art.revision = { namespace: h.namespace, ...h.revision };
      spans.set("/revision/namespace", nsSpan);
    }
    if (h.scope !== undefined) art.scope = h.scope;
    if (h.sourceMetadata !== undefined) art.sourceMetadata = h.sourceMetadata;

    const sources = await sourcesOf(stmts("source"), spans);
    art.sources = sources;

    const nodes = stmts("node").sort(byKey((s) => String(s.rec.value.id)));
    art.nodes = nodes.map((s, i) => {
      const { frontier: _frontier, ...rest } = s.rec.value;
      place(spans, s.rec, `/nodes/${i}`, (p) => p === "/frontier" || p.startsWith("/frontier/"));
      return rest;
    });
    const withFrontier = nodes.filter((s) => s.rec.value.frontier !== undefined).sort(byKey((s) => String(s.rec.value.id)));
    art.frontiers = withFrontier.map((s, j) => {
      for (const [pointer, span] of s.rec.spans) {
        if (pointer === "/frontier") spans.set(`/frontiers/${j}`, span);
        else if (pointer.startsWith("/frontier/")) spans.set(`/frontiers/${j}${pointer.slice("/frontier".length)}`, span);
      }
      spans.set(`/frontiers/${j}/nodeId`, s.rec.spans.get("/id") ?? s.span);
      return { nodeId: s.rec.value.id, ...(s.rec.value.frontier as object) };
    });

    const edges = stmts("edge").sort(byKey((s) => String(s.rec.value.id)));
    art.edges = edges.map((s, i) => {
      place(spans, s.rec, `/edges/${i}`);
      return s.rec.value;
    });
    const anchors = stmts("anchor").sort(byKey((s) => String(s.rec.value.id)));
    art.anchors = anchors.map((s, i) => {
      place(spans, s.rec, `/anchors/${i}`);
      return s.rec.value;
    });
    const boundary = stmts("boundary").sort(byKey((s) => String((s.rec.value.edge as any)?.id)));
    art.boundary = boundary.map((s, i) => {
      place(spans, s.rec, `/boundary/${i}`);
      return s.rec.value;
    });
  } else {
    if (h.base !== undefined) {
      art.base = { namespace: h.namespace, ...h.base };
      spans.set("/base/namespace", nsSpan);
    }
    art.sources = await sourcesOf(stmts("source"), spans);
    const ops = stmts("op");
    art.operations = ops.map((s, i) => {
      place(spans, s.rec, `/operations/${i}`);
      return s.rec.value;
    });
    diagnostics.push(...checkTempIds(ops));
  }

  try {
    const digest = await artifactDigest(art);
    art.contentDigest = digest;
    const digestSpan = ast.digest?.span ?? ast.openingSpan;
    spans.set("/contentDigest", digestSpan);
    let unedited: boolean | undefined;
    if (ast.digest) {
      unedited = ast.digest.value === digest;
      if (!unedited) diagnostics.push(at("DOCUMENT_EDITED", digestSpan, "the document differs from the export its digest line describes; the digest was recomputed", "info"));
    }
    return { artifact: art, sourceMap: new SourceMap(spans, new Map(((art.operations as Array<{ opId?: unknown }> | undefined) ?? []).flatMap((o, i) => (typeof o.opId === "string" ? [[o.opId, i] as [string, number]] : [])))), diagnostics, ...(unedited === undefined ? {} : { unedited }) };
  } catch (error) {
    if (error instanceof CanonicalError) {
      diagnostics.push(at("INVALID_UTF8", ast.openingSpan, `the document cannot be made canonical: ${error.message}`));
      return { sourceMap: new SourceMap(spans), diagnostics };
    }
    throw error;
  }
}

async function sourcesOf(statements: Statement[], spans: Map<string, Span>): Promise<any[]> {
  const sorted = statements.sort(byKey((s) => String(s.rec.value.id)));
  const out: any[] = [];
  for (const [i, s] of sorted.entries()) {
    const v = s.rec.value as Record<string, any>;
    if (v.contentHash === undefined && typeof v.content === "string") {
      v.contentHash = await contentHashOf(v.content);
      s.rec.spans.set("/contentHash", s.span);
    }
    place(spans, s.rec, `/sources/${i}`);
    out.push(v);
  }
  return out;
}

const REF_FIELDS: Record<string, string[]> = {
  add_edge: ["sourceId", "targetId"],
  update_node: ["nodeId"],
  merge_nodes: ["fromId", "intoId"],
  attach_source: ["nodeId"],
  set_frontier: ["nodeId"],
  clear_frontier: ["nodeId"],
  set_status: ["nodeId"],
};

/** `DUPLICATE_TEMP_ID` and `UNKNOWN_TEMP_ID` (spec §4.4); `DEPENDENCY_REQUIRED` stays with #16 `checkPatch`. */
function checkTempIds(ops: Statement[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const declared = new Map<string, Statement>();
  for (const [index, s] of ops.entries()) {
    const op = s.rec.value.op as Record<string, any> | undefined;
    const id = op?.kind === "add_node" ? op.nodeId : op?.kind === "add_edge" ? op.edgeId : undefined;
    if (typeof id !== "string" || !TEMP_WORD.test(id)) continue;
    if (declared.has(id)) {
      const pointer = op!.kind === "add_node" ? "/op/nodeId" : "/op/edgeId";
      out.push(at("DUPLICATE_TEMP_ID", s.rec.spans.get(pointer) ?? s.span, `temp ID ${id.slice(0, 40)} is declared twice`, "error", `/operations/${index}${pointer}`));
    } else declared.set(id, s);
  }
  for (const [index, s] of ops.entries()) {
    const op = s.rec.value.op as Record<string, any> | undefined;
    for (const field of REF_FIELDS[op?.kind as string] ?? []) {
      const ref = op?.[field];
      if (typeof ref === "string" && ref.startsWith("$") && TEMP_WORD.test(ref) && !declared.has(ref)) {
        out.push(at("UNKNOWN_TEMP_ID", s.rec.spans.get(`/op/${field}`) ?? s.span, `temp ID ${ref.slice(0, 40)} is not declared by any \`add\` operation`, "error", `/operations/${index}/op/${field}`));
      }
    }
  }
  return out;
}

export { Fail };
