/**
 * EGDL public library surface (spec-graph-dsl §5.1, §6.1). Pure: no I/O, shared by Worker, browser and CLI.
 *
 *   parseEgdl(text)  → statement AST + diagnostics
 *   lowerEgdl(ast)   → EGF JSON + source map
 *   printEgdl(json)  → deterministic text
 */
import { canonicalize, prettyCanonical } from "../canonical";
import { boundDiagnostics, type Diagnostic } from "../diagnostics";
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { validateArtifact, type ValidationResult } from "../validate";
import { lowerEgdl, type SourceMap } from "./lower";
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
  sourceMap?: SourceMap;
  diagnostics: Diagnostic[];
  unedited?: boolean;
  ast?: EgdlAst;
}

/** parse + lower. `artifact` is absent when the text did not parse. */
export async function compileEgdl(text: string, options: ParseOptions = {}): Promise<CompileResult> {
  const parsed = parseEgdl(text, options);
  if (!parsed.ast) return { diagnostics: parsed.diagnostics };
  const lowered = await lowerEgdl(parsed.ast);
  return {
    ...(lowered.artifact ? { artifact: lowered.artifact } : {}),
    sourceMap: lowered.sourceMap,
    diagnostics: [...parsed.diagnostics, ...lowered.diagnostics],
    ...(lowered.unedited === undefined ? {} : { unedited: lowered.unedited }),
    ast: parsed.ast,
  };
}

export interface EgdlValidation extends ValidationResult {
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
export async function validateEgdl(text: string, options: { limits?: InterchangeLimits } = {}): Promise<EgdlValidation> {
  const limits = options.limits ?? API_LIMITS;
  const compiled = await compileEgdl(text, { limits, dslLimits: dslLimitsFor(limits) });
  const dslErrors = compiled.diagnostics.some((d) => d.severity === "error");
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
  return { ...result, valid, diagnostics, lowered: compiled.artifact, sourceMap: map, ...(compiled.unedited === undefined ? {} : { unedited: compiled.unedited }) };
}

/** `egf fmt`: parse → lower → print in the document's own profile; comments stay with their statements (spec §4.7). */
export async function formatEgdl(text: string, options: { limits?: InterchangeLimits } = {}): Promise<{ text?: string; diagnostics: Diagnostic[] }> {
  const limits = options.limits ?? API_LIMITS;
  const compiled = await compileEgdl(text, { limits, dslLimits: dslLimitsFor(limits) });
  // semantic diagnostics (unknown temp IDs, …) do not stop formatting: only text that did not parse does
  if (!compiled.artifact || !compiled.ast) return { diagnostics: compiled.diagnostics };
  const printed = printEgdl(compiled.artifact, {
    profile: compiled.ast.profile,
    digest: compiled.ast.digest?.value ?? null,
    comments: compiled.ast.commentsByKey,
    limits: dslLimitsFor(limits),
  });
  return { text: printed, diagnostics: compiled.diagnostics };
}

/** `egf dsl to-json`: the canonical pretty JSON of the lowered artifact. */
export async function egdlToJson(text: string, options: { limits?: InterchangeLimits } = {}): Promise<{ json?: string; diagnostics: Diagnostic[] }> {
  const compiled = await compileEgdl(text, { limits: options.limits ?? API_LIMITS });
  if (!compiled.artifact || compiled.diagnostics.some((d) => d.severity === "error")) return { diagnostics: compiled.diagnostics };
  return { json: prettyCanonical(compiled.artifact), diagnostics: compiled.diagnostics };
}

export { boundDiagnostics };
