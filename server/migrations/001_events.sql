-- The event bus (ARCHITECTURE §5.2): every published event, for SSE resume (Last-Event-ID) and the
-- agent and applier streams. Pruned at 7 days or 200k rows.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  v INTEGER NOT NULL DEFAULT 1,
  ui TEXT,                         -- the SSE event name the web UI listens for
  subject TEXT,                    -- JSON {kind, id | path}
  actor TEXT,                      -- JSON {kind: user|agent|worker|applier|system, id}
  data TEXT                        -- JSON
);
CREATE INDEX IF NOT EXISTS events_type ON events(type, id);
