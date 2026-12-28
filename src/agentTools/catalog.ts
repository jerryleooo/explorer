import type { ToolError } from "./errors";

/** `explorer-tools/v1` (§5.1). Canonical names use underscores; the issue's dotted names are aliases. */
export const CATALOG_VERSION = "explorer-tools/v1";
export const AUDIENCE = "explorer-tools/v1" as const;

export const TOOL_NAMES = ["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence", "graph_validate_patch"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_ALIASES: Record<string, ToolName> = {
  "graph.search": "graph_search",
  "graph.get_nodes": "graph_get_nodes",
  "graph.get_neighborhood": "graph_get_neighborhood",
  "graph.get_evidence": "graph_get_evidence",
  "graph.validate_patch": "graph_validate_patch",
};

/** `null` = not a P0 tool (P1, write or unknown): callers answer `TOOL_NOT_AVAILABLE` and nothing is run. */
export function resolveToolName(name: string): ToolName | null {
  if ((TOOL_NAMES as readonly string[]).includes(name)) return name as ToolName;
  return TOOL_ALIASES[name] ?? null;
}

/** §5.3. Hard maxima are what agentaab clamps to and what Explorer enforces whatever agentaab sends. */
export const LIMIT_DEFAULTS = { maxCalls: 50, maxResponseBytesTotal: 2 * 1024 * 1024, maxCallMs: 2_000, maxParallelCalls: 1 } as const;
export const LIMIT_HARD = { maxCalls: 500, maxResponseBytesTotal: 10 * 1024 * 1024, maxCallMs: 10_000, maxParallelCalls: 8 } as const;
export const GRANT_TTL_DEFAULT_S = 15 * 60;
export const GRANT_TTL_MAX_S = 60 * 60;
export const BIND_WINDOW_S = 60;
export const BODY_LIMIT_READ = 16 * 1024;
export const BODY_LIMIT_VALIDATE = 256 * 1024;
export const BODY_LIMIT_GRANT_ROUTE = 2 * 1024;
export const RESPONSE_BYTES_PER_CALL = 64 * 1024;
export const RESPONSE_BYTES_PER_CALL_HARD = 256 * 1024;
export const AUDIT_RETENTION_DAYS = 30;
export const AUDIT_PURGE_PER_MINT = 500;
export const SLOT_LEASE_GRACE_MS = 5_000;

export type { ToolError };

/**
 * #42 amendment: the one side-effecting tool, `capture_upload`, and its own audience. It is not in `TOOL_NAMES`, so no read
 * route, catalog document or MCP listing ever offers it, and a grant holds either read tools or this tool, never both.
 */
export const CAPTURE_TOOL = "capture_upload" as const;
export const CAPTURE_AUDIENCE = "explorer-capture/v1" as const;
/** #110 slice C: the access grant of a persistent connection, accepted by the capture MCP endpoint only. */
export const CAPTURE_MCP_AUDIENCE = "explorer-capture-mcp/v1" as const;
export type GrantToolName = ToolName | typeof CAPTURE_TOOL;
export const isReadTool = (name: string): name is ToolName => (TOOL_NAMES as readonly string[]).includes(name);
export const CAPTURE_GRANT = {
  ttlDefaultS: 30 * 60,
  ttlMaxS: 60 * 60,
  maxCallsDefault: 5,
  maxCallsHard: 20,
  responseBytesPerCall: 64 * 1024,
  maxCallMs: 10_000,
} as const;
