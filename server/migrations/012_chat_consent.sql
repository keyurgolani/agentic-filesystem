-- Claude-first wave 4 (DECISIONS 9: chat follows the consent levels). A conversation about files starts at its place's
-- level (Names by default). When an answer needs content, the agent asks in the thread with a consent card that lists
-- exactly which items would be read and what would be sent; the owner chooses Allow once (these items), Allow for this
-- folder (Samples for that place) or Don't. Every request and answer is kept, every grant is a ledger row, and every
-- derivative handed out under a grant is a ledger row with its thread ("What Claude saw").
CREATE TABLE IF NOT EXISTS chat_consent (
  id TEXT PRIMARY KEY,                    -- 'c' + 10 hex digits
  thread_id INTEGER NOT NULL,
  state TEXT NOT NULL,                    -- pending | once | folder | denied | withdrawn
  items TEXT NOT NULL,                    -- JSON [{path, name, family, tier, sends}] exactly what would be read
  what TEXT NOT NULL,                     -- JSON ["text", "image"]: the derivatives asked for
  reason TEXT NOT NULL,                   -- the agent's reason, shown on the card (plain words)
  folder TEXT,                            -- the place "Allow for this folder" sets to Samples (the items' common folder)
  level TEXT NOT NULL,                    -- the thread's level when it asked
  asked_by TEXT,                          -- interactive | the runner's provider
  asked_at INTEGER NOT NULL,
  answered_at INTEGER,
  message_id INTEGER,                     -- the card's message in the thread
  used INTEGER NOT NULL DEFAULT 0         -- derivatives handed out under this grant
);
CREATE INDEX IF NOT EXISTS chat_consent_thread ON chat_consent (thread_id, state);
-- A thread's derivatives and grants in the same ledger as an organization's (org is '' for a conversation's rows).
ALTER TABLE agent_ledger ADD COLUMN thread INTEGER;
CREATE INDEX IF NOT EXISTS agent_ledger_thread ON agent_ledger (thread, id);
