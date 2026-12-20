// Background crawler (worker thread). Owns every write to index.db; the main
// thread only reads it. It never writes to the NAS: readdir + stat only.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import { kindOf, toFs } from './paths.js';

const { dbFile, roots, skip, concurrency, skipPaths = [], nasRoots = [] } = workerData;
const SKIP = new Set(skip);
const SKIP_PATHS = new Set(skipPaths);
const onNas = (p) => nasRoots.some((r) => p === r || p.startsWith(r + '/'));

const db = new DatabaseSync(dbFile);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA cache_size = -65536;
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    parent_id INTEGER,
    name TEXT NOT NULL,
    is_dir INTEGER NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mtime INTEGER,
    kind TEXT,
    depth INTEGER NOT NULL,
    total_size INTEGER,
    file_count INTEGER,
    gen INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_parent ON entries(parent_id);
  CREATE INDEX IF NOT EXISTS entries_depth ON entries(depth, parent_id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);
let fts = true;
try {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
      name, content = 'entries', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
      INSERT INTO entries_fts (rowid, name) VALUES (new.id, new.name);
    END;
    CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
      INSERT INTO entries_fts (entries_fts, rowid, name) VALUES ('delete', old.id, old.name);
    END;
  `);
} catch {
  fts = false;
  db.exec('CREATE INDEX IF NOT EXISTS entries_name ON entries(name COLLATE NOCASE)');
}

const st = {
  upsert: db.prepare(`
    INSERT INTO entries (path, parent_id, name, is_dir, size, mtime, kind, depth, gen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET parent_id = excluded.parent_id, is_dir = excluded.is_dir, size = excluded.size,
      mtime = excluded.mtime, kind = excluded.kind, depth = excluded.depth, gen = max(entries.gen, excluded.gen)
    RETURNING id`),
  byPath: db.prepare('SELECT id, depth, is_dir FROM entries WHERE path = ?'),
  children: db.prepare('SELECT path, is_dir, mtime FROM entries WHERE parent_id = ?'),
  touchSubtree: db.prepare('UPDATE entries SET gen = ? WHERE path >= ? AND path < ? AND gen < ?'),
  deleteStaleAll: db.prepare('DELETE FROM entries WHERE gen < ?'),
  deleteSubtree: db.prepare('DELETE FROM entries WHERE path = ? OR (path >= ? AND path < ?)'),
  maxDepth: db.prepare('SELECT max(depth) AS d FROM entries WHERE is_dir = 1'),
  totalsLevel: db.prepare(`
    UPDATE entries SET total_size = agg.ts, file_count = agg.fc
    FROM (SELECT parent_id AS pid,
            sum(CASE WHEN is_dir THEN coalesce(total_size, 0) ELSE size END) AS ts,
            sum(CASE WHEN is_dir THEN coalesce(file_count, 0) ELSE 1 END) AS fc
          FROM entries WHERE depth = ? GROUP BY parent_id) AS agg
    WHERE entries.id = agg.pid`),
  emptyLevel: db.prepare(`
    UPDATE entries SET total_size = 0, file_count = 0
    WHERE is_dir = 1 AND depth = ? AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.parent_id = entries.id)`),
  recomputeOne: db.prepare(`
    UPDATE entries SET
      total_size = (SELECT coalesce(sum(CASE WHEN c.is_dir THEN coalesce(c.total_size, 0) ELSE c.size END), 0)
                    FROM entries c WHERE c.parent_id = entries.id),
      file_count = (SELECT coalesce(sum(CASE WHEN c.is_dir THEN coalesce(c.file_count, 0) ELSE 1 END), 0)
                    FROM entries c WHERE c.parent_id = entries.id)
    WHERE path = ?`),
  count: db.prepare('SELECT count(*) AS n FROM entries'),
  countUnder: db.prepare('SELECT count(*) AS n FROM entries WHERE path >= ? AND path < ?'),
  maxDepthUnder: db.prepare('SELECT max(depth) AS d FROM entries WHERE is_dir = 1 AND path >= ? AND path < ?'),
  totalsLevelUnder: db.prepare(`
    UPDATE entries SET total_size = agg.ts, file_count = agg.fc
    FROM (SELECT parent_id AS pid,
            sum(CASE WHEN is_dir THEN coalesce(total_size, 0) ELSE size END) AS ts,
            sum(CASE WHEN is_dir THEN coalesce(file_count, 0) ELSE 1 END) AS fc
          FROM entries WHERE depth = ? AND path >= ? AND path < ? GROUP BY parent_id) AS agg
    WHERE entries.id = agg.pid`),
  emptyLevelUnder: db.prepare(`
    UPDATE entries SET total_size = 0, file_count = 0
    WHERE is_dir = 1 AND depth = ? AND path >= ? AND path < ?
      AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.parent_id = entries.id)`),
  orphanRoots: db.prepare(`
    SELECT e.path FROM entries e
    WHERE e.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM entries p WHERE p.id = e.parent_id)`),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
};

const getMeta = (k) => st.getMeta.get(k)?.value ?? null;
const setMeta = (k, v) => st.setMeta.run(k, String(v));
// Every path strictly inside folder p sorts in [p + '/', p + '0'): '0' is the byte after '/'.
// (Passing p + '/' here gave p + '/0', which left most of a deleted subtree behind as orphans.)
const upper = (p) => p + '0';

function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ------------------------------------------------------------------ status

const status = {
  state: 'idle', // idle | crawling | totals
  fts,
  items: Number(getMeta('items') || 0),
  lastFullAt: Number(getMeta('last_full_finished') || 0) || null,
  startedAt: null,
  scanned: 0,
  dirs: 0,
  queued: 0,
  errors: 0,
  current: null,
  jobs: [],
};
let lastPost = 0;
function post(force = false) {
  const now = Date.now();
  if (!force && now - lastPost < 750) return;
  lastPost = now;
  parentPort.postMessage({ type: 'status', status: { ...status, jobs: status.jobs.map((j) => j.label) } });
}

// ------------------------------------------------------------------ crawl

async function statAll(dir, dirents) {
  const out = new Array(dirents.length);
  let i = 0;
  async function worker() {
    while (i < dirents.length) {
      const k = i++;
      const d = dirents[k];
      const full = dir + '/' + d.name;
      try {
        // lstat: never follow symlinks while crawling.
        const s = await fs.lstat(toFs(full));
        out[k] = { name: d.name, path: full, isDir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, mtime: Math.round(s.mtimeMs) };
      } catch {
        out[k] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, dirents.length) }, worker));
  return out.filter(Boolean);
}

/**
 * Crawl the subtrees below `starts` ([{path, id, depth}]) with generation `gen`.
 * Rows are upserted as each directory is read, so search works mid-crawl.
 */
async function crawl(starts, gen, job) {
  // Breadth-first, so shallow folders (movies, tv, ...) are searchable early
  // even when deep trees like node_modules hold most of the entries.
  let queue = [...starts];
  let head = 0;
  const left = () => queue.length - head;
  const take = () => {
    const item = queue[head++];
    if (head > 50_000 && head * 2 > queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
    return item;
  };
  let active = 0;
  await new Promise((resolve) => {
    const pump = () => {
      while (active < concurrency && left() > 0) {
        const item = take();
        active++;
        readDir(item, gen, (c) => queue.push(c), job)
          .catch(() => {})
          .finally(() => {
            active--;
            status.queued = left();
            post();
            if (!left() && !active) resolve();
            else pump();
          });
      }
      if (!left() && !active) resolve();
    };
    pump();
  });
}

async function readDir(item, gen, enqueue, job) {
  status.current = item.path;
  let dirents;
  try {
    dirents = await fs.readdir(toFs(item.path), { withFileTypes: true });
  } catch {
    status.errors++;
    // Keep what we knew about this subtree rather than dropping it as stale.
    st.touchSubtree.run(gen, item.path + '/', upper(item.path), gen);
    return;
  }
  // Outside the NAS shares, dot-folders (caches, configs, app data) are not indexed.
  const nas = onNas(item.path);
  dirents = dirents.filter((d) => !SKIP.has(d.name) && !SKIP_PATHS.has(item.path + '/' + d.name) && (nas || !d.name.startsWith('.')));
  const rows = await statAll(item.path, dirents);
  const childDirs = [];
  tx(() => {
    // Incremental jobs (refresh after a change) compare with what is indexed:
    // vanished children are dropped, and sub-folders whose mtime is unchanged
    // keep their indexed subtree instead of being walked again.
    const known = job.incremental ? new Map(st.children.all(item.id).map((c) => [c.path, c])) : null;
    for (const r of rows) {
      const prev = known?.get(r.path);
      known?.delete(r.path);
      const { id } = st.upsert.get(r.path, item.id, r.name, r.isDir ? 1 : 0, r.size, r.mtime, kindOf(r.name, r.isDir), item.depth + 1, gen);
      if (!r.isDir) continue;
      if (!job.deep && prev && prev.is_dir && prev.mtime === r.mtime) continue;
      childDirs.push({ path: r.path, id, depth: item.depth + 1 });
    }
    if (known) for (const gone of known.keys()) st.deleteSubtree.run(gone, gone + '/', upper(gone));
  });
  if (job.incremental) job.readDirs.push(item);
  status.scanned += rows.length;
  status.dirs++;
  job.scanned += rows.length;
  for (const c of childDirs) enqueue(c);
}

async function upsertRoot(p, gen) {
  const s = await fs.stat(toFs(p));
  const { id } = st.upsert.get(p, null, path.basename(p), 1, 0, Math.round(s.mtimeMs), 'folder', 0, gen);
  return { path: p, id, depth: 0 };
}

// Recursive totals, bottom-up one depth level at a time.
function totalsAll() {
  const max = st.maxDepth.get().d ?? 0;
  for (let d = max; d >= 0; d--) {
    tx(() => {
      st.emptyLevel.run(d);
      st.totalsLevel.run(d + 1);
    });
  }
}

function recomputeAncestors(p) {
  tx(() => {
    let cur = path.posix.dirname(p);
    while (roots.some((r) => cur === r || cur.startsWith(r + '/'))) {
      st.recomputeOne.run(cur);
      if (roots.includes(cur)) break;
      cur = path.posix.dirname(cur);
    }
  });
}

/**
 * Recursive totals for folder p and everything below it (bottom-up, one depth level at a
 * time, limited to p's path range), then for every ancestor up to its share root.
 */
function totalsSubtree(p) {
  const lo = p + '/';
  const hi = upper(p);
  const row = st.byPath.get(p);
  if (!row) return recomputeAncestors(p);
  const max = st.maxDepthUnder.get(lo, hi).d;
  tx(() => {
    if (max != null) {
      for (let d = max; d > row.depth; d--) {
        st.emptyLevelUnder.run(d, lo, hi);
        st.totalsLevelUnder.run(d + 1, lo, hi);
      }
    }
    // The folder itself, from its direct children (or zero when it is empty).
    st.recomputeOne.run(p);
  });
  recomputeAncestors(p);
}

/** Drop rows whose parent row is gone (left behind by the old range bug), with their subtrees. */
function dropOrphans() {
  let removed = 0;
  for (let pass = 0; pass < 5; pass++) {
    const roots = st.orphanRoots.all().map((r) => r.path);
    if (!roots.length) break;
    tx(() => {
      for (const r of roots) removed += Number(st.deleteSubtree.run(r, r + '/', upper(r)).changes);
    });
  }
  return removed;
}

// ------------------------------------------------------------------ jobs

let fullJob = null;
const subJobs = [];
let subRunning = false;

async function runFull() {
  if (fullJob) return;
  const job = (fullJob = { label: 'full', scanned: 0 });
  status.jobs.push(job);
  const gen = Date.now();
  status.state = 'crawling';
  status.startedAt = gen;
  status.scanned = 0;
  status.dirs = 0;
  status.errors = 0;
  setMeta('crawl_state', 'running');
  setMeta('crawl_started', gen);
  post(true);
  try {
    const starts = [];
    for (const r of roots) {
      try {
        starts.push(await upsertRoot(r, gen));
      } catch {
        status.errors++;
        st.touchSubtree.run(gen, r + '/', upper(r), gen);
      }
    }
    await crawl(starts, gen, job);
    status.state = 'totals';
    status.current = null;
    post(true);
    // Drop rows a finished crawl did not see (deleted or moved since).
    tx(() => st.deleteStaleAll.run(gen));
    totalsAll();
    const now = Date.now();
    status.items = st.count.get().n;
    status.lastFullAt = now;
    setMeta('items', status.items);
    setMeta('last_full_finished', now);
    setMeta('crawl_state', 'done');
    parentPort.postMessage({ type: 'log', msg: `index: full crawl done, ${status.items} items, ${status.errors} errors, ${Math.round((now - gen) / 1000)} s` });
  } catch (e) {
    parentPort.postMessage({ type: 'log', msg: `index: full crawl failed: ${e.message}` });
  } finally {
    status.jobs = status.jobs.filter((j) => j !== job);
    fullJob = null;
    status.state = subRunning ? 'crawling' : 'idle';
    status.current = null;
    post(true);
  }
}

// Below this many indexed entries a refresh re-reads the whole subtree, so changes deep
// inside a folder whose own mtime did not move (a merge into an existing sub-folder) are
// seen too. Bigger subtrees trust unchanged folder mtimes unless the reindex asks for "full".
const DEEP_REFRESH_MAX = Number(process.env.REFRESH_DEEP_MAX_ENTRIES) || 200_000;

async function runSub(p, full = false) {
  const job = { label: p, scanned: 0, incremental: true, deep: full, readDirs: [] };
  status.jobs.push(job);
  if (status.state === 'idle') status.state = 'crawling';
  post(true);
  const gen = Date.now();
  try {
    let exists = true;
    try {
      const s = await fs.lstat(toFs(p));
      exists = s.isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      tx(() => st.deleteSubtree.run(p, p + '/', upper(p)));
      recomputeAncestors(p);
    } else {
      // Make sure the folder's own row (and its parent chain) exists.
      let row = st.byPath.get(p);
      if (!row) {
        const parent = path.posix.dirname(p);
        const prow = st.byPath.get(parent);
        if (!prow && !roots.includes(p)) {
          status.jobs = status.jobs.filter((j) => j !== job);
          return runSub(parent, full);
        }
        const s = await fs.lstat(toFs(p));
        const { id } = st.upsert.get(p, prow ? prow.id : null, path.basename(p), 1, 0, Math.round(s.mtimeMs), 'folder', prow ? prow.depth + 1 : 0, gen);
        row = { id, depth: prow ? prow.depth + 1 : 0 };
      }
      if (!job.deep) job.deep = st.countUnder.get(p + '/', upper(p)).n <= DEEP_REFRESH_MAX;
      await crawl([{ path: p, id: row.id, depth: row.depth }], gen, job);
      // Recursive totals for the whole folder, then every ancestor up to the share.
      totalsSubtree(p);
    }
    status.items = st.count.get().n;
    setMeta('items', status.items);
    parentPort.postMessage({ type: 'reindexed', path: p });
  } catch (e) {
    parentPort.postMessage({ type: 'log', msg: `index: reindex ${p} failed: ${e.message}` });
  } finally {
    status.jobs = status.jobs.filter((j) => j !== job);
    if (!fullJob && !status.jobs.length) {
      status.state = 'idle';
      status.current = null;
    }
    post(true);
  }
}

async function pumpSub() {
  if (subRunning) return;
  subRunning = true;
  while (subJobs.length) {
    const { path: p, full } = subJobs.shift();
    await runSub(p, full);
  }
  subRunning = false;
}

parentPort.on('message', (m) => {
  if (m.type === 'full') runFull();
  else if (m.type === 'reindex') {
    for (const p of m.paths) {
      const q = subJobs.find((j) => j.path === p);
      if (q) q.full = q.full || !!m.full;
      else subJobs.push({ path: p, full: !!m.full });
    }
    pumpSub();
  } else if (m.type === 'status') post(true);
});

// One-time repair of an index written before the subtree-range fix: drop orphaned rows and
// add every folder up again.
if (getMeta('orphans_fixed') !== '1' && status.lastFullAt) {
  const t0 = Date.now();
  status.state = 'totals';
  post(true);
  const removed = dropOrphans();
  if (removed) totalsAll();
  status.state = 'idle';
  setMeta('orphans_fixed', '1');
  status.items = st.count.get().n;
  setMeta('items', status.items);
  parentPort.postMessage({ type: 'log', msg: `index: removed ${removed} orphaned rows, re-added folder totals (${Math.round((Date.now() - t0) / 1000)} s)` });
} else if (!status.lastFullAt) setMeta('orphans_fixed', '1');

parentPort.postMessage({
  type: 'ready',
  fts,
  needsFull:
    getMeta('crawl_state') === 'running' ||
    !status.lastFullAt ||
    Date.now() - status.lastFullAt > workerData.maxAgeHours * 3600_000 ||
    // The places changed (Settings -> Volumes): index the new ones now.
    roots.some((r) => !st.byPath.get(r)),
});
post(true);
