-- Agent-native capture (#42 P0): an uploaded Exploration Memory, its receipts and (S3) the device-flow requests.
-- Additive only; portable SQLite / D1 subset (plain tables, TEXT JSON, table-level UNIQUE, enums validated in code).
-- A capture never writes accepted knowledge: it feeds an ordinary #9 turn whose output is a #6 draft proposal (K1).
-- Grants and the call audit are #21's tables (agent_tool_grants, agent_tool_audit); no second grant system.
-- No down migration (D1 has none); the reverse is documented in docs/spec-agent-capture.md §10.

-- A pending, unapproved request from an agent for an upload grant. Created and consumed by the capture API (S3);
-- it carries approval state only and points at the grant minted at exchange.
CREATE TABLE capture_device_requests (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_kind TEXT NOT NULL,
  client_version TEXT,
  status TEXT NOT NULL,                     -- pending | approved | denied | expired | consumed
  workspace_id TEXT,                        -- set only by the human approval (K3)
  principal_id TEXT,
  approved_ttl_s INTEGER,
  approved_max_uploads INTEGER,
  grant_id TEXT,
  last_poll_at TEXT,
  cf_country TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_device_user_code ON capture_device_requests (user_code, status);

-- One distinct memory in a workspace, identified by its content digest.
CREATE TABLE captures (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  envelope_digest TEXT NOT NULL,
  dedupe_key TEXT,                          -- = envelope_digest while live; NULL once discarded (UNIQUE ignores NULLs)
  format TEXT NOT NULL,                     -- explorer-capture | explorer-capture-md
  title TEXT NOT NULL,
  status TEXT NOT NULL,                     -- received | processing | discarded (the rest is derived from the turn and proposal)
  source_id TEXT REFERENCES sources (id),
  turn_id TEXT,
  item_count INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  raw_envelope TEXT,                        -- NULL after discard or purge
  notes TEXT NOT NULL DEFAULT '[]',         -- validation notes shown with the proposal in Changes
  purge_after TEXT,
  purged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, dedupe_key)
);
CREATE INDEX idx_captures_workspace ON captures (workspace_id, created_at);

-- One upload request. Many receipts can point at one capture (a retry, or a second client sending the same content).
CREATE TABLE capture_receipts (
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES captures (id),
  workspace_id TEXT NOT NULL,
  grant_key TEXT NOT NULL,                  -- the minting grant id, or 'manual' for an Access-session upload
  client_capture_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  client TEXT NOT NULL,                     -- { name, kind, version, sessionRef } as declared (unverified)
  transfer TEXT NOT NULL DEFAULT '{}',      -- agent-asserted, never shown as verified
  limitations TEXT NOT NULL DEFAULT '[]',
  received_at TEXT NOT NULL,
  UNIQUE (workspace_id, grant_key, client_capture_id)
);
CREATE INDEX idx_receipts_capture ON capture_receipts (capture_id);

ALTER TABLE conversation_turns ADD COLUMN capture_id TEXT;   -- NULL for composer turns
