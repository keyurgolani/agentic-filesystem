-- Leases (AGENT.md §4): one agent answers a thread at a time. token is the fencing token: it grows
-- on every claim and takeover, and a call carrying an old token gets 409 lease_lost.
CREATE TABLE IF NOT EXISTS leases (
  thread_id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL,
  mode TEXT NOT NULL,              -- interactive | runner
  token INTEGER NOT NULL,
  state TEXT NOT NULL,             -- hard | soft
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_id TEXT NOT NULL DEFAULT 'admin'
);
-- The highest token ever issued per thread (survives a released lease, so tokens never repeat).
CREATE TABLE IF NOT EXISTS lease_seq (thread_id INTEGER PRIMARY KEY, token INTEGER NOT NULL);
