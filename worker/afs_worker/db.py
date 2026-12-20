"""photos.db: the worker's own state (files, analyses, labels, categories, jobs, plans, head)."""
import json
import os
import sqlite3
import threading
import time

from . import config

_local = threading.local()
DB_FILE = None


def path():
    return os.path.join(config.PHOTOS_DIR, 'photos.db')


SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- Every file seen by a scan. sha1 is trusted only while size and mtime match.
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  dir TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,            -- image | raw | video | sidecar | other
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,        -- ms
  sha1 TEXT,
  junk TEXT,                     -- reason a file is not a photo (tiny, unreadable, ...)
  meta TEXT,                     -- small JSON: exif fields used for pairing and dates
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_dir ON files(dir);
CREATE INDEX IF NOT EXISTS files_sha1 ON files(sha1);

-- One analysis per (content, model, preprocessing). Shared by every copy of a photo.
CREATE TABLE IF NOT EXISTS analyses (
  sha1 TEXT NOT NULL,
  model TEXT NOT NULL,
  prep TEXT NOT NULL,
  width INTEGER, height INTEGER, aspect REAL,
  phash BLOB, dhash BLOB,
  sharp REAL, clip_lo REAL, clip_hi REAL,
  faces TEXT,                    -- JSON [[x1,y1,x2,y2,score], ...] relative to the frame
  vec BLOB,                      -- fp16 image embedding
  thumb INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (sha1, model, prep)
);

