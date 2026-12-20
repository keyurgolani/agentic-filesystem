-- Multi-user groundwork (ARCHITECTURE §11, Q23): still one login (the admin). Every user-facing row
-- carries user_id (default admin); roles and a per-volume ACL exist for later; agent replies record
-- on whose behalf they were made. Reversible: down/004_users.sql.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  display_name TEXT,
  created_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO users (id, role, display_name, created_at) VALUES ('admin', 'admin', 'Admin', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
CREATE TABLE IF NOT EXISTS volume_acl (
  volume_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access TEXT NOT NULL CHECK (access IN ('read', 'propose', 'approve')),
  PRIMARY KEY (volume_id, user_id)
);
ALTER TABLE threads ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE messages ADD COLUMN on_behalf_of TEXT;
ALTER TABLE annotations ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE sessions ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE plans ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE events ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';
CREATE INDEX IF NOT EXISTS threads_user ON threads(user_id, updated_at);
