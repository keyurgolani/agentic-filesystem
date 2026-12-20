-- Redesign wave 2: each revision's proposal as a tree, stored next to organizations.revisions[n] (the worker's
-- proposal changes as answers and edits land, so the tree a revision showed, and the one approved, are kept here).
-- WP-R1 (Refine) diffs these between revisions; Done shows the approved one as "After".
CREATE TABLE IF NOT EXISTS organization_trees (
  org_id TEXT NOT NULL,
  n INTEGER NOT NULL,                     -- the revision (organizations.revisions[].n)
  section TEXT NOT NULL,                  -- photos | files | claude
  tree TEXT NOT NULL,                     -- JSON: the After tree (folders with counts)
  before TEXT,                            -- JSON: the folders as they were when the revision was made
  totals TEXT,                            -- JSON: moves, new folders, to the Recycle Bin
  approved INTEGER NOT NULL DEFAULT 0,    -- 1 once this is the tree that was approved
  at INTEGER NOT NULL,
  PRIMARY KEY (org_id, n, section)
);
