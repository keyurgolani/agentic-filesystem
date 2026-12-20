-- Claude-first wave 1 (WP-C0, WP-C3): what an agent may see of each place and organization's content, the ledger of
-- every derivative an agent was given ("What Claude saw"), and the organization's agent work queue (filled in wave 2).
-- Agent-neutral: the background agent may be Claude Code (the default) or another provider.
CREATE TABLE IF NOT EXISTS content_consent (
  scope_kind TEXT NOT NULL,               -- default | place | organization (schemas/content-consent.v1.json)
  scope_id TEXT NOT NULL,                 -- '*', a place or folder path, or an organization id
  level TEXT NOT NULL,                    -- local_only | names | samples | deep
  rev INTEGER NOT NULL,                   -- bumps on every change of this scope (tasks and ledger rows cite it)
  deep_confirmed INTEGER NOT NULL DEFAULT 0,
  by TEXT,
  via TEXT NOT NULL DEFAULT 'ui',
  why TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_id)
);
CREATE TABLE IF NOT EXISTS content_consent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  level TEXT NOT NULL,
  rev INTEGER NOT NULL,
  by TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  task TEXT,
  run TEXT,
  agent TEXT,
  sha1 TEXT,
  item TEXT,
  derivative TEXT NOT NULL,               -- sheet | sheet_tile | snippet | face_crop | folder_map | transcript_excerpt
  file TEXT,                              -- relative to data/agent-view/<org>/
  bytes INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  consent_level TEXT NOT NULL,
  consent_rev INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_ledger_org ON agent_ledger (org, id);
CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,                    -- 't' + 12 hex digits (schemas/agent-task.v1.json)
  org TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  data TEXT NOT NULL,                     -- JSON: the whole agent-task.v1 row
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_tasks_org ON agent_tasks (org, state);
