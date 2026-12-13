import { z } from "zod";
import { AUDIENCE, LIMIT_DEFAULTS, type ToolName } from "./catalog";
import type { MintedGrant } from "./grantStore";
import { INPUT_SCHEMAS } from "./schemas";

export const BINDING_ID = "explorer_graph_read";
export const BINDING_SCHEMA_VERSION = "agentaab.run-tool-binding.v1";

export type BindingTransport = "mcp_streamable_http" | "rest_v1";

export interface ReleaseSlotLimits {
  max_calls?: number;
  max_response_bytes_total?: number;
  max_call_ms?: number;
  max_parallel_calls?: number;
}

export interface ReleaseSlotOptions {
  required?: boolean;
  edgeCredentialRef?: string;
  limits?: ReleaseSlotLimits;
}

/** The exact `tool_source` string for a transport (§10.1): no trailing slash, query, hash or userinfo. */
export function toolSourceFor(origin: string, transport: BindingTransport): string {
  const base = new URL(origin).origin;
  return transport === "mcp_streamable_http" ? `${base}/mcp` : `${base}/api/v1/tools`;
}

/** The `RunToolBindingReleaseSlotV1` the capability Release declares for the one P0 slot (#1477 spec §2.3, #1479). */
export function releaseSlot(origin: string, transport: BindingTransport, tools: readonly ToolName[], opts?: ReleaseSlotOptions) {
  return {
    binding_id: BINDING_ID,
    transport,
    tool_source: toolSourceFor(origin, transport),
    expected_audience: AUDIENCE,
    ...(opts?.required !== undefined ? { required: opts.required } : {}),
    ...(opts?.edgeCredentialRef !== undefined ? { edge_credential_ref: opts.edgeCredentialRef } : {}),
    allowed_tools: tools.map((tool_id) => ({
      tool_id,
      effect: "read_only" as const,
      parallel_safe: true as const,
      input_schema: z.toJSONSchema(INPUT_SCHEMAS[tool_id], { target: "draft-2020-12", io: "input" }),
    })),
    limits: {
      max_calls: opts?.limits?.max_calls ?? LIMIT_DEFAULTS.maxCalls,
      max_response_bytes_total: opts?.limits?.max_response_bytes_total ?? LIMIT_DEFAULTS.maxResponseBytesTotal,
      max_call_ms: opts?.limits?.max_call_ms ?? LIMIT_DEFAULTS.maxCallMs,
      max_parallel_calls: opts?.limits?.max_parallel_calls ?? LIMIT_DEFAULTS.maxParallelCalls,
    },
  };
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
