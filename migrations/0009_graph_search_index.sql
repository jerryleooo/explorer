-- Graph-aware context retrieval (#20): derived, rebuildable lexical index over accepted node text and
-- anchor quotes, bounded-traversal partial indexes and a source line-offset index.
-- Additive only and idempotent (IF NOT EXISTS). Nothing here is authoritative; the index is filled by code.

CREATE TABLE IF NOT EXISTS graph_search_terms (
  workspace_id TEXT NOT NULL,
  term TEXT NOT NULL,
  node_id TEXT NOT NULL,              -- owning node
  entity_type TEXT NOT NULL,          -- node | provenance | anchor
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,                -- title | body | domain | stop_note | quote
  tfw INTEGER NOT NULL,               -- term-frequency weight; score = fieldWeight(purpose, field) * tfw
  w INTEGER NOT NULL,                 -- baseFieldWeight(field) * tfw; orders capped posting reads only
  PRIMARY KEY (workspace_id, term, entity_type, entity_id, field)
);
CREATE INDEX IF NOT EXISTS idx_search_terms_rank ON graph_search_terms (workspace_id, term, w DESC, node_id);
CREATE INDEX IF NOT EXISTS idx_search_terms_node ON graph_search_terms (workspace_id, node_id);

CREATE TABLE IF NOT EXISTS graph_search_index_state (
  workspace_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,               -- building | ready
  indexed_through_seq INTEGER,
  tokenizer_version TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  build_target_seq INTEGER,           -- fixed head of a rebuild / catch-up in progress
  build_cursor TEXT,                  -- last node ID finished by the build; NULL when idle
  build_range_end TEXT,               -- end of the node range being cleaned/written; NULL with a phase set = the tail
  build_phase TEXT,                   -- plan | clean | write; NULL when idle
  build_cursor_part TEXT,             -- JSON [node_id, rowsWritten] within the current range
  lease_owner TEXT,
  lease_expires_at TEXT,
  updated_at TEXT NOT NULL
);

-- Fence: a batch that inserts ok = 0 fails as a whole (lease lost). Rows are deleted in the same batch.
CREATE TABLE IF NOT EXISTS graph_search_index_fence (ok INTEGER NOT NULL CHECK (ok = 1));

-- Bounded traversal, induced edges by exact endpoints and anchor discovery.
-- Partial indexes: the accepted predicate is the index WHERE, so rows examined = rows returned.
CREATE INDEX IF NOT EXISTS idx_edges_acc_src_type ON edges (workspace_id, source_node_id, type, id) WHERE proposal_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_acc_tgt_type ON edges (workspace_id, target_node_id, type, id) WHERE proposal_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_acc_pair ON edges (workspace_id, source_node_id, target_node_id, type, id) WHERE proposal_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_anchors_acc_node ON node_source_anchors (workspace_id, node_id, id) WHERE proposal_id IS NULL;

-- Derived line offsets for two-round evidence reads. Sources are immutable, so rows never change.
CREATE TABLE IF NOT EXISTS graph_source_lines (
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  block INTEGER NOT NULL,             -- floor((line - 1) / 128); terminal row: block = ceil(lineCount / 128)
  byte_offset INTEGER NOT NULL,       -- 1-based UTF-8 byte position of the block's first line; terminal: byteLength + 1
  PRIMARY KEY (workspace_id, source_id, block)
);

-- Source metadata at a revision (§7.3): one seek per cited source. `source_metadata_changes` is created by 0006
-- (attribution corrections, #3 S3), so this index is part of the migration.
CREATE INDEX IF NOT EXISTS idx_source_meta_head ON source_metadata_changes (workspace_id, source_id, head_at_write, seq);
