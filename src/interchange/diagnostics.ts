/** Typed diagnostics shared by validation, import and the API (spec §9.3). */
export const DIAGNOSTIC_CODES = [
  "UNSUPPORTED_FORMAT",
  "UNSUPPORTED_VERSION",
  "UNSUPPORTED_REQUIRED_FEATURE",
  "UNKNOWN_FIELD",
  "SCHEMA_INVALID",
  "INVALID_ENUM",
  "INVALID_ID",
  "DUPLICATE_ID",
  "DUPLICATE_OP_ID",
  "UNKNOWN_REFERENCE",
  "ID_TYPE_CONFLICT",
  "ID_COLLISION",
  "DEPENDENCY_REQUIRED",
  "DEPENDENCY_CYCLE",
  "EXPECT_MISMATCH",
  "BASE_REVISION_UNKNOWN",
  "REFERENCE_REMOVED_SINCE_BASE",
  "ATTRIBUTION_NOT_ALLOWED",
  "CONFLICTING_CLAIM_ORIGIN",
  "INVALID_PATCH",
  "FORGED_APPROVAL",
  "DIGEST_MISMATCH",
  "HASH_MISMATCH",
  "HISTORY_MISMATCH",
  "SUMMARY_MISMATCH",
  "REVISION_CHAIN_BROKEN",
  "PROPOSAL_INCONSISTENT",
  "REFERENCE_CYCLE",
  "UNSAFE_PATH",
  "UNEXPECTED_ENTRY",
  "LIMIT_EXCEEDED",
  "INVALID_UTF8",
  "INVALID_JSON",
  "LOSSY_RESTORE_REFUSED",
  "WORKSPACE_NOT_EMPTY",
  "ALREADY_PENDING",
  "APPROVAL_NOT_TRANSFERRED",
  "UNRESOLVED_BOUNDARY",
  // Textual DSL (#17, spec-graph-dsl §4, §7)
  "DSL_SYNTAX",
  "DSL_LIMIT",
  "DSL_AMBIGUOUS",
  "DSL_EXPORT_TOO_LARGE",
  "INVALID_NULL",
  "INVALID_CREATED_ID",
  "DUPLICATE_TEMP_ID",
  "UNKNOWN_TEMP_ID",
  "DOCUMENT_EDITED",
  // Readable profile (#17, spec-graph-dsl §5.3)
  "READABLE_BASE_REQUIRED",
  "READABLE_EDIT_UNSUPPORTED",
  "READABLE_NEEDS_WORKSPACE",
  "TARGET_REMOVED_SINCE_BASE",
  "ID_CREATED_SINCE_BASE",
  "OPTION_NOT_APPLICABLE",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  /** JSON Pointer into the artifact, or "<entry path>#<line>/<pointer>" for archives. */
  path: string;
  opId?: string;
  entity?: { type: "node" | "edge" | "frontier" | "anchor" | "source" | "revision" | "proposal" | "operation"; id: string };
  /** Never echoes more than 120 characters of artifact content. */
  message: string;
  /** Position in the textual DSL document (#17); 1-based, `endColumn` exclusive. Absent for JSON artifacts. */
  location?: { line: number; column: number; endLine?: number; endColumn?: number };
  /** Machine-readable specifics (e.g. `{ id, changedInSeq, mergedInto }` of a removed reference). */
  details?: Record<string, unknown>;
  /** For `LIMIT_EXCEEDED`: which limit and its bound (spec §9.1 `{ limit, max }`). */
  limit?: { name: string; max: number };
}

export interface LossEntry {
  code: string;
  message: string;
  count?: number;
}

export const MAX_ECHO = 120;

/** A bounded excerpt of artifact content for messages. */
export function excerpt(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.length > MAX_ECHO ? `${text.slice(0, MAX_ECHO - 1)}…` : text;
}

export function jsonPointer(segments: ReadonlyArray<string | number | symbol>): string {
  return segments.map((s) => `/${String(s).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

export function diag(
  code: DiagnosticCode,
  path: string,
  message: string,
  extra: Partial<Pick<Diagnostic, "severity" | "opId" | "entity">> = {},
): Diagnostic {
  return { code, severity: extra.severity ?? "error", path, message, ...(extra.opId ? { opId: extra.opId } : {}), ...(extra.entity ? { entity: extra.entity } : {}) };
}

/** Caps a diagnostic list for responses (spec §9.3): at most `max`, with the true total. */
export function boundDiagnostics(diagnostics: Diagnostic[], max: number): { diagnostics: Diagnostic[]; truncated: boolean; total: number } {
  return { diagnostics: diagnostics.slice(0, max), truncated: diagnostics.length > max, total: diagnostics.length };
}

/** A `LIMIT_EXCEEDED` diagnostic that names the limit and its bound. */
export function limitDiag(path: string, message: string, name: string, max: number): Diagnostic {
  return { code: "LIMIT_EXCEEDED", severity: "error", path, message, limit: { name, max } };
}

/** The first error when every error is a limit failure (the response is then 413, not 422/200); otherwise null. */
export function pureLimitFailure(diagnostics: Diagnostic[]): Diagnostic | null {
  const errors = diagnostics.filter((d) => d.severity === "error");
  return errors.length > 0 && errors.every((d) => d.code === "LIMIT_EXCEEDED") ? errors[0]! : null;
}
