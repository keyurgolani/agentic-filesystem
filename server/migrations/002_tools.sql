-- Consents and install requests (TOOLS.md §4.4). A consent covers one manifest entry hash and is made
-- only from a signed-in admin session in the app; agent, runner and worker tokens can't create one.
CREATE TABLE IF NOT EXISTS consents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- model | tool
  entry_id TEXT NOT NULL,
  entry_sha256 TEXT NOT NULL,
  decision TEXT NOT NULL,          -- approved | declined | never
  user_id TEXT NOT NULL DEFAULT 'admin',
  at INTEGER NOT NULL,
  ip TEXT,
  via TEXT NOT NULL DEFAULT 'ui'
);
CREATE INDEX IF NOT EXISTS consents_entry ON consents(entry_id, entry_sha256);
-- One row per request to install (or remove) an entry. state: pending (waiting for the admin) |
-- approved (the installer may run) | declined | never | installing | done | failed | remove | removed
CREATE TABLE IF NOT EXISTS installs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  entry_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  requested_by TEXT NOT NULL,      -- JSON {kind: user|agent|system, id}
  thread_id INTEGER,
  reason TEXT,                     -- why it is recommended (shown on the card)
  evidence TEXT,                   -- JSON: e.g. the shadow comparison shown on the model card
  consent_id TEXT,
  progress INTEGER,
  result TEXT,                     -- JSON: receipt or error
  user_id TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS installs_state ON installs(state);