-- Classifier output per content (recomputed when folders or the head change).
CREATE TABLE IF NOT EXISTS preds (
  sha1 TEXT PRIMARY KEY,
  category TEXT NOT NULL,        -- a folder key or 'unsure'
  suggestion TEXT,               -- best folder even when unsure
  confidence REAL NOT NULL,
  margin REAL NOT NULL,
  source TEXT NOT NULL,          -- rule | screen | zero-shot | head | label
  probs TEXT,                    -- JSON {key: p}
  tags TEXT,                     -- JSON [[tag, score], ...]
  vlm TEXT,                      -- JSON {tags, folder} from the optional vision pass
  version TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS preds_category ON preds(category);

-- The owner's corrections and accepted suggestions; they train the head.
CREATE TABLE IF NOT EXISTS labels (
  sha1 TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  source TEXT NOT NULL,          -- review | move | accept | claude
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompts TEXT NOT NULL,         -- JSON list
  color TEXT NOT NULL,
  position INTEGER NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS text_vecs (
  text TEXT NOT NULL,
  model TEXT NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY (text, model)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder TEXT NOT NULL,
  paths TEXT NOT NULL,           -- JSON list of included roots (the folder, or a selection)
  status TEXT NOT NULL,          -- queued | scanning | analyzing | paused | cancelled | done | error
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  counts TEXT NOT NULL DEFAULT '{}',
  error TEXT
);

CREATE TABLE IF NOT EXISTS job_files (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (job_id, file_id)
);
CREATE INDEX IF NOT EXISTS job_files_file ON job_files(file_id);

-- Keep-best overrides for duplicate groups: the copy the owner wants to keep.
CREATE TABLE IF NOT EXISTS keep_choices (
  file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  job_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  thread_id INTEGER,
  summary TEXT NOT NULL,         -- JSON
  applied_at INTEGER
);

CREATE TABLE IF NOT EXISTS head (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  model TEXT NOT NULL,
  classes TEXT NOT NULL,         -- JSON keys, in weight order
  weights BLOB NOT NULL,         -- float32 [K, D]
  bias BLOB NOT NULL,            -- float32 [K]
  temperature REAL NOT NULL,
  thresholds TEXT NOT NULL,      -- JSON {key: t}
  report TEXT NOT NULL           -- JSON: per-folder precision, support, coverage
);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

-- Redesign wave 2 (the organize workspace). Event names the local model wrote, by event and facts.
CREATE TABLE IF NOT EXISTS event_names (
  sig TEXT NOT NULL,             -- the event's signature (its photos' SHA-1s)
  facts TEXT NOT NULL,           -- sha1 of the facts the name was made from
  name TEXT NOT NULL,
  confidence REAL NOT NULL,
  source TEXT NOT NULL,          -- llm | rules
  created_at INTEGER NOT NULL,
  PRIMARY KEY (sig, facts)
);
-- Where a photo was taken, in words (GeoNames offline, or Immich's city): filled while analysing.
CREATE TABLE IF NOT EXISTS photo_places (
  sha1 TEXT PRIMARY KEY,
  data TEXT NOT NULL,            -- JSON {city, admin1, cc, country}
  source TEXT NOT NULL,          -- geonames | immich
  created_at INTEGER NOT NULL
);
-- Duplicates and similar shots (WP-P3): a group's mode, a photo's own decision, and "not a duplicate".
CREATE TABLE IF NOT EXISTS dup_modes (
  sig TEXT PRIMARY KEY,          -- the group's member SHA-1s
  mode TEXT NOT NULL,            -- best | all | top | keep2
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dup_items (
  sha1 TEXT PRIMARY KEY,
  decision TEXT NOT NULL,        -- keep | recycle
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS not_dupes (
  a TEXT NOT NULL,
  b TEXT NOT NULL,               -- a < b: never group these two again
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
"""


def conn():
    c = getattr(_local, 'conn', None)
    if c is None:
        c = sqlite3.connect(path(), timeout=30, isolation_level=None, check_same_thread=True)
        c.row_factory = sqlite3.Row
        c.execute('PRAGMA busy_timeout = 30000')
        c.execute('PRAGMA foreign_keys = ON')
        c.execute('PRAGMA cache_size = -32768')
        # Per connection (SCHEMA's pragma only reached the first one): in WAL mode NORMAL keeps the database
        # consistent and skips an fsync per write (the organizers' hash caches write one row per file).
        c.execute('PRAGMA synchronous = NORMAL')
        _local.conn = c
    return c


def init():
    os.makedirs(config.PHOTOS_DIR, exist_ok=True)
    os.makedirs(config.THUMBS_DIR, exist_ok=True)
    os.makedirs(config.PREVIEWS_DIR, exist_ok=True)
    c = conn()
    c.executescript(SCHEMA)
    migrate(c)


def _q(v):
    return "'" + str(v).replace("'", "''") + "'"


def _categories_v2():
    """Decision 3: "Events & weddings" and "Travel" give way to events; Pets & animals and Places & sights are new;
    Other always exists. Labels of the retired folders are kept aside (labels_retired) or move to Places & sights;
    a trained head is retrained once from the same labels (model.retrain_if_flagged). A fresh database has no
    categories yet: model.load() writes the new defaults."""
    import json as _json

    from . import classify as C
    now = now_ms()
    defs = {k: (n, d, p) for k, n, d, p in C.DEFAULT_CATEGORIES}
    order = [k for k, *_ in C.DEFAULT_CATEGORIES]
    has = "EXISTS (SELECT 1 FROM categories)"

    def insert(key, pos):
        n, d, p = defs[key]
        return (f"INSERT INTO categories (key, name, description, prompts, color, position, builtin, updated_at) "
                f"SELECT {_q(key)}, {_q(n)}, {_q(d)}, {_q(_json.dumps(p))}, {_q(C.PALETTE[key])}, {pos}, 1, {now} "
                f"WHERE {has} AND NOT EXISTS (SELECT 1 FROM categories WHERE key = {_q(key)})")
    pn, pd, pp = defs['places']
    out = [
        'CREATE TABLE IF NOT EXISTS labels_retired (sha1 TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL, '
        'created_at INTEGER NOT NULL, retired_at INTEGER NOT NULL)',
        f"INSERT INTO labels_retired SELECT sha1, category, source, created_at, {now} FROM labels WHERE category = 'events'",
        "DELETE FROM labels WHERE category = 'events'",
        "DELETE FROM categories WHERE key = 'events' AND builtin = 1",
        f"UPDATE categories SET key = 'places', name = {_q(pn)}, description = {_q(pd)}, prompts = {_q(_json.dumps(pp))}, "
        f"updated_at = {now} WHERE key = 'travel' AND builtin = 1 AND NOT EXISTS (SELECT 1 FROM categories WHERE key = 'places')",
        "UPDATE labels SET category = 'places' WHERE category = 'travel'",
        insert('places', 4), insert('pets', 5), insert(C.OTHER, 1000),
        """UPDATE categories SET prompts = replace(replace(prompts, '"a wild animal or a bird in nature", ', ''), ', "a wild animal or a bird in nature"', '') WHERE key = 'nature'""",
        f"UPDATE categories SET description = {_q(defs['nature'][1])} WHERE key = 'nature' AND builtin = 1 "
        "AND description = 'Landscapes, sky, mountains, beaches, plants and animals.'",
    ]
    for i, k in enumerate(order):
        out.append(f"UPDATE categories SET position = {1000 if k == C.OTHER else i}, color = {_q(C.PALETTE[k])} "
                   f"WHERE key = {_q(k)} AND builtin = 1")
    out.append("INSERT OR REPLACE INTO meta (key, value) SELECT 'head.retrain', 'true' WHERE EXISTS (SELECT 1 FROM head)")
    return out


# Forward-only migrations, by PRAGMA user_version, each in one transaction.
MIGRATIONS = [
    # 1: analyses, text vectors and heads are keyed by embedding space (provider:model:prep). Phase 1 and 2
    #    rows carry the bare Immich model name, so they move to its space id; vectors and labels are unchanged.
    ["UPDATE analyses SET model = 'immich:' || model || ':p1' WHERE instr(model, ':') = 0 AND model != 'none'",
     "UPDATE text_vecs SET model = 'immich:' || model || ':p1' WHERE instr(model, ':') = 0",
     "UPDATE head SET model = 'immich:' || model || ':p1' WHERE instr(model, ':') = 0"],
    # 2: the photo categories of decision 3 (redesign wave 2).
    _categories_v2,
    # 3: the attribute store (Claude-first wave 1, WP-C1; ATTRIBUTES.md §9): attributes of content by SHA-1 with their
    #    provenance, raw mentions, contextual (path) facts per organization, labels for any facet, and the winning value
    #    per (sha1, key). A move keeps everything (content keys); a new extractor version recomputes lazily.
    ["""CREATE TABLE IF NOT EXISTS attrs (
         sha1 TEXT NOT NULL, key TEXT NOT NULL, extractor TEXT NOT NULL, ver TEXT NOT NULL,
         value TEXT NOT NULL,           -- JSON
         conf REAL, source TEXT NOT NULL, privacy INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'meaning',
         evidence TEXT, model TEXT, created_at INTEGER NOT NULL,
         PRIMARY KEY (sha1, key, extractor))""",
     'CREATE INDEX IF NOT EXISTS attrs_key ON attrs (key, sha1)',
     # The inner content crop of a screen capture and its image vector (attributes/screen.py), per embedding space; a
     # NULL box means "looked, no photographic region" (nothing to recompute).
     """CREATE TABLE IF NOT EXISTS crop_vecs (
         sha1 TEXT NOT NULL, model TEXT NOT NULL, prep TEXT NOT NULL, box TEXT, vec BLOB, created_at INTEGER NOT NULL,
         PRIMARY KEY (sha1, model, prep))""",
     """CREATE TABLE IF NOT EXISTS mentions (
         sha1 TEXT NOT NULL, kind TEXT NOT NULL,     -- org | person | date | amount | identifier | email | phone | address
         text_norm TEXT NOT NULL,                   -- identifiers: a hash and the last 4 only, never the number
         role TEXT, span TEXT, extractor TEXT NOT NULL, created_at INTEGER NOT NULL)""",
     'CREATE INDEX IF NOT EXISTS mentions_sha1 ON mentions (sha1, kind)',
     """CREATE TABLE IF NOT EXISTS ctx (
         org TEXT NOT NULL, path TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
         created_at INTEGER NOT NULL, PRIMARY KEY (org, path, key))""",
     """CREATE TABLE IF NOT EXISTS facet_labels (
         sha1 TEXT NOT NULL, facet TEXT NOT NULL, value TEXT NOT NULL,
         source TEXT NOT NULL,          -- owner | agent
         run TEXT, model TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (sha1, facet, source))""",
     """CREATE VIEW IF NOT EXISTS attr_best AS
         SELECT sha1, key, value, conf, source, extractor, privacy, role FROM (
           SELECT *, row_number() OVER (PARTITION BY sha1, key ORDER BY rank, coalesce(conf, 0) DESC, created_at DESC) AS rn FROM (
             SELECT sha1, key, value, conf, source, extractor, privacy, role, created_at,
                    CASE source WHEN 'owner' THEN 0 WHEN 'rule' THEN 1 WHEN 'agent_review' THEN 2 WHEN 'agent' THEN 3 WHEN 'head' THEN 4
                                WHEN 'zero_shot' THEN 5 WHEN 'local' THEN 6 WHEN 'heuristic' THEN 7 WHEN 'parser' THEN 8 WHEN 'meta' THEN 9 ELSE 10 END AS rank
               FROM attrs
             UNION ALL
             SELECT sha1, facet, json_quote(value), 1.0, source, 'label@' || source, 1, 'meaning', created_at, CASE source WHEN 'owner' THEN 0 ELSE 2 END
               FROM facet_labels
             UNION ALL
             SELECT sha1, 'category', json_quote(category), 1.0, CASE source WHEN 'claude' THEN 'agent' ELSE 'owner' END, 'label@photos', 1, 'meaning',
                    created_at, CASE source WHEN 'claude' THEN 2 ELSE 0 END
               FROM labels))
         WHERE rn = 1"""],
    # 4: the sampling frame and sample batches (Claude-first wave 2, WP-C5; CLAUDE-ENGINE.md §2a, §3): an organization's
    #    items with their strata and clusters (names-level facts only), and the batches an agent was given (afs sample),
    #    numbered, so it refers to items by number or id, never by a typed path.
    ["""CREATE TABLE IF NOT EXISTS agent_frames (
         org TEXT PRIMARY KEY, scope TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)""",
     """CREATE TABLE IF NOT EXISTS agent_frame_items (
         org TEXT NOT NULL, i INTEGER NOT NULL, path TEXT NOT NULL, root TEXT NOT NULL, family TEXT NOT NULL, size INTEGER NOT NULL,
         mtime INTEGER NOT NULL, date TEXT, stratum TEXT NOT NULL, cluster TEXT, unit TEXT, PRIMARY KEY (org, i))""",
     'CREATE INDEX IF NOT EXISTS agent_frame_items_stratum ON agent_frame_items (org, stratum)',
     """CREATE TABLE IF NOT EXISTS agent_batches (
         id TEXT PRIMARY KEY, org TEXT NOT NULL, purpose TEXT NOT NULL, family TEXT, cluster TEXT, task TEXT,
         summary TEXT NOT NULL, created_at INTEGER NOT NULL)""",
     'CREATE INDEX IF NOT EXISTS agent_batches_org ON agent_batches (org, created_at)',
     """CREATE TABLE IF NOT EXISTS agent_batch_items (
         batch TEXT NOT NULL, n INTEGER NOT NULL, file_id INTEGER NOT NULL, path TEXT NOT NULL, sha1 TEXT, family TEXT NOT NULL,
         PRIMARY KEY (batch, n))""",
     'CREATE INDEX IF NOT EXISTS agent_batch_items_file ON agent_batch_items (file_id)'],
    # 5: heads trained on labels, and the agent's review and audit verdicts (Claude-first wave 3, WP-C8, WP-C9): a head per
    #    facet and feature space (the screen head, the doc-type head), and every verdict by batch and tile with what it
    #    changed (auto, a label, a question, sensitive).
    ["""CREATE TABLE IF NOT EXISTS facet_heads (
         id INTEGER PRIMARY KEY AUTOINCREMENT, facet TEXT NOT NULL, space TEXT NOT NULL, classes TEXT NOT NULL, weights BLOB NOT NULL,
         bias BLOB NOT NULL, temperature REAL NOT NULL, thresholds TEXT NOT NULL, report TEXT NOT NULL, labels INTEGER NOT NULL,
         created_at INTEGER NOT NULL)""",
     'CREATE INDEX IF NOT EXISTS facet_heads_facet ON facet_heads (facet, space, id)',
     """CREATE TABLE IF NOT EXISTS agent_verdicts (
         batch TEXT NOT NULL, n INTEGER NOT NULL, org TEXT NOT NULL, purpose TEXT NOT NULL, file_id INTEGER, sha1 TEXT, facet TEXT NOT NULL,
         proposed TEXT, verdict TEXT NOT NULL, value TEXT, reason TEXT, outcome TEXT NOT NULL, blind INTEGER NOT NULL DEFAULT 0,
         model TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (batch, n))""",
     'CREATE INDEX IF NOT EXISTS agent_verdicts_org ON agent_verdicts (org, purpose, created_at)'],
    # 6: rules that persist (Claude-first wave 4, WP-C11; schemas/rule.v2.json): a rule decides facets (never a path) by
    #    attribute predicates, an entity's aliases, a name glob or a prototype; an agent only proposes one, the owner turns
    #    it on (it then writes its facet values as source 'rule', extractor rule:<id>) and Forget removes every value it
    #    wrote. And the owner's corrections by facet, for the drift check (WP-C13b).
    ["CREATE TABLE IF NOT EXISTS rules_v2 (id TEXT PRIMARY KEY, org TEXT, state TEXT NOT NULL, json TEXT NOT NULL, by TEXT NOT NULL, "
     "measured TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
     'CREATE INDEX IF NOT EXISTS rules_v2_state ON rules_v2 (state)',
     "CREATE TABLE IF NOT EXISTS corrections (id INTEGER PRIMARY KEY AUTOINCREMENT, org TEXT, sha1 TEXT, facet TEXT NOT NULL, source TEXT, "
     "old TEXT, new TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL)",
     'CREATE INDEX IF NOT EXISTS corrections_facet ON corrections (facet, org)'],
]


def migrate(c=None):
    c = c or conn()
    v = c.execute('PRAGMA user_version').fetchone()[0]
    for i, stmts in enumerate(MIGRATIONS[v:], start=v + 1):
        if callable(stmts):
            stmts = stmts()
        c.execute('BEGIN IMMEDIATE')
        try:
            for st in stmts:
                c.execute(st)
            c.execute(f'PRAGMA user_version = {i}')
            c.execute('COMMIT')
        except Exception:
            c.execute('ROLLBACK')
            raise
        print(f'photos.db: migrated to version {i}', flush=True)


class tx:
    """BEGIN IMMEDIATE ... COMMIT on this thread's connection."""

    def __enter__(self):
        self.c = conn()
        self.c.execute('BEGIN IMMEDIATE')
        return self.c

    def __exit__(self, et, ev, tb):
        if et is None:
            self.c.execute('COMMIT')
        else:
            self.c.execute('ROLLBACK')
        return False


def now_ms():
    return int(time.time() * 1000)


def get_meta(key, default=None):
    r = conn().execute('SELECT value FROM meta WHERE key = ?', (key,)).fetchone()
    return json.loads(r[0]) if r else default


def set_meta(key, value):
    conn().execute(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        (key, json.dumps(value)),
    )
