-- Versioned Graph Diff: graph-wide ordered revisions, change snapshots, typed patch operations,
-- additional evidence anchors, and per-workspace revision cursors.
-- Stays within the portable SQLite / D1 subset.

CREATE TABLE graph_revisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  parent_seq INTEGER,
  review_base_seq INTEGER,
  review_log_id TEXT,
  kind TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  proposal_id TEXT REFERENCES proposals (id),
  session_id TEXT,
  history_complete INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, seq)
);
CREATE INDEX idx_revisions_proposal ON graph_revisions (proposal_id);
CREATE INDEX idx_revisions_time ON graph_revisions (workspace_id, created_at, seq);

CREATE TABLE graph_revision_changes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES graph_revisions (id),
  seq INTEGER NOT NULL,
  ord INTEGER NOT NULL,
  op_id TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  change_kind TEXT NOT NULL,
  cause TEXT,
  before TEXT,
  after TEXT,
  UNIQUE (revision_id, ord),
  UNIQUE (revision_id, entity_type, entity_id)
);
CREATE INDEX idx_revision_changes_entity ON graph_revision_changes (workspace_id, entity_type, entity_id, seq);
CREATE INDEX idx_revision_changes_range ON graph_revision_changes (workspace_id, seq);

CREATE TABLE proposal_operations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  original_kind TEXT NOT NULL,
  original_payload TEXT NOT NULL,
  expect TEXT NOT NULL DEFAULT '{}',
  conflict TEXT,
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  committed_revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, ord)
);
CREATE INDEX idx_operations_proposal ON proposal_operations (proposal_id, status);

CREATE TABLE node_source_anchors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_id TEXT REFERENCES proposals (id),
  node_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources (id),
  line_start INTEGER,
  line_end INTEGER,
  quote TEXT,
  claim_origin TEXT NOT NULL DEFAULT 'unknown',
  claim_speaker TEXT,
  claim_evidence TEXT,
  revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_anchors_node ON node_source_anchors (workspace_id, node_id);

CREATE TABLE graph_cursors (
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  revision_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name)
);

ALTER TABLE proposals ADD COLUMN base_revision_seq INTEGER;
ALTER TABLE proposals ADD COLUMN input_base_revision_seq INTEGER;
ALTER TABLE proposals ADD COLUMN input_base_kind TEXT NOT NULL DEFAULT 'recorded';
ALTER TABLE proposals ADD COLUMN review_base_revision_seq INTEGER;
ALTER TABLE proposals ADD COLUMN input_patch_hash TEXT;
ALTER TABLE proposals ADD COLUMN input_kind TEXT NOT NULL DEFAULT 'import';

CREATE TABLE proposal_creation_requests (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  PRIMARY KEY (workspace_id, idempotency_key)
);

CREATE TABLE proposal_review_log (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  seq INTEGER NOT NULL,
  action TEXT NOT NULL,
  idempotency_key TEXT,
  request_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, seq),
  UNIQUE (workspace_id, idempotency_key)
);
ALTER TABLE sources ADD COLUMN content_hash TEXT;
ALTER TABLE session_events ADD COLUMN revision_id TEXT;
