-- Claude-first wave 2 (WP-C12a, WP-C6): each organization's agent work queue (how thorough, its optional money limit,
-- the consent the owner confirmed on the card), the spend ledger (per run: thread, organization, task, day; spend.v1),
-- the library profiles an agent writes (profile.v1, versioned) and the people and entities they found, kept for the
-- whole library so the next organization starts already knowing them. Agent-neutral.
CREATE TABLE IF NOT EXISTS agent_queue (
  org TEXT PRIMARY KEY,
  depth TEXT NOT NULL,                    -- quick | thorough | deep (CLAUDE-ENGINE.md §5.2)
  state TEXT NOT NULL,                    -- running | paused | cancelled | done
  limit_usd REAL,                         -- the owner's limit for this organization; NULL = none (DECISIONS 4)
  consent_level TEXT NOT NULL,            -- what the owner confirmed on the consent card
  consent_rev INTEGER NOT NULL,
  by TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,                      -- the server's local date, YYYY-MM-DD
  thread INTEGER,
  org TEXT,
  task TEXT,
  run TEXT,
  provider TEXT,
  model TEXT,
  tier TEXT,                              -- easy | normal | hard
  usd REAL,                               -- NULL when the tool reports tokens only
  usd_reported INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  images INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  billing TEXT NOT NULL DEFAULT 'unknown' -- subscription (API-equivalent amounts) | api | unknown
);
CREATE INDEX IF NOT EXISTS agent_spend_day ON agent_spend (day);
CREATE INDEX IF NOT EXISTS agent_spend_thread ON agent_spend (thread);
CREATE INDEX IF NOT EXISTS agent_spend_org ON agent_spend (org);
CREATE INDEX IF NOT EXISTS agent_spend_task ON agent_spend (task);
CREATE TABLE IF NOT EXISTS library_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  rev INTEGER NOT NULL,
  json TEXT NOT NULL,                     -- profile.v1, as stored (agent-proposed names keep confirm: true)
  author TEXT NOT NULL,                   -- runner | interactive | owner
  task TEXT,
  model TEXT,                             -- JSON {provider, model, tier}
  at INTEGER NOT NULL,
  UNIQUE (org, rev)
);
CREATE TABLE IF NOT EXISTS library_people (
  id TEXT PRIMARY KEY,                    -- 'lp' + 10 hex digits
  label TEXT NOT NULL,
  role TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,   -- the owner agreed; until then never used to name a folder
  removed INTEGER NOT NULL DEFAULT 0,     -- the owner said no: never proposed again from the same label
  source TEXT NOT NULL,                   -- agent | owner
  orgs TEXT NOT NULL DEFAULT '[]',
  evidence TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS library_entities (
  id TEXT PRIMARY KEY,                    -- the profile's entity id, e.g. e:chase
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  domain TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  orgs TEXT NOT NULL DEFAULT '[]',
  items INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- When a task that ended without its result may be offered again (a short pause between attempts).
CREATE TABLE IF NOT EXISTS agent_task_retry (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
