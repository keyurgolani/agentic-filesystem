// Index totals after a refresh or reindex: the folder and every ancestor must add up again,
// moved-away subtrees must leave no rows behind, and "search in this folder" must find names
// that sort after '0'. Runs the real crawler worker against a temporary folder tree.
//   node --test test/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-index-'));
const ROOT = path.join(tmp, 'share');
const DATA = path.join(tmp, 'data');
fs.mkdirSync(ROOT, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.DATA_DIR = DATA;
process.env.NAS_ROOTS = ROOT;
process.env.CRAWL_TIME = '04:44';

const write = (rel, bytes) => {
  const p = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes, 1));
};

/** What the totals of a folder should be, from the disk. */
function actual(dir) {
  let size = 0;
  let files = 0;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) {
      const r = actual(p);
      size += r.size;
      files += r.files;
    } else {
      size += fs.statSync(p).size;
      files += 1;
    }
  }
  return { size, files };
}

let ix;
const events = [];
before(async () => {
  write('backup/Backup/a.txt', 100);
  write('backup/Backup/photos/2019/p1.jpg', 1000);
  write('backup/Backup/photos/2019/p2.jpg', 2000);
  write('backup/Old Backup/Archive/doc.pdf', 300);
  write('backup/Old Backup/Archive/notes/n1.md', 40);
  write('backup/Old Backup/zebra.txt', 5);
  write('incoming/Trip 2024/day1/img1.jpg', 70_000);
  write('incoming/Trip 2024/day1/img2.jpg', 5_000);
  write('incoming/Trip 2024/day2/img3.jpg', 9_000);
  write('incoming/merge/photos/2019/p3.jpg', 4_000);
  ix = await import('../src/indexer.js');
  ix.onIndexEvent((e) => events.push(e));
  ix.startIndexer();
  await waitFor(() => ix.indexStatus().state === 'idle' && ix.indexStatus().lastFullAt);
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(0), 50).unref();
});

async function waitFor(fn, ms = 15_000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function reindex(paths, full = false) {
  const want = new Set(paths);
  const seen = new Set();
  const n = events.length;
  ix.reindex(paths, full);
  await waitFor(() => {
    for (const e of events.slice(n)) if (e.type === 'reindexed') seen.add(e.path);
    return [...want].every((p) => seen.has(p)) && ix.indexStatus().state === 'idle';
  });
}

function assertTotals(rel) {
  const p = rel ? path.join(ROOT, rel) : ROOT;
  const e = ix.indexEntry(p);
  const a = actual(p);
  assert.ok(e, `${rel} is indexed`);
  assert.equal(e.total_size, a.size, `${rel || 'root'} size`);
  assert.equal(e.file_count, a.files, `${rel || 'root'} file count`);
}

test('a full crawl adds every folder up', () => {
  for (const rel of ['', 'backup', 'backup/Backup', 'backup/Backup/photos', 'incoming']) assertTotals(rel);
});

test('moving a folder in: the destination and all its ancestors add up after --refresh', async () => {
  fs.renameSync(path.join(ROOT, 'incoming/Trip 2024'), path.join(ROOT, 'backup/Backup/Trip 2024'));
  await reindex([path.join(ROOT, 'incoming'), path.join(ROOT, 'backup/Backup')]);
  for (const rel of ['', 'backup', 'backup/Backup', 'backup/Backup/Trip 2024', 'incoming']) assertTotals(rel);
});

test('a merge deep inside an existing sub-folder is seen by a refresh of the top folder', async () => {
  // Only backup/Backup/photos/2019 changes; backup/Backup and photos keep their mtime.
  fs.renameSync(path.join(ROOT, 'incoming/merge/photos/2019/p3.jpg'), path.join(ROOT, 'backup/Backup/photos/2019/p3.jpg'));
  await reindex([path.join(ROOT, 'incoming/merge/photos/2019'), path.join(ROOT, 'backup/Backup')]);
  for (const rel of ['', 'backup', 'backup/Backup', 'backup/Backup/photos', 'backup/Backup/photos/2019', 'incoming']) assertTotals(rel);
});

test('a folder moved away leaves no rows behind (names sorting after "0" included)', async () => {
  fs.renameSync(path.join(ROOT, 'backup/Old Backup'), path.join(ROOT, 'incoming/Old Backup'));
  await reindex([path.join(ROOT, 'backup')]);
  // One file per volume (index/<volume>.db; index.layout=per-volume, the default) or the phase 1 index.db.
  const per = path.join(DATA, 'index');
  const file = fs.existsSync(per) ? path.join(per, fs.readdirSync(per).find((n) => n.endsWith('.db'))) : path.join(DATA, 'index.db');
  const db = new DatabaseSync(file);
  const left = db.prepare("SELECT path FROM entries WHERE path LIKE ? ").all(path.join(ROOT, 'backup/Old Backup') + '%');
  const orphans = db
    .prepare('SELECT count(*) AS n FROM entries e WHERE e.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM entries p WHERE p.id = e.parent_id)')
    .get().n;
  db.close();
  assert.deepEqual(left, []);
  assert.equal(orphans, 0);
  await reindex([path.join(ROOT, 'incoming')]);
  for (const rel of ['', 'backup', 'incoming', 'incoming/Old Backup']) assertTotals(rel);
});

test('an explicit full reindex fixes totals however the tree changed', async () => {
  write('backup/Backup/photos/2019/late.jpg', 123);
  write('incoming/Old Backup/Archive/notes/n2.md', 77);
  await reindex([ROOT], true);
  for (const rel of ['', 'backup', 'backup/Backup/photos/2019', 'incoming/Old Backup/Archive/notes']) assertTotals(rel);
});

test('search inside a folder finds names after "0" (range bound)', () => {
  const rows = ix.search({ q: 'zebra', under: path.join(ROOT, 'incoming'), limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, path.join(ROOT, 'incoming/Old Backup/zebra.txt'));
  const none = ix.search({ q: 'zebra', under: path.join(ROOT, 'backup'), limit: 10 });
  assert.equal(none.length, 0);
});
