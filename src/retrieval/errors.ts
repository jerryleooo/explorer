export type RetrievalErrorCode =
  | "INVALID_QUERY"
  | "LIMIT_EXCEEDED"
  | "REVISION_NOT_FOUND"
  | "REVISION_MISMATCH"
  | "REVISION_NOT_GRANTED"
  | "REVISION_HISTORY_UNINITIALIZED"
  | "HISTORICAL_DELTA_TOO_LARGE"
  | "SEARCH_INDEX_UNAVAILABLE"
  | "CURSOR_INVALID"
  | "BUDGET_TOO_SMALL";

const STATUS: Record<RetrievalErrorCode, number> = {
  INVALID_QUERY: 400,
  LIMIT_EXCEEDED: 422,
  REVISION_NOT_FOUND: 404,
  REVISION_MISMATCH: 409,
  REVISION_NOT_GRANTED: 403,
  REVISION_HISTORY_UNINITIALIZED: 409,
  HISTORICAL_DELTA_TOO_LARGE: 422,
  SEARCH_INDEX_UNAVAILABLE: 503,
  CURSOR_INVALID: 400,
  BUDGET_TOO_SMALL: 422,
};

/** Error bodies carry IDs and numbers only, never content (§9). */
export class RetrievalError extends Error {
  readonly status: number;
  constructor(
    readonly code: RetrievalErrorCode,
    readonly details: Record<string, string | number | boolean | null> = {},
  ) {
    super(code);
    this.status = STATUS[code];
  }
}
