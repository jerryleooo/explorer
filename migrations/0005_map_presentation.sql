-- Natural Exploration Map (#8) presentation store: per-view placements, layout versions and transient guard rows.
-- Additive only: no existing table is altered, and no revision is created. Stays within the portable SQLite / D1 subset.

CREATE TABLE map_placements (
  workspace_id TEXT NOT NULL,
  view_id TEXT NOT NULL,             -- 'hybrid-map'; other first-party views use their own ID
  node_id TEXT NOT NULL,             -- canonical or draft ID; no FK, rows outlive removal
  x REAL,
  y REAL,
  width REAL,
  height REAL,
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, view_id, node_id),
  CHECK ((x IS NULL) = (y IS NULL)),
  CHECK ((width IS NULL) = (height IS NULL)),
  CHECK (width IS NULL OR (width > 0 AND height > 0)),
  CHECK (pinned IN (0, 1)),
  CHECK (pinned = 0 OR x IS NOT NULL)
);

CREATE TABLE map_layout_versions (
  workspace_id TEXT NOT NULL,
  view_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, view_id)
);

-- Transient guard rows for the atomic batch CAS; emptied inside each batch.
CREATE TABLE map_layout_guards (
  batch_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ok INTEGER NOT NULL CHECK (ok = 1),
  PRIMARY KEY (batch_id, seq)
);

-- Backfill Hybrid Map from legacy columns, including drafts and unplaced rows.
-- A coordinate with only one axis set becomes unplaced, and a pin without a position is cleared.
INSERT OR IGNORE INTO map_placements
  (workspace_id, view_id, node_id, x, y, width, height, pinned, updated_at)
SELECT workspace_id, 'hybrid-map', id,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN x END,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN y END,
       NULL, NULL,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL AND pinned = 1 THEN 1 ELSE 0 END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM nodes;

INSERT OR IGNORE INTO map_layout_versions (workspace_id, view_id, version)
SELECT DISTINCT workspace_id, 'hybrid-map', 0 FROM nodes;
