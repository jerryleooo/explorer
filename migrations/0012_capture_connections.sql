-- #110 slice C: persistent, upload-only capture connections over MCP (docs/spec-capture-persistent-connection.md §7).
-- Three new tables and one nullable column; nothing is backfilled. Access grants stay #21's table, marked by connection_id.
-- Codes and tokens are stored as SHA-256 only.
-- Reverse (documented, never run by tooling): DROP TABLE capture_connection_tokens; DROP TABLE capture_connections;
-- DROP TABLE capture_oauth_codes; DELETE FROM agent_tool_grants WHERE connection_id IS NOT NULL;
-- DROP INDEX idx_grants_connection; ALTER TABLE agent_tool_grants DROP COLUMN connection_id.
-- (This ends every connection, the safe direction.)

CREATE TABLE capture_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
  workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL, label TEXT NOT NULL,
  connection_id TEXT,                       -- set by the winning exchange; reuse revokes it
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE capture_connections (
  id TEXT PRIMARY KEY,                      -- con_…
  workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL,
  client_id TEXT NOT NULL, client_name TEXT NOT NULL, label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_refreshed_at TEXT NOT NULL, last_upload_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT, revoke_reason TEXT       -- owner | client | token_reuse | code_reuse | access_lost
);
CREATE INDEX idx_connections_workspace ON capture_connections (workspace_id, created_at);
CREATE TABLE capture_connection_tokens (
  token_hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES capture_connections (id),
  parent_hash TEXT,                         -- the refresh token this one replaced; NULL for the first
  grant_id TEXT NOT NULL,                   -- the access grant issued with it
  created_at TEXT NOT NULL,
  used_at TEXT,                             -- first exchanged
  seen_at TEXT,                             -- first time it or its access grant was presented (§5.4 rule 2)
  revoked_at TEXT                           -- an unseen successor that was replaced
);
CREATE INDEX idx_connection_tokens ON capture_connection_tokens (connection_id);
CREATE INDEX idx_connection_tokens_parent ON capture_connection_tokens (parent_hash);
CREATE INDEX idx_connection_tokens_grant ON capture_connection_tokens (grant_id);
ALTER TABLE agent_tool_grants ADD COLUMN connection_id TEXT;   -- NULL for every other grant
CREATE INDEX idx_grants_connection ON agent_tool_grants (connection_id) WHERE connection_id IS NOT NULL;
