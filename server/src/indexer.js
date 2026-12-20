// Main-thread side of the index (ARCHITECTURE §10, WP17): one SQLite file and one crawler (a worker
// thread) per volume, index/<volume-id>.db, with search fanned out over them and merged. Removing a
// volume deletes only its file. index.layout=single keeps the phase 1 index.db.
//
// Migration (per-volume with an old index.db and no per-volume files yet): the old index keeps
// serving while every volume's file is built by a full crawl in the background; when all of them
// have finished one, reads switch to them. The old index.db is then left alone (delete it, or set
// AFS_INDEX_LAYOUT=single to go back to it).
import { ALWAYS_EXCLUDED, NAS_ROOTS, volumeId, within } from './volumes.js';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config, settings } from './config.js';

const SINGLE = path.join(config.dataDir, 'index.db');
const INDEX_DIR = path.join(config.dataDir, 'index');
const listeners = new Set();
const reindexWaiters = new Map();
let serving = [];
let building = [];
let layout = 'single';
let switchedAt = null;

export const onIndexEvent = (fn) => listeners.add(fn);
const emit = (ev) => listeners.forEach((fn) => fn(ev));

class Shard {
  constructor(id, dbFile, roots) {
    this.id = id;
    this.dbFile = dbFile;
    this.roots = roots;
    this.worker = null;
    this.rdb = null;
    this.q = null;
    this.fts = true;
    this.status = { state: 'starting', items: 0, lastFullAt: null, scanned: 0, jobs: [] };
    this.stopped = false;
  }

  owns(p) {
    return this.roots.some((r) => within(p, r));
  }

  start(onStatus) {
    if (this.stopped) return;
    const all = config.roots;
    this.worker = new Worker(new URL('./index-worker.js', import.meta.url), {
      workerData: {
        dbFile: this.dbFile,
        roots: this.roots,
        skip: [...config.crawlSkip],
        // Never crawled: the always-excluded paths, and places nested in this one (crawled as their own).
        skipPaths: [...ALWAYS_EXCLUDED, ...all.filter((r) => !this.roots.includes(r) && this.roots.some((o) => r.startsWith(o + '/')))],
        nasRoots: NAS_ROOTS,
        concurrency: config.crawlConcurrency,
        maxAgeHours: config.crawlMaxAgeHours,
      },
    });
    this.worker.on('message', (m) => {
      if (m.type === 'ready') {
        this.fts = m.fts;
        this.openReader();
        if (m.needsFull) this.worker.postMessage({ type: 'full' });
      } else if (m.type === 'status') {
        this.status = m.status;
        onStatus(this);
      } else if (m.type === 'reindexed') {
        emit({ type: 'reindexed', path: m.path });
        const w = reindexWaiters.get(m.path);
        if (w) {
          reindexWaiters.delete(m.path);
          w.forEach((fn) => fn());
        }
      } else if (m.type === 'log') console.log(layout === 'per-volume' && this.id !== 'all' ? m.msg.replace(/^index:/, `index[${this.id}]:`) : m.msg);
    });
    this.worker.on('error', (e) => console.error(`index worker ${this.id} error:`, e));
    this.worker.on('exit', (code) => {
      this.worker = null;
      if (this.stopped) return;
      console.error(`index worker ${this.id} exited (${code}); restarting in 10 s`);
      setTimeout(() => this.start(onStatus), 10_000);
    });
  }

  openReader() {
    if (this.rdb) return;
    const rdb = new DatabaseSync(this.dbFile);
    rdb.exec('PRAGMA query_only = ON; PRAGMA cache_size = -16384;');
    this.rdb = rdb;
    this.q = {
      byPath: rdb.prepare('SELECT * FROM entries WHERE path = ?'),
      childDirs: rdb.prepare('SELECT name, total_size, file_count FROM entries WHERE parent_id = (SELECT id FROM entries WHERE path = ?) AND is_dir = 1'),
      ftsSearch: this.fts
        ? rdb.prepare(`
            SELECT e.*, f.rank AS rank FROM entries_fts f JOIN entries e ON e.id = f.rowid
            WHERE entries_fts MATCH ? AND (? IS NULL OR (e.path >= ? AND e.path < ?))
              AND (? IS NULL OR (CASE WHEN ? = 'folder' THEN e.is_dir = 1 ELSE e.kind = ? END))
            ORDER BY f.rank LIMIT ?`)
        : null,
      likeSearch: rdb.prepare(`
        SELECT e.* FROM entries e
        WHERE e.name LIKE ? ESCAPE '\\' AND (? IS NULL OR (e.path >= ? AND e.path < ?))
          AND (? IS NULL OR (CASE WHEN ? = 'folder' THEN e.is_dir = 1 ELSE e.kind = ? END))
        ORDER BY e.is_dir DESC, length(e.name) LIMIT ?`),
    };
  }

