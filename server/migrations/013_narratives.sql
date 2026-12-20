-- Claude-first wave 4 (WP-C11): the proposal narrative an agent writes (narrative.v1): what each folder is, why it is
-- split this way, what was left in place, what it assumed and what it couldn't tell. One row per write; the latest is
-- shown on Propose and Done, every claim cites what the organization gave the agent.
CREATE TABLE IF NOT EXISTS agent_narratives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  revision INTEGER,                       -- the proposal revision it explains (null: the current one)
  json TEXT NOT NULL,                     -- narrative.v1
  author TEXT NOT NULL,                   -- runner | interactive
  task TEXT,
  model TEXT,                             -- JSON {provider, model, tier}
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_narratives_org ON agent_narratives (org, id);
