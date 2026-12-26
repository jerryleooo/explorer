import type { ClaimOrigin } from "../domain/types";
import type { GrantToolName, ToolName } from "./catalog";

export interface RevisionPin {
  seq: number;
  revisionId: string;
}

/** Who is calling the tool routes, as verified by the Access middleware (§3.1). */
export interface VerifiedCaller {
  kind: "user" | "service";
  principalId: string;
}

export interface WorkspaceAuthorizer {
  /** Fail closed: unknown principal → false. */
  canRead(principalId: string, workspaceId: string): Promise<boolean>;
}

export interface GrantLimits {
  maxCalls: number;
  maxResponseBytesTotal: number;
  maxCallMs: number;
  maxParallelCalls: number;
}

export interface ToolGrant {
  id: string;
  tokenHash: string;
  workspaceId: string;
  principalId: string;
  tools: GrantToolName[];
  revision: RevisionPin;
  runIssuer: "agentaab" | "local" | "capture";
  runId: string | null;
  appSlug: string | null;
  agentaabUserHash: string | null;
  clientRunId: string | null;
  bindProofHash: string | null;
  bindDeadlineAt: string | null;
  boundAt: string | null;
  audience: string;
  producingClaimOrigin: ClaimOrigin;
  turnSourceIds: string[];
  limits: GrantLimits;
  usage: { calls: number; responseBytes: number };
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** Set only on the hourly grants of a persistent capture connection (#110 slice C). */
  connectionId: string | null;
}

export interface GrantReceipt {
  grant_id: string;
  run_id: string;
  app_slug: string;
  runtime_user_hash: string;
  audience: "explorer-tools/v1";
  resource_scope_digest: string;
  revision: RevisionPin;
  allowed_tool_ids: ToolName[];
  expires_at: string;
}

export interface ReturnedRefs {
  nodes?: string[];
  edges?: string[];
  anchors?: string[];
  sources?: string[];
  evidence?: Array<{ nodeId: string; anchorId: string | null; sourceId: string; lineStart: number; lineEnd: number }>;
}

export type Transport = "rest" | "mcp";
