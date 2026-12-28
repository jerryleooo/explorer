/**
 * EGDL public library surface (spec-graph-dsl §5.1, §6.1). Pure: no I/O, shared by Worker, browser and CLI.
 *
 *   parseEgdl(text)  → statement AST + diagnostics
 *   lowerEgdl(ast)   → EGF JSON + source map
 *   printEgdl(json)  → deterministic text
 */
import { canonicalize, prettyCanonical } from "../canonical";
import { boundDiagnostics, diag, type Diagnostic, type LossEntry } from "../diagnostics";
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { validateArtifact, type ValidationResult } from "../validate";
import { lowerEgdl, type SourceMap } from "./lower";
import { compileReadable, type ReadableContext, type ReadableResult } from "./readable";
import { parseEgdl, type EgdlAst, type ParseOptions } from "./parser";
import { printEgdl, type PrintOptions } from "./print";
import { dslLimitsFor } from "./limits";

export { parseEgdl, lowerEgdl, printEgdl };
export type { EgdlAst, ParseOptions, PrintOptions, SourceMap };
export { PrintError } from "./print";
export { GRAMMAR_VERSION } from "./keywords";
export { DSL_API_LIMITS, DSL_CLI_LIMITS, dslLimitsFor, type DslLimits } from "./limits";
export type { Span } from "./lexer";

export interface CompileResult {
  artifact?: Record<string, unknown>;
  /** Readable graph documents: the print-shaped view (there is no artifact until `compileReadable` sees a baseline). */
  view?: Record<string, unknown>;
  sourceMap?: SourceMap;
  diagnostics: Diagnostic[];
  lossReport?: LossEntry[];
  unedited?: boolean;
  ast?: EgdlAst;
}

export interface CompileOptions extends ParseOptions {
  /** Where a readable patch's new sources get their `createdAt` from (only asked when the document has sources). */
  stamp?: () => Promise<string | undefined>;
}

/** parse + lower. `artifact` is absent when the text did not parse. */
export async function compileEgdl(text: string, options: CompileOptions = {}): Promise<CompileResult> {
  const parsed = parseEgdl(text, options);
  if (!parsed.ast) return { diagnostics: parsed.diagnostics };
  const needsStamp = parsed.ast.profile === "readable" && parsed.ast.kind === "patch" && parsed.ast.statements.some((s) => s.kind === "source");
  const stamp = needsStamp ? await options.stamp?.() : undefined;
  const lowered = await lowerEgdl(parsed.ast, stamp ? { stamp } : {});
  return {
    ...(lowered.artifact ? { artifact: lowered.artifact } : {}),
    ...(lowered.view ? { view: lowered.view } : {}),
    sourceMap: lowered.sourceMap,
    ...(lowered.lossReport?.length ? { lossReport: lowered.lossReport } : {}),
    diagnostics: [...parsed.diagnostics, ...lowered.diagnostics],
    ...(lowered.unedited === undefined ? {} : { unedited: lowered.unedited }),
    ast: parsed.ast,
  };
}

export interface EgdlValidation extends ValidationResult {
  /** Readable graph documents: the revision the compiled Patch was written against and how it was found. */
  compiledAgainst?: ReadableResult["compiledAgainst"];
  /** The lowered EGF object, present whenever lowering succeeded (valid or not). */
  lowered?: Record<string, unknown>;
  sourceMap?: SourceMap;
  unedited?: boolean;
}

/** Maps #16 diagnostics (JSON Pointer `path`) back onto the DSL text. */
export function locate(diagnostics: Diagnostic[], map: SourceMap): Diagnostic[] {
  return diagnostics.map((d) => {
    if (d.location) return d;
    const span = (d.path === "" && d.opId ? map.opSpan(d.opId) : undefined) ?? map.lookup(d.path);
    return span ? { ...d, location: { line: span.line, column: span.column, endLine: span.endLine, endColumn: span.endColumn } } : d;
  });
}

/** Syntax + lowering + full #16 validation. Writes nothing (D2). Diagnostics carry `location`. */
/** The baseline for readable graph documents: given up front, or fetched only when the document turns out to need it. */
export type ReadableProvider = ReadableContext | null | ((phase?: "check" | "commit") => Promise<ReadableContext | null>);
const resolveProvider = async (p: ReadableProvider | undefined, phase: "check" | "commit" = "check"): Promise<ReadableContext | null> => (typeof p === "function" ? p(phase) : (p ?? null));