  stop() {
    this.stopped = true;
    try {
      this.rdb?.close();
    } catch {}
    this.rdb = null;
    this.q = null;
    this.worker?.terminate();
  }
}

const shardFile = (id) => path.join(INDEX_DIR, `${id}.db`);
const lastFull = (file) => {
  if (!fs.existsSync(file)) return null;
  try {
    const d = new DatabaseSync(file, { readOnly: true });
    const r = d.prepare("SELECT value FROM meta WHERE key = 'last_full_finished'").get();
    d.close();
    return Number(r?.value) || null;
  } catch {
    return null;
  }
};

/** Drop the files of volumes that are no longer configured (removing a volume deletes only its DB). */
function pruneShards(ids) {
  let names = [];
  try {
    names = fs.readdirSync(INDEX_DIR);
  } catch {
    return [];
  }
  const gone = [];
  for (const n of names) {
    const m = /^(.+)\.db(-wal|-shm)?$/.exec(n);
    if (m && !ids.has(m[1])) {
      fs.rmSync(path.join(INDEX_DIR, n), { force: true });
      if (!m[2]) gone.push(m[1]);
    }
  }
  if (gone.length) console.log(`index: removed the files of volumes no longer configured: ${gone.join(', ')}`);
  return gone;
}

function onStatus() {
  emit({ type: 'status', status: indexStatus() });
  if (building.length && building.every((s) => s.status.lastFullAt)) switchToBuilt();
}

function switchToBuilt() {
  const old = serving;
  serving = building;
  building = [];
  switchedAt = Date.now();
  for (const s of old) s.stop();
  console.log(`index: switched to one index per volume (${serving.length} files in index/); the old index.db is no longer used and can be deleted`);
  emit({ type: 'status', status: indexStatus() });
}

export function startIndexer() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  layout = settings.get('index.layout');
  if (layout === 'single') {
    serving = [new Shard('all', SINGLE, config.roots)];
  } else {
    fs.mkdirSync(INDEX_DIR, { recursive: true });
    const per = config.roots.map((r) => new Shard(volumeId(r), shardFile(volumeId(r)), [r]));
    pruneShards(new Set(per.map((s) => s.id)));
    const allBuilt = per.every((s) => lastFull(s.dbFile));
    if (!allBuilt && lastFull(SINGLE)) {
      console.log(`index: building one index per volume (${per.length}) in the background; the old index.db serves until they are done`);
      serving = [new Shard('all', SINGLE, config.roots)];
      building = per;
    } else serving = per;
  }
  for (const s of [...serving, ...building]) s.start(onStatus);
  scheduleNightly();
}

/** The status of what serves reads, summed over the volumes; `migration` while new files are built. */
export function indexStatus() {
  const ss = serving.map((s) => s.status);
  const anyState = (st) => ss.some((s) => s.state === st);
  const out = {
    state: anyState('crawling') ? 'crawling' : anyState('totals') ? 'totals' : anyState('starting') ? 'starting' : 'idle',
    items: ss.reduce((a, s) => a + (s.items || 0), 0),
    lastFullAt: ss.length && ss.every((s) => s.lastFullAt) ? Math.min(...ss.map((s) => s.lastFullAt)) : null,
    scanned: ss.reduce((a, s) => a + (s.scanned || 0), 0),
    dirs: ss.reduce((a, s) => a + (s.dirs || 0), 0),
    errors: ss.reduce((a, s) => a + (s.errors || 0), 0),
    current: ss.find((s) => s.current)?.current ?? null,
    jobs: ss.flatMap((s) => s.jobs || []),
    layout: serving.length === 1 && serving[0].id === 'all' ? 'single' : 'per-volume',
    volumes: serving.map((s) => ({ id: s.id, root: s.roots.length === 1 ? s.roots[0] : null, state: s.status.state, items: s.status.items, lastFullAt: s.status.lastFullAt })),
  };
  if (building.length) out.migration = { building: building.length, done: building.filter((s) => s.status.lastFullAt).length, items: building.reduce((a, s) => a + (s.status.items || s.status.scanned || 0), 0) };
  if (switchedAt) out.switchedAt = switchedAt;
  return out;
}

const owner = (p, list = serving) =>
  list.filter((s) => s.owns(p)).sort((a, b) => Math.max(...b.roots.filter((r) => within(p, r)).map((r) => r.length)) - Math.max(...a.roots.filter((r) => within(p, r)).map((r) => r.length)))[0] ?? null;

