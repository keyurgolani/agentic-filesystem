// Claude-first wave 1 (WP-C0, WP-C3, the UI's backend pieces): what an agent may see (levels per place and
// organization, forced Local only for adult folders, Deep per place only), the ledger, your own notes, a folder's
// breakdown by kind from the index, and attributes through the worker (never for protected files).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createContent, rank } from '../src/content.js';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-content-'));
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-content';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const A = () => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' });
let server;
let base;
let log = '';
let fake;
const calls = [];

before(async () => {
  for (const [p, data] of [['docs/a.pdf', '%PDF-1.4'], ['docs/b.docx', 'PK'], ['docs/sheet.xlsx', 'PK'], ['photos/c.jpg', 'x'.repeat(5000)], ['photos/d.png', 'y'.repeat(300)],
    ['notes.txt', 'hello'], ['videos/e.mp4', 'v'.repeat(9000)], ['x/server.key', 'secret']]) {
    fs.mkdirSync(path.dirname(path.join(VOL, p)), { recursive: true });
    fs.writeFileSync(path.join(VOL, p), data);
  }
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fake = http.createServer((req, res) => {
    calls.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/attrs')) return res.end(JSON.stringify({ item: { path: new URL(req.url, 'http://x').searchParams.get('path') }, attrs: [{ key: 'capture_form', value: 'camera' }], labels: [], best: {} }));
    if (req.url.startsWith('/organizers')) return res.end(JSON.stringify({ organizers: [] }));
    if (req.url.startsWith('/page-thumb')) {
      const p = new URL(req.url, 'http://x').searchParams.get('path');
      if (p.endsWith('b.docx')) return ((res.statusCode = 403), res.end(JSON.stringify({ error: 'no preview: sensitive (reads like identity: passport)' })));
      res.setHeader('content-type', 'image/webp');
      return res.end(Buffer.from('RIFF....WEBP'));
    }
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${fake.address().port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && !(await fetch(base + '/api/health').catch(() => null)); i++) await sleep(100);
});
after(async () => {
  server?.kill();
  fake?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
const call = async (h, method, p, body) => {
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('consent levels: Names by default, Samples per organization, Local only wins, Deep only per place (unit)', () => {
  const conn = new DatabaseSync(':memory:');
  conn.exec(fs.readFileSync(new URL('../migrations/010_claude_first.sql', import.meta.url), 'utf8'));
  conn.exec(fs.readFileSync(new URL('../migrations/012_chat_consent.sql', import.meta.url), 'utf8'));
  let t = 1000;
  const c = createContent(conn, { localOnlyWords: '(^|[^a-z])(adult|nsfw)([^a-z]|$)', now: () => t++ });
  const org = { id: 'o0123456789ab', scope: { folders: ['/srv/media/Phone'] } };
  assert.equal(c.effective(org).level, 'names', 'every place starts at Names');
  assert.equal(c.allowed(org, 'samples'), false);
  c.set('organization', org.id, 'samples');
  assert.equal(c.effective(org).level, 'samples');
  assert.equal(c.effective(org).rev, 1);
  c.set('place', '/srv/media/Phone/Private', 'local_only');
  assert.deepEqual(c.effective(org).local_only, ['/srv/media/Phone/Private'], 'a private folder inside is left out');
  c.set('place', '/srv/media', 'local_only');
  assert.equal(c.effective(org).level, 'local_only', 'a Local only place caps every organization in it');
  c.clear('place', '/srv/media');
  const adult = { id: 'o0123456789ac', scope: { folders: ['/srv/media/adult'] } };
  c.set('organization', adult.id, 'samples');
  assert.equal(c.effective(adult).level, 'local_only', 'an adult folder is Local only, whatever is set');
  assert.throws(() => c.set('organization', org.id, 'deep'), /second confirmation/);
  c.set('organization', org.id, 'deep', { deep_confirmed: true });
  assert.equal(c.effective(org).level, 'samples', 'Deep needs its place at Deep too');
  c.set('place', '/srv/media/Phone', 'deep', { deep_confirmed: true });
  assert.equal(c.effective(org).level, 'deep');
  assert.ok(rank('names') < rank('samples') && rank('local_only') < rank('names'));
  // The ledger: rows per derivative; the summary in words.
  c.record(org.id, [{ derivative: 'sheet', file: 'sheet-01.jpg', bytes: 9000, tokens: 1600 }, { derivative: 'sheet_tile', sha1: 'a'.repeat(40), item: '#1', file: 'sheet-01.jpg' },
    { derivative: 'sheet_tile', sha1: 'b'.repeat(40), item: '#2', file: 'sheet-01.jpg' }, { derivative: 'snippet', sha1: 'c'.repeat(40), item: '#3' }], { level: 'samples', rev: 1, agent: 'interactive' });
  const s = c.ledgerSummary(org.id);
  assert.equal(s.line, '2 thumbnails, 1 redacted snippet, 0 originals');
  assert.equal(s.tokens, 1600);
  assert.equal(c.ledgerList(org.id).length, 4);
  assert.equal(c.spend(org.id).limit, null, 'no money cap unless the owner sets one');
});

test('the new routes need a session or the agent token', async () => {
  for (const p of ['/api/v1/consent', '/api/v1/notes?path=' + encodeURIComponent(VOL), '/api/v1/index/breakdown?path=' + encodeURIComponent(VOL), '/api/v1/attrs?path=' + encodeURIComponent(VOL + '/notes.txt')])
    assert.equal((await fetch(base + p)).status, 401, p);
  assert.equal((await fetch(base + '/api/v1/agent/attrs?path=' + encodeURIComponent(VOL + '/notes.txt'))).status, 401);
});

test('your note on a file: one per path, beside Claude\'s notes; agents never write one', async () => {
  const h = await session();
  const p = path.join(VOL, 'docs', 'a.pdf');
  assert.equal((await call(h, 'GET', `/api/v1/notes?path=${encodeURIComponent(p)}`)).body.note, null);
  const put = await call(h, 'PUT', '/api/v1/notes', { path: p, text: 'The signed copy\nScanned at the library' });
  assert.equal(put.status, 200);
  assert.deepEqual([put.body.note.kind, put.body.note.author, put.body.note.title], ['note', 'user:admin', 'The signed copy']);
  const again = await call(h, 'PUT', '/api/v1/notes', { path: p, text: 'The signed copy (v2)' });
  assert.equal(again.body.note.id, put.body.note.id, 'one note per person and path');
  const list = await call(h, 'GET', `/api/v1/annotations?path=${encodeURIComponent(p)}`);
  assert.deepEqual(list.body.annotations.map((a) => [a.kind, a.author]), [['note', 'user:admin']]);
  const agent = await fetch(base + '/api/v1/agent/annotations', { method: 'POST', headers: A(), body: JSON.stringify({ path: p, kind: 'note', key: 'admin', title: 'overwrite' }) });
  assert.equal(agent.status, 400, 'an agent cannot write a person\'s note');
  assert.equal((await call(h, 'PUT', '/api/v1/notes', { path: p, text: '' })).status, 400);
  assert.equal((await call(h, 'DELETE', `/api/v1/notes?path=${encodeURIComponent(p)}`)).body.removed, 1);
  assert.equal((await call(h, 'GET', `/api/v1/notes?path=${encodeURIComponent(p)}`)).body.note, null);
});

test('a folder\'s breakdown by kind, recursively, from the index', async () => {
  const h = await session();
  let b = null;
  for (let i = 0; i < 100 && !b; i++) {
    const r = await call(h, 'GET', `/api/v1/index/breakdown?path=${encodeURIComponent(VOL)}`);
    if (r.status === 200 && r.body.breakdown.files >= 8) b = r.body.breakdown;
    else await sleep(100);
  }
  assert.ok(b, 'the index answered');
  assert.equal(b.files, 8);
  // server.key counts as a document (.key is Keynote's extension too), as the inspector's bands do.
  assert.deepEqual(Object.fromEntries(Object.entries(b.bands).map(([k, v]) => [k, v.files])), { pdf: 1, doc: 2, sheet: 1, image: 2, other: 1, video: 1 });
  assert.equal(b.bands.video.bytes, 9000);
  assert.equal(b.kinds.photos, 5300);
  assert.ok(b.folders >= 4);
  const sub = await call(h, 'GET', `/api/v1/index/breakdown?path=${encodeURIComponent(path.join(VOL, 'photos'))}`);
  assert.equal(sub.body.breakdown.files, 2);
});

test('attributes go through the worker; a protected file\'s are refused', async () => {
  const h = await session();
  const ok = await call(h, 'GET', `/api/v1/attrs?path=${encodeURIComponent(path.join(VOL, 'photos', 'c.jpg'))}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.attrs[0].key, 'capture_form');
  assert.ok(calls.some((u) => u.startsWith('/attrs?path=')));
  const n = calls.length;
  const no = await call(h, 'GET', `/api/v1/attrs?path=${encodeURIComponent(path.join(VOL, 'x', 'server.key'))}`);
  assert.equal(no.status, 403);
  assert.equal(calls.length, n, 'the worker was not asked');
  const agent = await fetch(base + '/api/v1/agent/attrs?sha1=' + 'a'.repeat(40), { headers: A() });
  assert.equal(agent.status, 200);
});

test('place levels over HTTP: Deep needs a second confirmation; the consent card text', async () => {
  const h = await session();
  const d = await call(h, 'GET', '/api/v1/consent');
  assert.equal(d.body.default.level, 'names');
  assert.match(d.body.what.samples.sees[0], /190 px/);
  assert.match(d.body.terms, /Help improve Claude/);
  assert.equal((await call(h, 'PUT', '/api/v1/consent/places', { path: path.join(VOL, 'docs'), level: 'deep' })).status, 400);
  assert.equal((await call({ ...h, 'x-afs-csrf': 'x' }, 'PUT', '/api/v1/consent/places', { path: path.join(VOL, 'docs'), level: 'local_only' })).status, 403);
  const r = await call(h, 'PUT', '/api/v1/consent/places', { path: path.join(VOL, 'docs'), level: 'local_only', why: 'private' });
  assert.equal(r.body.place.level, 'local_only');
  assert.equal((await call(h, 'PUT', '/api/v1/consent/places', { path: path.join(VOL, 'docs'), level: null })).body.places.length, 0);
});

test('first pages of documents come from the worker; never for protected files; a sensitive one is refused', async () => {
  const h = await session();
  const ok = await fetch(base + `/api/v1/thumb?path=${encodeURIComponent(path.join(VOL, 'docs', 'a.pdf'))}`, { headers: h });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/webp');
  assert.equal(Buffer.from(await ok.arrayBuffer()).toString(), 'RIFF....WEBP');
  assert.ok(calls.some((u) => u.startsWith('/page-thumb?') && u.includes('size=256')));
  const no = await fetch(base + `/api/v1/thumb?path=${encodeURIComponent(path.join(VOL, 'docs', 'b.docx'))}`, { headers: h });
  assert.equal(no.status, 403);
  const n = calls.length;
  assert.equal((await fetch(base + `/api/v1/thumb?path=${encodeURIComponent(path.join(VOL, 'x', 'server.key'))}`, { headers: h })).status, 403);
  assert.equal(calls.length, n, 'a protected file never reaches the worker');
  assert.equal((await fetch(base + `/api/v1/thumb?path=${encodeURIComponent(path.join(VOL, 'videos', 'e.mp4'))}`, { headers: h })).status, 415);
});

test('agents never get a thumbnail, a page or a file: those endpoints are the signed-in person\'s', async () => {
  const q = encodeURIComponent(path.join(VOL, 'docs', 'a.pdf'));
  const qi = encodeURIComponent(path.join(VOL, 'photos', 'c.jpg'));
  for (const t of ['agent', 'runner']) {
    const H = { authorization: 'Bearer ' + tok(t) };
    for (const p of [`/api/v1/thumb?path=${qi}`, `/api/v1/thumb?path=${q}`, `/api/v1/file?path=${qi}`, `/api/thumb?path=${qi}`, `/api/photos/jobs/1/photos`])
      assert.equal((await fetch(base + p, { headers: H })).status, 403, `${t} ${p}`);
  }
});
