import type { Context } from "hono";

/**
 * The JSON-RPC envelope of a stateless Streamable HTTP MCP endpoint with JSON answers (#21 §6.2), shared by `/mcp` and the
 * capture endpoint (#110 slice C §6.1). Authentication, authorization and the methods themselves belong to each route.
 */
export const MCP_PROTOCOL_LATEST = "2025-11-25";
export const MCP_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

export type Id = string | number | null;
export const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
export const rpcError = (id: Id, code: number, message: string, data?: { code: string }) => ({ jsonrpc: "2.0" as const, id, error: { code, message, ...(data ? { data } : {}) } });

/** A tool failure: one object in both `structuredContent` and `content[0].text` (#21 §6.2 place 3). */
export const errorResult = <T extends Record<string, unknown>>(body: T) => ({ content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body, isError: true as const });

export const rawJson = (c: Context, body: string) => c.body(body, 200, { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" });
export const json = (c: Context, body: unknown) => rawJson(c, JSON.stringify(body));

export interface Peeked {
  message: unknown;
  parseFailed: boolean;
  /** The method of a single message, for decisions taken before the envelope is validated. */
  method: unknown;
}

export function peekMessage(text: string): Peeked {
  let message: unknown;
  let parseFailed = false;
  try {
    message = JSON.parse(text);
  } catch {
    parseFailed = true;
  }
  const method = !parseFailed && typeof message === "object" && message !== null && !Array.isArray(message) ? (message as { method?: unknown }).method : undefined;
  return { message, parseFailed, method };
}

export interface RpcRequest {
  id: Id;
  /** `false` for a notification or a stray response: no result is owed. */
  hasId: boolean;
  method: string;
  params: unknown;
}

/** Validates the envelope and the protocol version header; every failure is an HTTP 200 JSON-RPC error. */
export function readEnvelope(c: Context, { message, parseFailed }: Peeked): RpcRequest | Response {
  if (parseFailed) return json(c, rpcError(null, -32700, "parse error", { code: "INVALID_ARGS" }));
  if (typeof message !== "object" || message === null || Array.isArray(message)) return json(c, rpcError(null, -32600, "invalid request", { code: "INVALID_ARGS" }));
  const req = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const hasId = req.id !== undefined;
  const id: Id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || (hasId && id === null)) return json(c, rpcError(id, -32600, "invalid request", { code: "INVALID_ARGS" }));
  const header = c.req.header("mcp-protocol-version");
  if (header !== undefined && !(MCP_PROTOCOLS as readonly string[]).includes(header)) return json(c, rpcError(id, -32602, "unsupported protocol version", { code: "INVALID_ARGS" }));
  return { id, hasId, method: req.method, params: req.params };
}

export function initializeResult(params: unknown, serverInfo: { name: string; version: string }, instructions: string) {
  const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  const protocolVersion = typeof asked === "string" && (MCP_PROTOCOLS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_LATEST;
  return { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo, instructions };
}

/** `tools/call` params, or `null` when they are not a tool name with an optional arguments object. */
export function toolCallParams(params: unknown): { name: string; args: Record<string, unknown> } | null {
  const p = params as { name?: unknown; arguments?: unknown } | undefined;
  if (typeof p !== "object" || p === null || typeof p.name !== "string") return null;
  if (p.arguments !== undefined && (typeof p.arguments !== "object" || p.arguments === null || Array.isArray(p.arguments))) return null;
  return { name: p.name, args: (p.arguments ?? {}) as Record<string, unknown> };
}
