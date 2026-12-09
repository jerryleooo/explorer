-- Conversation-driven map ingestion (#9): the persistent thread beside the map, its turns, attempts,
-- messages, and the link from a turn proposal to every source occurrence it covers.
-- Additive only: seven tables, two indexes, two nullable proposal columns. Stays within the portable
-- SQLite / D1 subset (plain tables, TEXT JSON, table-level UNIQUE, enums validated in code).
-- There is no down migration (wrangler D1 has none); the reverse script lives in docs/spec-conversation-map-ingestion.md §13.3.

-- Persistent map-adjacent conversation. Turns are the unit of submission, idempotency and lifecycle.
CREATE TABLE conversation_threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE conversation_turns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES conversation_threads (id),
  seq INTEGER NOT NULL,                 -- dense per thread; allocated in-statement (INSERT … SELECT MAX(seq)+1) inside the admission batch
  client_turn_id TEXT NOT NULL,         -- client idempotency key (UUID)
  request_hash TEXT NOT NULL,           -- SHA-256 of the canonical payload; same key + different hash → 409 IDEMPOTENCY_KEY_REUSED
  intent TEXT NOT NULL,                 -- organize | ask
  mode TEXT NOT NULL,                   -- ai | structural (as requested; never silently switched)
  status TEXT NOT NULL,                 -- processing | completed | no_change | answered | failed | cancelled
  attempt INTEGER NOT NULL DEFAULT 1,
  focus TEXT NOT NULL DEFAULT '{}',     -- { nodeIds?: string[], domain?: string }
  include_drafts INTEGER NOT NULL DEFAULT 0,      -- ask only, explicit
  refines_proposal_id TEXT REFERENCES proposals (id),
  copied_from_turn_id TEXT REFERENCES conversation_turns (id), -- explicit structural conversion of a failed/cancelled AI turn
  refinement_snapshot TEXT,             -- P1 review seq/status, reviewable op IDs/statuses and source ID map
  base_revision_seq INTEGER,            -- accepted head the context was read at
  context_manifest TEXT NOT NULL DEFAULT '{}',    -- node/edge ids, truncation flags, budget used
  producer TEXT NOT NULL DEFAULT '{}',  -- capability id/version, model, traceId (no secrets)
  error TEXT,                           -- { code, message, retryable, chargedPossibly }
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (thread_id, seq),
  UNIQUE (workspace_id, client_turn_id)
);
CREATE INDEX idx_turns_thread ON conversation_turns (thread_id, seq);

-- One row per started attempt; PK collision makes concurrent retries of the same attempt fail atomically.
CREATE TABLE conversation_turn_attempts (
  turn_id TEXT NOT NULL REFERENCES conversation_turns (id),
  attempt INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (turn_id, attempt)
);

-- At most one processing attempt per thread. Inserted in admission/retry batches, deleted in the outcome batch.
CREATE TABLE conversation_thread_locks (
  thread_id TEXT PRIMARY KEY REFERENCES conversation_threads (id),
  turn_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  acquired_at TEXT NOT NULL
);

-- First terminal writer wins (complete vs cancel vs fail vs timeout); used as the atomic guard in outcome batches.
CREATE TABLE conversation_turn_outcomes (
  turn_id TEXT NOT NULL REFERENCES conversation_turns (id),
  attempt INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (turn_id, attempt)
);

CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES conversation_threads (id),
  turn_id TEXT NOT NULL REFERENCES conversation_turns (id),
  ord INTEGER NOT NULL,
  role TEXT NOT NULL,                   -- user | assistant | system
  kind TEXT NOT NULL,                   -- text | attachment | unsupported | summary | answer | no_change | error | commit | notice
  source_id TEXT REFERENCES sources (id),        -- user text/attachments of organize turns (content lives in sources)
  proposal_id TEXT REFERENCES proposals (id),
  revision_id TEXT REFERENCES graph_revisions (id),  -- commit markers
  body TEXT NOT NULL DEFAULT '',        -- ask-turn question, assistant text, notices
  payload TEXT NOT NULL DEFAULT '{}',   -- citations, answer segments, validation notes, unsupported item metadata
  created_at TEXT NOT NULL,
  UNIQUE (turn_id, ord)
);
CREATE INDEX idx_messages_thread ON conversation_messages (thread_id, created_at);

-- A turn proposal may cover several sources (text + attachments).
CREATE TABLE proposal_sources (
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  source_id TEXT NOT NULL REFERENCES sources (id),
  ord INTEGER NOT NULL,
  PRIMARY KEY (proposal_id, source_id)
);

ALTER TABLE proposals ADD COLUMN turn_id TEXT;                 -- NULL for /api/imports, explore-next, legacy
ALTER TABLE proposals ADD COLUMN supersedes_proposal_id TEXT;  -- draft version chain
