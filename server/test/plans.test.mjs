// WP5: server-written plans, approvals bound to the plan's sha256, scoped tokens, the applier API,
// the data split (init migration) and plans from before phase 3. The worker is a fake; the server,
// the init script and afs-apply (Python) are real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const SRC = path.join(REPO, 'server/src/index.js');
const APPLY = path.join(REPO, 'applier/bin/afs-apply');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-plans-'));
const VOL = path.join(tmp, 'vol');
const HOME = path.join(tmp, 'deploy');
const DATA = path.join(HOME, 'data');
const STATE = path.join(tmp, 'state');
const PW = 'test-only-password-2';
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

let worker;
let child;
let base;
let log = '';
let draftN = 0;
const drafts = [];
function makeDraft() {
  draftN++;
  const id = 'p' + String(draftN).padStart(12, '0').slice(-12).replace(/[^0-9a-f]/g, 'a');
  const a = path.join(VOL, 'inbox', `a${draftN}.txt`);
  fs.writeFileSync(a, `file ${draftN}`);
  const st = fs.statSync(a);
  const d = { version: 3, id, organizer: 'files', title: `Tidy ${draftN}`, folder: path.join(VOL, 'inbox'), stamp: '2026-11-21', counts: { Docs: 1 },
    text: `Organize files: ${draftN}`, ops: [{ op: 'move', src: a, dst: path.join(VOL, 'inbox', 'Docs', `a${draftN}.txt`), pre: { size: st.size, mtime_ms: Math.floor(st.mtimeMs) } }] };
  drafts.push(d);
  return d;
}

async function startServer(env = {}) {
  const port = await freePort();
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SRC], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: worker.url, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(base + '/api/health')).status) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
}
const stopServer = () => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); });

before(async () => {
  fs.mkdirSync(path.join(VOL, 'inbox'), { recursive: true });
  const wport = await freePort();
  worker = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && /^\/organize\/runs\/\d+\/plan$/.test(req.url)) {
        const d = makeDraft();
        res.end(JSON.stringify({ plan: { id: d.id, folder: d.folder, saved: true }, draft: d }));
      } else res.end('{"ok":true}');
    });
  }).listen(wport, '127.0.0.1');
  worker.url = `http://127.0.0.1:${wport}`;
  // The init script prepares the split data folder (as a normal user here).
  const r = await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: (fs.mkdirSync(DATA, { recursive: true }), DATA) } });
  assert.equal(r.code, 0, r.stderr);
  await startServer();
});
after(async () => {
  await stopServer().catch(() => {});
  worker.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, csrf, h: { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf } };
}
const applier = (args, env = {}) =>
  run('python3', [APPLY, ...args], { env: { PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base, AFS_WRITABLE_VOLUMES: VOL, AFS_RECYCLE: 'volume', AFS_STATE_DIR: STATE, ...env } });