/** Re-crawl folders. `full` walks every sub-folder even when its mtime is unchanged. */
export function reindex(paths, full = false) {
  for (const list of [serving, building]) {
    const by = new Map();
    for (const p of paths) {
      const s = owner(p, list);
      if (s) by.set(s, [...(by.get(s) ?? []), p]);
    }
    for (const [s, ps] of by) s.worker?.postMessage({ type: 'reindex', paths: ps, full });
  }
}

export function runFullCrawl() {
  for (const s of [...serving, ...building]) s.worker?.postMessage({ type: 'full' });
}

function scheduleNightly() {
  const [h, m] = config.crawlTime.split(':').map((x) => Number.parseInt(x, 10));
  const now = new Date();
  const next = new Date(now);
  next.setHours(Number.isFinite(h) ? h : 3, Number.isFinite(m) ? m : 30, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    runFullCrawl();
    scheduleNightly();
  }, next - now).unref();
}

/** name -> { totalSize, fileCount } for the sub-folders of `dir`, from the index. */
export function folderTotals(dir) {
  const out = new Map();
  const s = owner(dir);
  if (!s?.q) return out;
  try {
    for (const r of s.q.childDirs.all(dir)) out.set(r.name, { totalSize: r.total_size, fileCount: r.file_count });
  } catch {
    /* index busy or missing: listing works without it */
  }
  return out;
}

let photoCache = { at: 0, rows: null };
/**
 * Folders holding photo-sized images (>= 150 KB), counted with everything below them, for
 * the Photos folder picker. [{ path, photos, bytes }], cached for 15 minutes.
 */
export function photoFolderCounts() {
  if (photoCache.rows && Date.now() - photoCache.at < 15 * 60_000) return photoCache.rows;
  let leaves = [];
  for (const s of serving) {
    if (!s.rdb) continue;
    try {
      leaves = leaves.concat(
        s.rdb
          .prepare(
            `SELECT p.path AS path, count(*) AS n, sum(e.size) AS bytes FROM entries e JOIN entries p ON p.id = e.parent_id
             WHERE e.is_dir = 0 AND e.kind = 'image' AND e.size >= 150000 GROUP BY e.parent_id`,
          )
          .all(),
      );
    } catch {
      /* skip a busy volume */
    }
  }
  const agg = new Map();
  for (const l of leaves) {
    let cur = l.path;
    for (let i = 0; i < 8 && cur && cur !== '/'; i++) {
      const a = agg.get(cur) ?? { path: cur, photos: 0, bytes: 0, direct: 0 };
      a.photos += l.n;
      a.bytes += l.bytes;
      if (i === 0) a.direct = l.n;
      agg.set(cur, a);
      if (config.roots.includes(cur)) break;
      cur = path.posix.dirname(cur);
    }
  }
  photoCache = { at: Date.now(), rows: [...agg.values()] };
  return photoCache.rows;
}

let statsCache = { at: 0, key: '', data: null, running: null };
/**
 * Home's statistics (index-stats.js in a worker thread, never on the main thread): space by kind per place and a
 * quick scan of likely folders. Cached for 15 minutes; a stale answer comes back at once while a fresh one is made.
 * Resolves to null only the very first time, while the first scan runs (Home shows placeholders).
 */
export function homeStats(extra = [], { wait = 0 } = {}) {
  const key = [...extra].sort().join('|');
  const fresh = statsCache.data && Date.now() - statsCache.at < 15 * 60_000 && statsCache.key === key;
  if (!fresh && !statsCache.running) {
    const shards = serving.filter((s) => s.status.lastFullAt || s.status.items).map((s) => ({ dbFile: s.dbFile, roots: s.roots }));
    statsCache.running = new Promise((resolve) => {
      const w = new Worker(new URL('./index-stats.js', import.meta.url), {
        workerData: { shards, candidates: extra, names: ['Downloads', 'Desktop', 'Camera Uploads', 'Camera Roll', 'DCIM', 'Camera', 'Pictures', 'Photos', 'Documents', 'Scans', 'Inbox', 'Unsorted'] },
      });
      const done = (data) => {
        statsCache = { at: Date.now(), key, data: data ?? statsCache.data, running: null };
        resolve(statsCache.data);
      };
      w.once('message', done);
      w.once('error', () => done(null));
      w.once('exit', () => statsCache.running && done(null));
    });
  }
  if (statsCache.data) return Promise.resolve(statsCache.data);
  if (!wait) return Promise.resolve(null);
  return Promise.race([statsCache.running, new Promise((r) => setTimeout(() => r(null), wait))]);
}

