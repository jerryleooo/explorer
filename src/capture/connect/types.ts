/** Plain types and constants of the persistent capture connection (#110 slice C); the web app imports these without server code. */
export const CONNECT = {
  scope: "capture:upload",
  codeTtlS: 5 * 60,
  accessTtlS: 60 * 60,
  idleDays: 30,
  /** §5.4 rule 1. */
  reuseWindowMs: 60_000,
  liveMax: 10,
  labelMax: 60,
  redirectUrisMax: 5,
  clientIdMax: 1024,
  redirectUriMax: 512,
  stateMax: 2048,
  endedVisibleDays: 30,
} as const;

/** New receipts per connection in a rolling window (§6.4, CJ3). */
export const CONNECT_UPLOADS = [
  { windowMs: 60 * 60_000, max: 10 },
  { windowMs: 24 * 60 * 60_000, max: 40 },
] as const;

export const ISSUER_PATH = "/capture-api/v1/oauth";
export const RESOURCE_PATH = "/capture-api/v1/mcp";
export const AUTHORIZE_PATH = "/connect/authorize";
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${RESOURCE_PATH}`;
export const AUTHORIZATION_SERVER_METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;

export type RevokeReason = "owner" | "client" | "token_reuse" | "code_reuse" | "access_lost";

/** The authorize request as it arrived on `/connect/authorize`; every value is untrusted. */
export interface AuthorizeParams {
  client_id?: unknown;
  redirect_uri?: unknown;
  response_type?: unknown;
  state?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  resource?: unknown;
  scope?: unknown;
}

/** A later authorize error: the page sends the browser to `redirectTo` (§5.1). */
export interface AuthorizeErrorResult {
  status: "error";
  error: "invalid_request" | "unsupported_response_type" | "invalid_target";
  redirectTo: string;
}

export interface ConnectPreview {
  status: "ready";
  client: { name: string; verified: false };
  redirectUri: string;
  workspaceId: string;
  scope: typeof CONNECT.scope;
  defaultLabel: string;
  liveConnections: number;
  maxConnections: number;
}

export interface ConnectionSummary {
  id: string;
  label: string;
  /** Self-reported by the tool, never verified. */
  clientName: string;
  createdAt: string;
  lastConnectedAt: string;
  lastUploadAt: string | null;
  uploadsLast24h: number;
  expiresAt: string;
  state: "active" | "expired" | "revoked";
  revokeReason: RevokeReason | null;
  endedAt: string | null;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: typeof CONNECT.scope;
}