test('a send stores the plan (server-written, canonical) and approves it; the agent token can’t approve', async () => {
  const s = await session();
  const sent = await fetch(base + '/api/organize/runs/1/send', { method: 'POST', headers: s.h, body: '{}' });
  assert.equal(sent.status, 201, log);
  const { plan, mode } = await sent.json();
  assert.equal(mode, 'auto');
  const file = path.join(DATA, 'server', 'plans', plan.id + '.json');
  assert.ok(fs.existsSync(file), 'the server wrote the plan');
  const meta = (await (await fetch(`${base}/api/v1/plans/${plan.id}`, { headers: s.h })).json()).plan;
  assert.equal(meta.state, 'approved');
  assert.equal(meta.approved, true);
  assert.equal(meta.approval.via, 'ui');
  // Without the CSRF token, or with a token instead of a session: refused.
  const { 'x-afs-csrf': _, ...noCsrf } = s.h;
  assert.equal((await fetch(base + '/api/organize/runs/1/send', { method: 'POST', headers: noCsrf, body: '{}' })).status, 403);
  for (const t of ['agent', 'applier']) {
    const r = await fetch(`${base}/api/v1/plans/${plan.id}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + tok(t), 'content-type': 'application/json', Origin: base }, body: '{}' });
    assert.equal(r.status, 403, `${t} token on approve`);
  }
  assert.equal((await fetch(base + '/api/v1/settings/applier.mode', { method: 'PUT', headers: { authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' }, body: '{"value":"agent"}' })).status, 403, 'agent token on settings');
  // Each token works only in its own area.
  assert.equal((await fetch(base + '/api/v1/applier/plans', { headers: { authorization: 'Bearer ' + tok('agent') } })).status, 403);
  assert.equal((await fetch(base + '/api/agent/pending', { headers: { authorization: 'Bearer ' + tok('applier') } })).status, 403);
  const list = await (await fetch(base + '/api/v1/applier/plans', { headers: { authorization: 'Bearer ' + tok('applier') } })).json();
  assert.ok(list.plans.some((p) => p.id === plan.id));
});

test('afs-apply refuses a plan changed after approval, and applies the approved bytes', async () => {
  const s = await session();
  const { plan } = await (await fetch(base + '/api/organize/runs/1/send', { method: 'POST', headers: s.h, body: '{}' })).json();
  const file = path.join(DATA, 'server', 'plans', plan.id + '.json');
  const good = fs.readFileSync(file);
  // One byte changed after approval (the destination folder's name).
  fs.writeFileSync(file, Buffer.from(good.toString('utf8').replace('/Docs/', '/Dock/'), 'utf8'));
  let r = await applier([plan.id]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /changed after it was approved/);
  fs.writeFileSync(file, good);
  r = await applier([plan.id, '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  r = await applier([plan.id]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const d = drafts.find((x) => x.id === plan.id);
  assert.ok(fs.existsSync(d.ops[0].dst));
  const meta = (await (await fetch(`${base}/api/v1/plans/${plan.id}`, { headers: s.h })).json()).plan;
  assert.equal(meta.state, 'applied');
  const moves = await (await fetch(`${base}/api/internal/plans/${plan.id}/moves`, { headers: { 'x-afs-token': tok('worker') } })).json();
  assert.deepEqual(moves.moves.map((m) => m.dst), [d.ops[0].dst], 'the worker can follow the move');
  r = await applier(['undo', plan.id]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(d.ops[0].src));
  assert.equal((await (await fetch(`${base}/api/v1/plans/${plan.id}`, { headers: s.h })).json()).plan.state, 'undone');
});

test('an unapproved plan is not applied; --file needs --dry-run', async () => {
  const id = 'p00000000dead';
  const r = await applier([id]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /404|not found/);
  const fp = path.join(tmp, 'evil.json');
  fs.writeFileSync(fp, JSON.stringify({ version: 3, id, organizer: 'files', stamp: '2026-11-21', folder: VOL, ops: [] }));
  const f = await applier([id, '--file', fp]);
  assert.equal(f.code, 1);
  assert.match(f.stderr, /only with --dry-run/);
});

test('data split: the worker’s compose service never mounts data/server', () => {
  const text = fs.readFileSync(path.join(REPO, 'compose.yaml'), 'utf8');
  const w = text.slice(text.indexOf('\n  worker:'));
  const vols = w.slice(w.indexOf('volumes:'), w.indexOf('depends_on:'));
  assert.match(vols, /\/data\/worker/);
  assert.doesNotMatch(vols, /server/, 'no data/server mount in the worker');
});

test('init migrates a phase 1/2 data folder by renames, writes MIGRATED, and is idempotent', async () => {
  const d = path.join(tmp, 'legacy');
  fs.mkdirSync(path.join(d, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(d, 'plans'));
  fs.mkdirSync(path.join(d, 'photos', 'thumbs'), { recursive: true });
  for (const [f, c] of [['app.db', 'A'], ['index.db', 'I'], ['index.db-wal', 'W'], ['volumes.json', '{}'], ['agent.token', 'agent-secret\n'], ['worker.token', 'worker-secret\n'], ['plans/pabcdef.json', '{}'], ['photos/photos.db', 'P'], ['thumbs/x.webp', 'T'], ['stray.txt', 's']])
    fs.writeFileSync(path.join(d, f), c);
  const ino = fs.statSync(path.join(d, 'index.db')).ino;
  let r = await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: d } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'server/app.db'), 'utf8'), 'A');
  assert.equal(fs.statSync(path.join(d, 'server/index.db')).ino, ino, 'a rename, not a copy');
  assert.equal(fs.readFileSync(path.join(d, 'server/secrets/agent.token'), 'utf8'), 'agent-secret\n', 'the agent token keeps its value');
  assert.equal(fs.readFileSync(path.join(d, 'worker/worker.token'), 'utf8'), 'worker-secret\n', 'the worker gets a copy of its token');
  assert.ok(fs.existsSync(path.join(d, 'server/secrets/applier.token')));
  assert.equal(fs.statSync(path.join(d, 'server/secrets')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(d, 'server/secrets/applier.token')).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(path.join(d, 'worker/photos/photos.db')) && fs.existsSync(path.join(d, 'server/plans/pabcdef.json')));
  const mark = JSON.parse(fs.readFileSync(path.join(d, 'MIGRATED'), 'utf8'));
  assert.equal(mark.moved.length, 9);
  assert.deepEqual(mark.left, ['stray.txt']);
  r = await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: d } });
  assert.equal(r.code, 0, 'a second run changes nothing');
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'MIGRATED'), 'utf8')).at, mark.at);
  // A half-migrated folder with a file in both places stops for a person to look.
  const c = path.join(tmp, 'conflict');
  fs.mkdirSync(path.join(c, 'server'), { recursive: true });
  fs.writeFileSync(path.join(c, 'app.db'), 'old');
  fs.writeFileSync(path.join(c, 'server/app.db'), 'new');
  r = await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: c } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /both app.db and server\/app.db exist/);
});

test('an old plan (phase 1/2 file, sent before the split) still applies after the migration', async () => {
  await stopServer();
  // A v2 photos plan written by the old worker, and the thread its send created.
  const id = 'p1a2b3c';
  const src = path.join(VOL, 'inbox', 'old.jpg');
  fs.writeFileSync(src, 'old photo');
  const plan = { version: 2, id, organizer: 'photos', title: 'Sort photos in inbox', folder: path.join(VOL, 'inbox'), roots: [VOL], stamp: '2026-11-20',
    ops: [{ op: 'move', src, dst: path.join(VOL, 'inbox', 'Food', 'old.jpg'), bundle: 1, size: 9 }], counts: { Food: 1 }, summary: {}, text: 'Sort 1 photo' };
  fs.writeFileSync(path.join(DATA, 'server', 'plans', id + '.json'), JSON.stringify(plan, null, 1));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'server', 'app.db'));
  const now = Date.now();
  const t = db.prepare("INSERT INTO threads (title, status, created_at, updated_at) VALUES ('Sort photos', 'seen', ?, ?) RETURNING id").get(now, now);
  db.prepare("INSERT INTO messages (thread_id, role, text, selection, action, created_at, delivered_at) VALUES (?, 'user', 'Sort', '[]', ?, ?, ?)")
    .run(t.id, JSON.stringify({ type: 'apply_plan', plan: id, organizer: 'photos', folder: plan.folder, counts: plan.counts }), now, now);
  db.close();
  await startServer();
  assert.match(log, /imported 1 plan file/);
  const s = await session();
  const meta = (await (await fetch(`${base}/api/v1/plans/${id}`, { headers: s.h })).json()).plan;
  assert.equal(meta.state, 'approved');
  assert.equal(meta.approval.via, 'migration');
  const list = await (await fetch(base + '/api/v1/applier/plans', { headers: { authorization: 'Bearer ' + tok('applier') } })).json();
  assert.ok(!list.plans.some((p) => p.id === id), 'the service never auto-applies a migrated plan; Claude or the owner runs it');
  const r = await applier([id]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(VOL, 'inbox', 'Food', 'old.jpg')));
});
