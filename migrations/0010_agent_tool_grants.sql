-- #21 Graph Tool API & MCP: run-scoped tool grants and a metadata-only call audit.
-- Purely additive: no existing table is altered and nothing is backfilled. Older code ignores both tables.
-- Rollback (documented, never run by tooling): DROP TABLE agent_tool_audit; DROP TABLE agent_tool_grants;
-- (dropping them revokes every outstanding grant, the safe direction).

CREATE TABLE agent_tool_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 of the bearer token; the token itself is never stored
  workspace_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  tools TEXT NOT NULL,                 -- JSON array of tool names
  revision_seq INTEGER NOT NULL,
  revision_id TEXT NOT NULL,
  run_issuer TEXT NOT NULL,            -- agentaab | local
  run_id TEXT,                         -- agentaab: set at mint (prebound) or by bind; tool routes reject NULL (§4.3)
  app_slug TEXT,                       -- agentaab: capability Explorer starts; checked at bind/verify
  agentaab_user_hash TEXT,             -- agentaab: required; sha256Hex(app_slug:agentaabEndUserId(principal)) (§4.2)
  client_run_id TEXT,                  -- explicit_bind_proof only
  bind_proof_hash TEXT,                -- SHA-256 of the one-time bind secret; NULL after bind
  bind_deadline_at TEXT,               -- <= created_at + 60 s
  bound_at TEXT,
  audience TEXT NOT NULL,
  producing_claim_origin TEXT NOT NULL DEFAULT 'ai',   -- §5.5; never from a request
  turn_source_ids TEXT NOT NULL DEFAULT '[]',          -- §5.5; JSON array, ≤ 20
  max_calls INTEGER NOT NULL,
  max_response_bytes INTEGER NOT NULL,
  max_call_ms INTEGER NOT NULL,
  max_parallel_calls INTEGER NOT NULL DEFAULT 1,
  calls_used INTEGER NOT NULL DEFAULT 0,
  response_bytes_used INTEGER NOT NULL DEFAULT 0,
  last_admit_id TEXT,                  -- audit/slot ID of the last admitted call (§7.2 marker; no counter to leak)
  last_settle_id TEXT,                 -- audit/slot ID of the last call whose bytes were charged (§7.2)
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_grants_workspace ON agent_tool_grants (workspace_id, principal_id, created_at);
CREATE INDEX idx_grants_run ON agent_tool_grants (run_issuer, run_id);

CREATE TABLE agent_tool_audit (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  run_id TEXT,
  tool_call_id TEXT,
  caller_kind TEXT NOT NULL,           -- user | service
  caller_id TEXT NOT NULL,             -- Jerry's identity or the service client ID (never a secret)
  transport TEXT NOT NULL,             -- rest | mcp
  tool TEXT NOT NULL,                  -- tool name, or grant.bind / grant.verify / grant.revoke
  args_digest TEXT NOT NULL,
  revision_seq INTEGER,
  status TEXT NOT NULL,                -- running (a call slot, §7.2) | ok | error code
  result_count INTEGER,
  returned_refs TEXT NOT NULL DEFAULT '{}',   -- JSON IDs and evidence line ranges only (§8); no text
  response_bytes INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  lease_until TEXT,                    -- call slots only: admitted_at + max_call_ms + 5 s
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tool_audit_grant ON agent_tool_audit (grant_id, created_at);
CREATE INDEX idx_tool_audit_time ON agent_tool_audit (workspace_id, created_at);
CREATE INDEX idx_tool_audit_running ON agent_tool_audit (grant_id, lease_until) WHERE status = 'running';