export async function validateEgdl(text: string, options: { limits?: InterchangeLimits; readable?: ReadableProvider } = {}): Promise<EgdlValidation> {
  const limits = options.limits ?? API_LIMITS;
  const compiled = await compileEgdl(text, { limits, dslLimits: dslLimitsFor(limits), stamp: async () => (await resolveProvider(options.readable))?.head.createdAt });
  const dslErrors = compiled.diagnostics.some((d) => d.severity === "error");
  if (compiled.ast?.profile === "readable" && compiled.ast.kind === "graph" && !dslErrors) {
    // A readable graph is an edit against a baseline: without a workspace there is nothing to compile it against.
    const readableCtx = await resolveProvider(options.readable);
    if (!readableCtx) {
      const note = { ...diag("READABLE_NEEDS_WORKSPACE", "", "a readable graph document is compiled against a workspace revision; the syntax is valid — preview it against a workspace to see what it would propose", { severity: "info" }), location: { line: 1, column: 1 } };
      return { valid: true, kind: null, formatVersion: null, counts: {}, diagnostics: [...compiled.diagnostics, note], lossReport: [], sourceMap: compiled.sourceMap! };
    }
    const r = await compileReadable(compiled.ast, readableCtx);
    const diagnostics = [...compiled.diagnostics, ...r.diagnostics];
    if (!r.patch || r.diagnostics.some((d) => d.severity === "error")) {
      return { valid: false, kind: null, formatVersion: null, counts: {}, diagnostics, lossReport: r.lossReport, sourceMap: r.sourceMap, compiledAgainst: r.compiledAgainst };
    }
    const result = await validateArtifact(new TextEncoder().encode(canonicalize(r.patch)), { limits });
    const located = locate([...diagnostics, ...result.diagnostics], r.sourceMap);
    return { ...result, valid: !located.some((d) => d.severity === "error"), diagnostics: located, lossReport: [...r.lossReport, ...result.lossReport], lowered: r.patch, sourceMap: r.sourceMap, compiledAgainst: r.compiledAgainst };
  }
  if (!compiled.artifact || dslErrors) {
    return { valid: false, kind: null, formatVersion: null, counts: {}, diagnostics: compiled.diagnostics, lossReport: [], ...(compiled.artifact ? { lowered: compiled.artifact } : {}), ...(compiled.sourceMap ? { sourceMap: compiled.sourceMap } : {}) };
  }
  // Validate the same canonical bytes an import would send, so the EGF size and depth limits apply on every path.
  const result = await validateArtifact(new TextEncoder().encode(canonicalize(compiled.artifact)), { limits });
  const map = compiled.sourceMap!;
  // #16 reports the same temp-ID mistakes by JSON Pointer; the DSL already said it with a better name
  const dslPaths = compiled.diagnostics.filter((d) => d.code === "DUPLICATE_TEMP_ID" || d.code === "UNKNOWN_TEMP_ID").map((d) => d.path);
  const theirs = result.diagnostics.filter((d) => !dslPaths.some((p) => p !== "" && (p === d.path || p.startsWith(`${d.path}/`)) && (d.code === "DUPLICATE_ID" || d.code === "UNKNOWN_REFERENCE")));
  const diagnostics = locate([...compiled.diagnostics, ...theirs], map);
  const valid = !diagnostics.some((d) => d.severity === "error");
  return { ...result, valid, diagnostics, lossReport: [...(compiled.lossReport ?? []), ...result.lossReport], lowered: compiled.artifact, sourceMap: map, ...(compiled.unedited === undefined ? {} : { unedited: compiled.unedited }) };
}

export interface ImportCompile {
  artifact?: Record<string, unknown>;
  sourceMap?: SourceMap;
  diagnostics: Diagnostic[];
  lossReport: ReadableResult["lossReport"];
  compiledAgainst?: ReadableResult["compiledAgainst"];
  /** What the commit phase planned for the workspace (opaque here): hand it to the importer so it writes exactly that. */
  initialization?: unknown;
  /** The artifact the check phase compiled, when the commit phase compiled another: the identity of what was reviewed. */
  reviewedArtifact?: Record<string, unknown>;
}

/** What an import sends to #16: the artifact a document denotes (a readable graph document compiles to a Patch). */
export async function compileEgdlForImport(
  text: string,
  options: {
    limits?: InterchangeLimits;
    readable?: ReadableProvider;
  } = {},
): Promise<ImportCompile> {
  // The `check` phase compiles against what the workspace has (a stand-in for what it lacks); that artifact is what the author
  // reviewed. A document it accepted is compiled again in the `commit` phase against the initialization the import will write
  // (the real namespace and baseline), which `ImportCompile.initialization` carries. Neither phase writes anything.
  const first = await compileForImport(text, options, "check");
  if (!first.provisional || !first.artifact || first.diagnostics.some((d) => d.severity === "error")) {
    const { provisional: _p, ...rest } = first;
    return rest;
  }
  // #16 validation of the provisional artifact: whatever it rejects must be rejected before the workspace is initialized
  const checked = await validateArtifact(new TextEncoder().encode(canonicalize(first.artifact)), { limits: options.limits ?? API_LIMITS });
  if (checked.diagnostics.some((d) => d.severity === "error")) {
    const { provisional: _p, ...rest } = first;
    return { ...rest, diagnostics: [...rest.diagnostics, ...(rest.sourceMap ? locate(checked.diagnostics, rest.sourceMap) : checked.diagnostics)] };
  }
  const { provisional: _q, ...second } = await compileForImport(text, options, "commit");
  return { ...second, reviewedArtifact: first.artifact };
}

