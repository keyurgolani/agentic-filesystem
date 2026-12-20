-- Redesign wave 3. A files revision keeps what it was made of (the folder's decisions: your edits and Claude's), so
-- going back to it restores them (WP-R1). The applier's live progress per plan from its journal and the "Stop after
-- this file" request (WP-A1).
ALTER TABLE organization_trees ADD COLUMN state TEXT;   -- JSON: the decisions this revision was made with (files)
CREATE TABLE IF NOT EXISTS plan_progress (
  plan_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,                     -- JSON: done, total, counts, folders, recent, skipped, started_at, rate
  stop INTEGER NOT NULL DEFAULT 0,        -- 1: stop after the current file (the applier checks between bundles)
  at INTEGER NOT NULL
);
