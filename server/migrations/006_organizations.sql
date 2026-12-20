-- Organizations (PRODUCT.md §3, WP-O1): a saved organize session on a scope (one or more folders), with the
-- stages Understand -> Clarify -> Propose -> Refine -> Apply -> Done. One server-side state machine
-- (server/src/organizations.js) owns `state`; the sidebar, Home, Activity and threads render it.
-- An organization wraps the worker's runs (a photos job, a files run) as its sections, and the plans it
-- approves. JSON columns hold lists that grow with the session (answers, revisions, comments, edits).
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,                    -- 'o' + 12 hex digits
  title TEXT NOT NULL,
  scope TEXT NOT NULL,                    -- JSON {folders: [...]}
  scope_key TEXT NOT NULL,                -- canonical folders, one open organization per scope
  lenses TEXT NOT NULL DEFAULT '[]',      -- JSON ["files"] | ["photos"] | ["files", "photos"]
  sections TEXT NOT NULL DEFAULT '[]',    -- JSON [{lens, folder, source: {kind, id}, phase, detail, questions, pending, progress, heartbeat_at}]
  stage TEXT NOT NULL DEFAULT 'understand',
  state TEXT NOT NULL DEFAULT 'created',
  previous_state TEXT,                    -- where paused, stale and archived go back to
  progress TEXT,                          -- JSON {done, total, rate, eta_s, detail}
  heartbeat_at INTEGER,                   -- the last sign of life of running work
  answers TEXT NOT NULL DEFAULT '[]',
  assumptions TEXT NOT NULL DEFAULT '[]',
  revisions TEXT NOT NULL DEFAULT '[]',   -- JSON [{n, at, by, plan_id, counts, summary}]
  comments TEXT NOT NULL DEFAULT '[]',    -- JSON [{id, node, text, at, state, revision}]
  edits TEXT NOT NULL DEFAULT '[]',       -- direct edits to the proposal (wave 2)
  plans TEXT NOT NULL DEFAULT '[]',       -- JSON [{id, section, state}]: the plans of the current round
  history TEXT NOT NULL DEFAULT '[]',     -- earlier rounds: [{plans, state, at}]
  plan_id TEXT,                           -- the newest plan of the round
  thread_id INTEGER,                      -- the conversation its plans and Claude's notes go to
  detail TEXT,
  error TEXT,
  origin TEXT NOT NULL DEFAULT 'app',     -- app | migrated | v1
  understood_at INTEGER,
  proposed_at INTEGER,
  stale TEXT,                             -- JSON {since, changed} while files in scope changed after the proposal
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  user_id TEXT NOT NULL DEFAULT 'admin'
);
CREATE UNIQUE INDEX IF NOT EXISTS organizations_open_scope ON organizations (scope_key) WHERE state != 'archived';
CREATE INDEX IF NOT EXISTS organizations_updated ON organizations (updated_at);
CREATE INDEX IF NOT EXISTS organizations_plan ON organizations (plan_id);
-- Every state change, for Activity's history and the tests.
CREATE TABLE IF NOT EXISTS organization_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  detail TEXT
);
CREATE INDEX IF NOT EXISTS organization_log_org ON organization_log (org_id, id);
