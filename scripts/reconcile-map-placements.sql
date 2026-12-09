-- Re-upgrade reconciliation for the Hybrid Map placement store (#8 spec 13.2, rollback).
--
-- Run it with layout writes stopped, as ONE batch, after an older build has written `nodes` directly and before the
-- new build's layout writes are enabled again. Locally: pnpm exec wrangler d1 execute DB --local --file scripts/reconcile-map-placements.sql
-- It is idempotent: a second run finds nothing to change and bumps no version.
--
-- 1. every workspace that is about to change gets its layout version incremented (first, while the differences exist)
-- 2. a node removed while the older build ran takes the position of its latest removal locator, when that revision is
--    newer than the retained placement row
-- 3. a placement row whose node exists takes the normalized x, y and pin from `nodes` (the envelope is kept)
-- 4. nodes created in the meantime get their backfill row

INSERT INTO map_layout_versions (workspace_id, view_id, version)
SELECT workspace_id, 'hybrid-map', 1 FROM (
  SELECT n.workspace_id AS workspace_id FROM nodes n
  LEFT JOIN map_placements p ON p.workspace_id = n.workspace_id AND p.view_id = 'hybrid-map' AND p.node_id = n.id
  WHERE p.node_id IS NULL
     OR p.x IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.x END)
     OR p.y IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.y END)
     OR p.pinned IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL AND n.pinned = 1 THEN 1 ELSE 0 END)
  UNION
  SELECT loc.workspace_id AS workspace_id FROM (
    SELECT p.workspace_id AS workspace_id, p.x AS cx, p.y AS cy, p.pinned AS cpinned,
           (SELECT c.before FROM graph_revision_changes c JOIN graph_revisions r ON r.id = c.revision_id
          WHERE c.workspace_id = p.workspace_id AND c.entity_type = 'node' AND c.entity_id = p.node_id
            AND c.change_kind IN ('deleted', 'merged') AND r.created_at > p.updated_at
          ORDER BY c.seq DESC LIMIT 1) AS before
    FROM map_placements p
    WHERE p.view_id = 'hybrid-map'
      AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.workspace_id = p.workspace_id AND n.id = p.node_id)
  ) loc
  WHERE loc.before IS NOT NULL AND (loc.cx IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.x') END) OR loc.cy IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.y') END) OR loc.cpinned IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL AND json_extract(loc.before, '$.pinned') = 1 THEN 1 ELSE 0 END))
) WHERE true
ON CONFLICT (workspace_id, view_id) DO UPDATE SET version = version + 1;

UPDATE map_placements SET
  x = CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.x') END,
  y = CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.y') END,
  pinned = CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL
                 AND json_extract(loc.before, '$.pinned') = 1 THEN 1 ELSE 0 END,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT p.workspace_id AS workspace_id, p.node_id AS node_id, p.x AS cx, p.y AS cy, p.pinned AS cpinned,
         (SELECT c.before FROM graph_revision_changes c JOIN graph_revisions r ON r.id = c.revision_id
          WHERE c.workspace_id = p.workspace_id AND c.entity_type = 'node' AND c.entity_id = p.node_id
            AND c.change_kind IN ('deleted', 'merged') AND r.created_at > p.updated_at
          ORDER BY c.seq DESC LIMIT 1) AS before
  FROM map_placements p WHERE p.view_id = 'hybrid-map'
) loc
WHERE map_placements.view_id = 'hybrid-map' AND map_placements.workspace_id = loc.workspace_id AND map_placements.node_id = loc.node_id
  AND loc.before IS NOT NULL
  AND (loc.cx IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.x') END) OR loc.cy IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL THEN json_extract(loc.before, '$.y') END) OR loc.cpinned IS NOT (CASE WHEN json_extract(loc.before, '$.x') IS NOT NULL AND json_extract(loc.before, '$.y') IS NOT NULL AND json_extract(loc.before, '$.pinned') = 1 THEN 1 ELSE 0 END))
  AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.workspace_id = map_placements.workspace_id AND n.id = map_placements.node_id);

UPDATE map_placements SET
  x = (SELECT CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.x END FROM nodes n WHERE n.workspace_id = map_placements.workspace_id AND n.id = map_placements.node_id),
  y = (SELECT CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.y END FROM nodes n WHERE n.workspace_id = map_placements.workspace_id AND n.id = map_placements.node_id),
  pinned = (SELECT CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL AND n.pinned = 1 THEN 1 ELSE 0 END FROM nodes n WHERE n.workspace_id = map_placements.workspace_id AND n.id = map_placements.node_id),
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE view_id = 'hybrid-map' AND EXISTS (
  SELECT 1 FROM nodes n
  WHERE n.workspace_id = map_placements.workspace_id AND n.id = map_placements.node_id
    AND (map_placements.x IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.x END)
      OR map_placements.y IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL THEN n.y END)
      OR map_placements.pinned IS NOT (CASE WHEN n.x IS NOT NULL AND n.y IS NOT NULL AND n.pinned = 1 THEN 1 ELSE 0 END)));

INSERT OR IGNORE INTO map_placements (workspace_id, view_id, node_id, x, y, width, height, pinned, updated_at)
SELECT workspace_id, 'hybrid-map', id,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN x END,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN y END,
       NULL, NULL,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL AND pinned = 1 THEN 1 ELSE 0 END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM nodes;
