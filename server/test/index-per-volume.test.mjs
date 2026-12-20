// WP17: one index file per volume. The same 20 searches give the same results as the phase 1 single
// index; a phase 1 index.db keeps serving while the per-volume files are built, then reads switch;
// removing a volume deletes only its file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROBE = new URL('./fixtures/index-probe.mjs', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-ixv-'));
const A = path.join(tmp, 'media');
const B = path.join(tmp, 'homes');
const write = (p, n = 10) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(n, 1));
};
for (const [root, names] of [
  [A, ['Movies/Alien (1979)/Alien.mkv', 'Movies/Heat (1995)/Heat.mkv', 'Music/Album One/01 Intro.flac', 'Music/Album One/02 Song.flac', 'Photos/2019/IMG_0001.JPG', 'Photos/2019/IMG_0002.JPG', 'Photos/2020/beach day.jpg', 'Docs/receipt 2024.pdf', 'Docs/zebra notes.txt']],
  [B, ['alice/Documents/tax 2024.pdf', 'alice/Photos/beach.jpg', 'alice/Music/song.mp3', 'bob/Projects/app/README.md', 'bob/Projects/app/src/main.js', 'bob/receipt.png', 'bob/Movies/Heat.mkv']],
])
  for (const n of names) write(path.join(root, n), 100 + n.length);
const QUERIES = [
  'heat', 'alien', 'album', 'song', 'img', 'beach', 'receipt', 'zebra', 'tax', 'readme', 'main', 'photos', 'movies', 'docs', 'music', 'projects', '2019', '2024', 'intro', 'notes',
].map((q) => ({ q, limit: 100 }));
QUERIES.push({ q: 'beach', under: B, limit: 100 }, { q: 'heat', kind: 'folder', limit: 100 });

const probe = (data, layout, roots, entry) =>
  new Promise((res, rej) =>
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', PROBE], {
      env: { PATH: process.env.PATH, DATA_DIR: data, AFS_VOLUMES: roots.join(','), AFS_VOLUME_MODE: 'folders', AFS_INDEX_LAYOUT: layout, CRAWL_TIME: '04:44', QUERIES: JSON.stringify(QUERIES), ENTRY: entry ?? roots[0] },
      timeout: 60_000,
    }, (err, stdout, stderr) => (err ? rej(new Error(stderr || err.message)) : res(JSON.parse(stdout.trim().split('\n').at(-1))))),
  );

test('20 searches give the same results per volume as in the single index', async () => {
  const one = await probe(path.join(tmp, 'd1'), 'single', [A, B]);
  const per = await probe(path.join(tmp, 'd2'), 'per-volume', [A, B]);
  assert.equal(one.status.layout, 'single');
  assert.equal(per.status.layout, 'per-volume');
  assert.deepEqual(per.status.volumes.sort(), [A, B].map((r) => r.split('/').filter(Boolean).join('-').toLowerCase().replace(/[^a-z0-9_-]+/g, '_')).sort());
  assert.ok(one.results.filter((r) => r.length).length >= 18, 'the queries find things');
  assert.deepEqual(per.results, one.results);
  assert.equal(per.status.items, one.status.items);
  assert.equal(per.entry.total_size, one.entry.total_size, 'folder totals agree');
  assert.ok(fs.existsSync(path.join(tmp, 'd2', 'index')));
  assert.ok(!fs.existsSync(path.join(tmp, 'd2', 'index.db')));
});

test('an old index.db serves while the volume files are built, then reads switch', async () => {
  const d = path.join(tmp, 'd3');
  const one = await probe(d, 'single', [A, B]);
  const per = await probe(d, 'per-volume', [A, B]);
  assert.ok(per.status.switchedAt, 'switched after the build');
  assert.equal(per.status.layout, 'per-volume');
  assert.deepEqual(per.results, one.results);
  assert.ok(fs.existsSync(path.join(d, 'index.db')), 'the old file is left alone');
});

test('removing a volume deletes only its file', async () => {
  const d = path.join(tmp, 'd4');
  await probe(d, 'per-volume', [A, B]);
  const files = () => fs.readdirSync(path.join(d, 'index')).filter((n) => n.endsWith('.db')).sort();
  assert.equal(files().length, 2);
  const keep = files().find((n) => n.includes('media'));
  const before = fs.statSync(path.join(d, 'index', keep)).ino;
  const r = await probe(d, 'per-volume', [A]);
  assert.deepEqual(files(), [keep]);
  assert.equal(fs.statSync(path.join(d, 'index', keep)).ino, before, 'the remaining volume keeps its file');
  assert.ok(r.results.some((x) => x.length));
  fs.rmSync(tmp, { recursive: true, force: true });
});
