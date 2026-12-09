-- Slice S3 of #3: auditable attribution correction and source details (docs/spec-attribution-completion.md §5.1).
-- Additive and defaulted only, so it stays inside the SQLite / D1 common subset.
ALTER TABLE sources ADD COLUMN author TEXT;
ALTER TABLE sources ADD COLUMN publisher TEXT;
ALTER TABLE sources ADD COLUMN original_url TEXT;
ALTER TABLE sources ADD COLUMN published_at TEXT;

-- How a node's claim attribution was determined; decides what a source reclassification may re-derive.
ALTER TABLE nodes ADD COLUMN claim_basis TEXT NOT NULL DEFAULT 'legacy';
-- Only provably structural (HeuristicExtractor) rows become 'source'; everything else stays 'legacy'.
UPDATE nodes SET claim_basis = 'source'
  WHERE json_extract(provenance, '$.generationType') = 'import'
    AND json_extract(provenance, '$.sourceId') IS NOT NULL
    AND authorship = 'human'
    -- The structural importer is the only writer that stamps this capability. Typed patches stamp 'typed-patch' and may
    -- carry the same generationType and evidence, so they stay legacy. Rows older than capability stamps have none.
    AND COALESCE(json_extract(provenance, '$.capabilityId'), 'structural-import') = 'structural-import'
    AND COALESCE(json_extract(provenance, '$.mergedCount'), 0) = 0
    AND (claim_evidence IN ('Inherited from personal source', 'Inherited from external source',
                            'Quoted line in external source', 'Unattributed blockquote')
         OR (claim_origin = 'unknown' AND claim_evidence IS NULL));
UPDATE nodes SET claim_basis = 'merge' WHERE COALESCE(json_extract(provenance, '$.mergedCount'), 0) > 0;

-- Source metadata audit trail and per-source compare-and-swap slot.
ALTER TABLE sources ADD COLUMN metadata_seq INTEGER NOT NULL DEFAULT 0;
CREATE TABLE source_metadata_changes (
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources (id),
  seq INTEGER NOT NULL,                -- = sources.metadata_seq read + 1; unique slot aborts a lost race
  before TEXT NOT NULL,                -- JSON {origin, author, publisher, originalUrl, publishedAt}
  after TEXT NOT NULL,
  reason TEXT,
  graph_revision_seq INTEGER,          -- the #6 manual revision written in the same batch, if any
  head_at_write INTEGER NOT NULL,      -- #6 head read before this batch (for snapshot-at-revision reads)
  head_asserted INTEGER NOT NULL,      -- atomic head barrier: the insert supplies NULL (and fails) if head moved
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, source_id, seq)
);