async function compileForImport(text: string, options: { limits?: InterchangeLimits; readable?: ReadableProvider }, phase: "check" | "commit"): Promise<ImportCompile & { provisional?: boolean }> {
  const limits = options.limits ?? API_LIMITS;
  let provisional = false;
  let initialization: unknown;
  const resolve = async () => {
    const ctx = await resolveProvider(options.readable, phase);
    if (ctx?.provisional) provisional = true;
    initialization = ctx?.initialization;
    return ctx;
  };
  // a patch's source timestamp is the head's, or the epoch before there is one: it never needs the workspace to be created
  const compiled = await compileEgdl(text, { limits, dslLimits: dslLimitsFor(limits), stamp: async () => (await resolveProvider(options.readable, "check"))?.head.createdAt });
  const failed = compiled.diagnostics.some((d) => d.severity === "error");
  if (compiled.ast?.profile === "readable" && compiled.ast.kind === "graph" && !failed) {
    const ctx = await resolve();
    if (!ctx) {
      const note = { ...diag("READABLE_NEEDS_WORKSPACE", "", "a readable graph document is compiled against a workspace revision and cannot be imported without one", { severity: "error" }), location: { line: 1, column: 1 } };
      return { diagnostics: [...compiled.diagnostics, note], lossReport: [] };
    }
    const r = await compileReadable(compiled.ast, ctx);
    return { ...(r.patch ? { artifact: r.patch } : {}), sourceMap: r.sourceMap, diagnostics: [...compiled.diagnostics, ...r.diagnostics], lossReport: r.lossReport, compiledAgainst: r.compiledAgainst, provisional, ...(initialization !== undefined ? { initialization } : {}) };
  }
  return { ...(compiled.artifact ? { artifact: compiled.artifact } : {}), ...(compiled.sourceMap ? { sourceMap: compiled.sourceMap } : {}), diagnostics: compiled.diagnostics, lossReport: compiled.lossReport ?? [], provisional };
}

/** `egf fmt`: parse → lower → print in the document's own profile; comments stay with their statements (spec §4.7). */
export async function formatEgdl(text: string, options: { limits?: InterchangeLimits } = {}): Promise<{ text?: string; diagnostics: Diagnostic[] }> {
  const limits = options.limits ?? API_LIMITS;
  const compiled = await compileEgdl(text, { limits, dslLimits: dslLimitsFor(limits) });
  // semantic diagnostics (unknown temp IDs, …) do not stop formatting: only text that did not parse does
  const printable = compiled.view ?? compiled.artifact;
  if (!printable || !compiled.ast) return { diagnostics: compiled.diagnostics };
  const printed = printEgdl(printable, {
    profile: compiled.ast.profile,
    digest: compiled.ast.digest?.value ?? null,
    ...(compiled.ast.header.value.submitter ? { submitter: compiled.ast.header.value.submitter as { kind: string; name: string } } : {}),
    comments: compiled.ast.commentsByKey,
    ...(compiled.ast.profile === "readable" ? { keepEmpty: true } : {}),
    limits: dslLimitsFor(limits),
  });
  return { text: printed, diagnostics: compiled.diagnostics };
}

/** `egf dsl to-json`: the canonical pretty JSON of the lowered artifact. */
export async function egdlToJson(text: string, options: { limits?: InterchangeLimits } = {}): Promise<{ json?: string; diagnostics: Diagnostic[] }> {
  const compiled = await compileEgdl(text, { limits: options.limits ?? API_LIMITS });
  if (compiled.ast?.profile === "readable" && compiled.ast.kind === "graph" && !compiled.diagnostics.some((d) => d.severity === "error")) {
    const note = { ...diag("READABLE_NEEDS_WORKSPACE", "", "a readable graph document has no JSON form of its own: it is compiled against a workspace revision into a Patch (use `egf import --dry-run --db …`)", { severity: "error" }), location: { line: 1, column: 1 } };
    return { diagnostics: [...compiled.diagnostics, note] };
  }
  if (!compiled.artifact || compiled.diagnostics.some((d) => d.severity === "error")) return { diagnostics: compiled.diagnostics };
  return { json: prettyCanonical(compiled.artifact), diagnostics: compiled.diagnostics };
}

export { boundDiagnostics };
