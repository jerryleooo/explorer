import { AUDIENCE, type ToolName } from "./catalog";
import type { MintedGrant } from "./grantStore";

export const BINDING_ID = "explorer_graph_read";
export const BINDING_SCHEMA_VERSION = "agentaab.run-tool-binding.v1";

export type BindingTransport = "mcp_streamable_http" | "rest_v1";

/** The exact `tool_source` string for a transport (§10.1): no trailing slash, query, hash or userinfo. */
export function toolSourceFor(origin: string, transport: BindingTransport): string {
  const base = new URL(origin).origin;
  return transport === "mcp_streamable_http" ? `${base}/mcp` : `${base}/api/v1/tools`;
}

/** The `RunToolBindingReleaseSlotV1` the capability Release declares for the one P0 slot (#1477 spec §2.3). */
export function releaseSlot(origin: string, transport: BindingTransport, tools: readonly ToolName[]) {
  return { binding_id: BINDING_ID, transport, tool_source: toolSourceFor(origin, transport), expected_audience: AUDIENCE, tools: tools.map((tool_id) => ({ tool_id, read_only: true, parallel_safe: true })) };
}

/**
 * The `tool_bindings` entry Explorer sends to agentaab for a freshly minted agentaab grant (§10.1). Explorer builds it
 * from the minted grant only. The bearer and the bind secret appear exactly once, here, for the one request that carries them.
 */
export function buildRunToolBinding(minted: MintedGrant, opts: { origin: string; transport: BindingTransport }) {
  const { grant } = minted;
  const base = new URL(opts.origin).origin;
  const common = {
    schema_version: BINDING_SCHEMA_VERSION,
    binding_id: BINDING_ID,
    audience: AUDIENCE,
    transport: opts.transport,
    tool_source: toolSourceFor(opts.origin, opts.transport),
    authorization: `Bearer ${minted.token}`,
    grant_id: grant.id,
    revocation_endpoint: `${base}/api/v1/grants/${grant.id}/revoke`,
    resource_scope_digest: minted.scopeDigest,
    revision: { seq: grant.revision.seq, revisionId: grant.revision.revisionId },
    expires_at: grant.expiresAt,
    allowed_tool_ids: grant.tools,
    limits: {
      max_calls: grant.limits.maxCalls,
      max_response_bytes_total: grant.limits.maxResponseBytesTotal,
      max_call_ms: grant.limits.maxCallMs,
      max_parallel_calls: grant.limits.maxParallelCalls,
    },
  };
  if (grant.runIssuer !== "agentaab") throw new Error("only agentaab grants are sent as run tool bindings");
  if (minted.bindSecret) {
    return { ...common, binding_proof: { mode: "explicit_bind_proof" as const, client_run_id: grant.clientRunId!, bind_secret: minted.bindSecret, bind_endpoint: `${base}/api/v1/grants/${grant.id}/bind` } };
  }
  return { ...common, binding_proof: { mode: "prebound_run_id" as const, verify_endpoint: `${base}/api/v1/grants/${grant.id}/verify` } };
}