const breakdowns = new Map();
/**
 * A folder's recursive breakdown by kind from the index (index-breakdown.js in a worker thread): files and bytes per
 * band (the inspector's "What's inside") and bytes per Home kind group. Cached per folder until its indexed totals
 * change (and at least 10 minutes for a place, whose totals move during every crawl). null when no index covers it.
 */
export function breakdown(p, { fresh = false } = {}) {
  const s = owner(p);
  if (!s?.rdb) return Promise.resolve(null);
  const e = indexEntry(p);
  if (!e || !e.is_dir) return Promise.resolve(null);
  const key = `${e.total_size}|${e.file_count}`;
  const hit = breakdowns.get(p);
  const isRoot = config.roots.includes(p);
  if (hit && !fresh && (hit.key === key || (isRoot && Date.now() - hit.at < 10 * 60_000))) return hit.data instanceof Promise ? hit.data : Promise.resolve(hit.data);
  const data = new Promise((resolve) => {
    const w = new Worker(new URL('./index-breakdown.js', import.meta.url), { workerData: { dbFile: s.dbFile, path: p } });
    const done = (d) => {
      const v = d && !d.error ? { ...d, at: Date.now(), source: 'index' } : null;
      if (v) breakdowns.set(p, { key, at: Date.now(), data: v });
      else breakdowns.delete(p);
      if (breakdowns.size > 500) breakdowns.delete(breakdowns.keys().next().value);
      resolve(v);
    };
    w.once('message', done);
    w.once('error', () => done(null));
  });
  breakdowns.set(p, { key, at: Date.now(), data });
  return data;
}

/** A breakdown already made (or null, starting one): Home's place meters never wait for a big place to be added up. */
export function breakdownIfReady(p) {
  const hit = breakdowns.get(p);
  const ready = hit && !(hit.data instanceof Promise) ? hit.data : null;
  if (!ready || Date.now() - hit.at > 10 * 60_000) void breakdown(p);
  return ready;
}

/**
 * How many files under `folders` the index saw change after `since` (ms), up to `limit`: an organization whose
 * proposal is older than that is stale (the applier's pre-conditions would skip those files).
 */
export function changedSince(folders, since, limit = 1000) {
  let n = 0;
  for (const f of folders) {
    const base = f.replace(/\/+$/, '');
    const s = owner(base);
    if (!s?.rdb) continue;
    try {
      const r = s.rdb
        .prepare('SELECT count(*) AS n FROM (SELECT 1 FROM entries WHERE path >= ? AND path < ? AND is_dir = 0 AND mtime > ? LIMIT ?)')
        .get(base + '/', base + '0', since, limit);
      n += r?.n ?? 0;
    } catch {
      /* a busy index: not stale this time */
    }
  }
  return n;
}

export function indexEntry(p) {
  const s = owner(p);
  if (!s?.q) return null;
  try {
    return s.q.byPath.get(p) ?? null;
  } catch {
    return null;
  }
}

function ftsQuery(text) {
  const terms = text.normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 8);
  return terms.length ? terms.map((t) => `"${t}"*`).join(' AND ') : null;
}

/** Search names over the volumes (only those that overlap `under`), merged by rank. */
export function search({ q: text, kind, under, limit }) {
  const k = kind || null;
  // Paths inside folder `under` sort in [under + '/', under + '0'): '0' is the byte after '/'.
  const base = under ? under.replace(/\/+$/, '') : null;
  const u = base ? base + '/' : null;
  const uEnd = base ? base + '0' : null;
  const lim = Math.min(Math.max(limit || 100, 1), 500);
  const match = ftsQuery(text);
  const shards = serving.filter((s) => s.q && (!base || s.owns(base) || s.roots.some((r) => within(r, base))));
  let rows = [];
  if (match) {
    for (const s of shards) {
      if (!s.q.ftsSearch) continue;
      try {
        rows = rows.concat(s.q.ftsSearch.all(match, u, u, uEnd, k, k, k, lim));
      } catch {
        /* a bad match expression: the LIKE search below */
      }
    }
    rows.sort((a, b) => a.rank - b.rank);
  }
  if (!rows.length && text.trim().length >= 2) {
    const like = '%' + text.trim().replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    for (const s of shards) rows = rows.concat(s.q.likeSearch.all(like, u, u, uEnd, k, k, k, lim));
    rows.sort((a, b) => b.is_dir - a.is_dir || a.name.length - b.name.length);
  }
  return rows.slice(0, lim).map(({ rank, ...r }) => r);
}
