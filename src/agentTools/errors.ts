/** `explorer-tools/v1` error codes, 1:1 with agentaab #1477 spec §2.5 (docs/spec-graph-tool-api-mcp.md §7.1). */
export const TOOL_ERROR_STATUS = {
  AGENT_API_DISABLED: 503,
  AUTH_NOT_CONFIGURED: 503,
  TOKEN_MISSING: 401,
  TOKEN_INVALID: 401,
  TOKEN_LOCATION_INVALID: 401,
  GRANT_EXPIRED: 401,
  GRANT_REVOKED: 401,
  GRANT_NOT_BOUND: 403,
  GRANT_RUN_MISMATCH: 403,
  GRANT_PRINCIPAL_MISMATCH: 403,
  GRANT_BINDING_PROOF_INVALID: 403,
  GRANT_BINDING_EXPIRED: 403,
  GRANT_ALREADY_BOUND: 409,
  WORKSPACE_FORBIDDEN: 403,
  TOOL_NOT_GRANTED: 403,
  REVISION_NOT_GRANTED: 403,
  REVISION_MISMATCH: 409,
  REVISION_UNAVAILABLE: 410,
  GRANT_BUDGET_EXHAUSTED: 429,
  INVALID_ARGS: 400,
  CURSOR_INVALID: 400,
  LIMIT_EXCEEDED: 422,
  INPUT_TOO_LARGE: 413,
  RESULT_TOO_LARGE: 422,
  TOOL_NOT_AVAILABLE: 404,
  PARALLEL_LIMIT: 503,
  SEARCH_INDEX_UNAVAILABLE: 503,
  CALL_TIMEOUT: 504,
} as const;

export type ToolErrorCode = keyof typeof TOOL_ERROR_STATUS;

export const TOOL_ERROR_CODES = Object.keys(TOOL_ERROR_STATUS) as ToolErrorCode[];

/** The body of every error, in every place it can appear (REST body, MCP `structuredContent` and its text twin). */
export interface ToolErrorBody {
  error: string;
  code: ToolErrorCode;
  retryAfterSeconds?: number;
}

/** Messages carry IDs and field names only: never a token, graph text or whether a grant exists beyond the code. */
export class ToolError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(
    readonly code: ToolErrorCode,
    message?: string,
    opts: { retryAfterSeconds?: number } = {},
  ) {
    super(message ?? code);
    this.status = TOOL_ERROR_STATUS[code];
    if (opts.retryAfterSeconds !== undefined) this.retryAfterSeconds = opts.retryAfterSeconds;
  }

  get body(): ToolErrorBody {
    return { error: this.message, code: this.code, ...(this.retryAfterSeconds !== undefined ? { retryAfterSeconds: this.retryAfterSeconds } : {}) };
  }
}

/** Errors that must carry `WWW-Authenticate: Bearer error="invalid_token"` (§4.4). */
export const BEARER_CHALLENGE_CODES: ReadonlySet<ToolErrorCode> = new Set<ToolErrorCode>(["TOKEN_MISSING", "TOKEN_INVALID", "TOKEN_LOCATION_INVALID", "GRANT_EXPIRED", "GRANT_REVOKED"]);
