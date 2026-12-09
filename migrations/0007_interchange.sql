-- Open Graph Format & Import/Export (#16): lineage namespace per workspace and the durable record of
-- restore / reviewed-import attempts. Additive only; portable SQLite/D1 subset (no triggers, no JSON1).

-- Stable lineage namespace per workspace (minted lazily as a UUID on first export/import/restore).
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL DEFAULT 'native',   -- native | restored
  restored_from TEXT,                      -- JSON { jobId, contentDigest, generator, archiveHead } when origin = restored
  created_at TEXT NOT NULL
);

-- One row per restore or reviewed-import attempt (validation-only dry runs write nothing).
CREATE TABLE interchange_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- restore | import
  status TEXT NOT NULL,                    -- validating | staging | verified | published | abandoned | failed (restore); proposal_created | no_change | failed (import)
  lease_token TEXT,                        -- current owner (restore)
  lease_until TEXT,
  verified_digest TEXT,                    -- contentDigest of the verified staged copy
  verified_counts TEXT,                    -- JSON per-table row counts of the verified staged copy
  artifact_kind TEXT NOT NULL,             -- snapshot | patch | archive | legacy_v1
  format_version TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,           -- manifestDigest (archive) or contentDigest (snapshot/patch)
  artifact_namespace TEXT,
  declared_base TEXT,                      -- JSON RevisionRef (patch/snapshot)
  idempotency_key TEXT,
  request_hash TEXT NOT NULL,
  staging_workspace_id TEXT,
  proposal_id TEXT REFERENCES proposals (id),
  report TEXT NOT NULL DEFAULT '{}',       -- JSON { counts, diagnostics (bounded), lossReport }
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX idx_interchange_jobs_status ON interchange_jobs (status, created_at);

-- Restore publication guard: guard NOT NULL makes the publish batch fail atomically if the target is no longer empty.
CREATE TABLE interchange_publications (
  job_id TEXT PRIMARY KEY REFERENCES interchange_jobs (id),
  target_workspace_id TEXT NOT NULL UNIQUE,
  guard INTEGER NOT NULL,
  published_at TEXT NOT NULL
);

-- Ownership guard for every job write batch; (job_id, step) is the compare-and-set slot.
CREATE TABLE interchange_job_steps (
  job_id TEXT NOT NULL REFERENCES interchange_jobs (id),
  step INTEGER NOT NULL,
  guard INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (job_id, step)
);
