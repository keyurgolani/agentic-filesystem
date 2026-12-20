// WP16: the applier service (afs-apply serve) and applier.mode. Auto mode: a drag and drop or a
// trash in the app becomes an approved plan that the service applies within seconds, with an undo
// log and a completed thread, and no agent is offered it. Agent mode ("Send every change through
// Claude"): the same action goes to the agent queue with its plan id, and the service leaves it.
// Stopping the service part way through a plan and starting it again resumes it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const APPLY = path.join(REPO, 'applier/bin/afs-apply');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-svc-'));
const VOL = path.join(tmp, 'vol');
const HOME = path.join(tmp, 'deploy');
const DATA = path.join(HOME, 'data');
const STATE = path.join(tmp, 'state');
const PW = 'test-only-password-3';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
let server;
let base;
let log = '';
let listener;
let listenOut = '';
const services = [];
const appEnv = () => ({ PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base, AFS_WRITABLE_VOLUMES: VOL, AFS_RECYCLE: 'volume', AFS_STATE_DIR: STATE });

function startService(extra = {}) {
  const p = spawn('python3', [APPLY, 'serve', '--poll', '1'], { env: { ...appEnv(), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', (d) => (p.out += d));
  p.stderr.on('data', (d) => (p.out += d));
  services.push(p);
  return p;
}
// A process that has exited has an exitCode, or a signalCode when a signal ended it (then exitCode stays null).
const exited = (p) => p.exitCode != null || p.signalCode != null;
const stop = (p, sig = 'SIGTERM') => new Promise((r) => { if (exited(p)) return r(); p.once('exit', r); p.kill(sig); });
async function until(fn, ms = 8000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return Date.now() - t0;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  fs.mkdirSync(path.join(VOL, 'inbox'), { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(base + '/api/health').catch(() => null))?.status, 10000, 'the server');
  listener = spawn(process.execPath, [path.join(REPO, 'cli/bin/afs-listen')], { env: { PATH: process.env.PATH, AFS_URL: base, AFS_HOME: HOME }, stdio: ['ignore', 'pipe', 'pipe'] });
  listener.stdout.on('data', (d) => (listenOut += d));
  await sleep(500);
});
after(async () => {
  for (const p of services) await stop(p, 'SIGKILL');
  listener?.kill();
  await stop(server);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
const post = async (h, action, text = '') => fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify({ action, text }) });
const thread = async (h, id) => (await fetch(`${base}/api/threads/${id}`, { headers: h })).json();
const files = (n, dir) => Array.from({ length: n }, (_, i) => {
  const p = path.join(VOL, dir, `f${String(i).padStart(3, '0')}.txt`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `content ${i}`);
  return p;
});

test('auto mode: approving a drop in the app applies it within 5 s, without Claude', async () => {
  const h = await session();
  const svc = startService();
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the service to connect');
  const health = await (await fetch(base + '/api/threads', { headers: h })).json();
  assert.equal(health.applierOnline, true);
  assert.equal(health.applierMode, 'auto');
  const [a, b] = files(2, 'inbox/drop');
  fs.mkdirSync(path.join(VOL, 'Docs'));
  const t0 = Date.now();
  const r = await post(h, { type: 'move', sources: [a, b], dest: path.join(VOL, 'Docs') });
  assert.equal(r.status, 201, log);
  const { thread: t, plan } = await r.json();
  assert.match(plan, /^p[0-9a-f]{12}$/);
  await until(() => fs.existsSync(path.join(VOL, 'Docs', 'f000.txt')) && fs.existsSync(path.join(VOL, 'Docs', 'f001.txt')), 5000, 'the move');
  assert.ok(Date.now() - t0 < 5000);
  await until(async () => (await thread(h, t.id)).thread.status === 'done', 5000, 'the thread to finish');
  const th = await thread(h, t.id);
  assert.match(th.messages.at(-1).text, /Applied plan `p[0-9a-f]{12}`: moved 2 items\./);
  assert.match(th.messages.at(-1).text, /Undo: `afs-apply undo p[0-9a-f]{12}` on the host\./, 'a host service: the host command (a container gets docker compose exec)');
  assert.ok(th.messages[0].delivered_at, 'never offered to an agent');
  assert.doesNotMatch(listenOut, new RegExp(`thread=${t.id} `), 'the listener did not print it');
  // The undo log is in the applier's state folder, and undo puts the files back.
  assert.ok(fs.readdirSync(STATE).some((n) => n.endsWith('-' + plan)));
  const u = await run('python3', [APPLY, 'undo', plan], { env: appEnv() });
  assert.equal(u.code, 0, u.stdout + u.stderr);
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
  // Trash is a recycle into <volume>/.afs-recycle.
  const r2 = await post(h, { type: 'trash', sources: [a] });
  const { plan: p2 } = await r2.json();
  await until(() => !fs.existsSync(a), 5000, 'the trash');
  assert.ok(fs.readdirSync(path.join(VOL, '.afs-recycle')).some((n) => n.endsWith('-' + p2)));
  await stop(svc);
});

test('agent mode: the same action goes to Claude with its plan id; the service leaves it', async () => {
  const h = await session();
  const set = await fetch(base + '/api/v1/settings/applier.mode', { method: 'PUT', headers: h, body: '{"value":"agent"}' });
  assert.equal(set.status, 200);
  const svc = startService();
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the service to connect');
  const [c] = files(1, 'inbox/rename');
  const r = await post(h, { type: 'rename', source: c, newName: 'renamed.txt' });
  assert.equal(r.status, 201, log);
  const { thread: t, plan } = await r.json();
  await until(() => new RegExp(`AFS thread=${t.id} msg=\\d+ kind=rename items=1 plan=${plan} `).test(listenOut), 5000, 'the listener line');
  await sleep(2500);
  assert.ok(fs.existsSync(c), 'the service did not apply it');
  // Claude applies it with afs-apply (the approval is the user's rename in the app).
  const a = await run('python3', [APPLY, plan], { env: appEnv() });
  assert.equal(a.code, 0, a.stdout + a.stderr);
  assert.ok(fs.existsSync(path.join(path.dirname(c), 'renamed.txt')));
  await fetch(base + '/api/v1/settings/applier.mode', { method: 'PUT', headers: h, body: '{"value":null}' });
  await stop(svc);
});

test('stopping the service part way through a plan and starting it again resumes it', async () => {
  const h = await session();
  const srcs = files(24, 'inbox/many');
  fs.mkdirSync(path.join(VOL, 'Many'));
  const slow = startService({ AFS_TEST_RENAME_DELAY_MS: '150' });
  await until(() => slow.out.includes('connected to the applier stream'), 8000, 'the service to connect');
  const { thread: t, plan } = await (await post(h, { type: 'move', sources: srcs, dest: path.join(VOL, 'Many') })).json();
  await until(() => fs.readdirSync(path.join(VOL, 'Many')).length >= 4, 8000, 'a few moves');
  await stop(slow, 'SIGTERM');
  const moved = fs.readdirSync(path.join(VOL, 'Many')).length;
  assert.ok(moved > 0 && moved < 24, `stopped part way (${moved} of 24)`);
  assert.match(slow.out, /stopped part way/);
  const meta = (await (await fetch(`${base}/api/v1/plans/${plan}`, { headers: h })).json()).plan;
  assert.equal(meta.state, 'applying', 'left for the next start');
  const svc = startService();
  await until(() => fs.readdirSync(path.join(VOL, 'Many')).length === 24, 8000, 'the rest');
  await until(async () => (await thread(h, t.id)).thread.status === 'done', 5000, 'the thread');
  assert.ok(srcs.every((s) => !fs.existsSync(s)));
  assert.match((await thread(h, t.id)).messages.at(-1).text, /moved 24 items|moved \d+ items; \d+ already done/);
  await stop(svc);
});

test('with no applier running, an approval waits and the thread says so', async () => {
  const h = await session();
  const [d] = files(1, 'inbox/wait');
  const { thread: t } = await (await post(h, { type: 'trash', sources: [d] })).json();
  const th = await thread(h, t.id);
  assert.equal(th.thread.status, 'working');
  assert.match(th.messages.at(-1).text, /Waiting for the applier service/);
  const svc = startService();
  await until(() => !fs.existsSync(d), 8000, 'the waiting plan');
  await stop(svc);
});

test('a plan applied with afs-apply on the host (not the service) still finishes its thread', async () => {
  const h = await session();
  const [d] = files(1, 'inbox/cli');
  const { thread: t, plan } = await (await post(h, { type: 'trash', sources: [d] })).json();
  assert.equal((await thread(h, t.id)).thread.status, 'working');
  const a = await run('python3', [APPLY, plan], { env: appEnv() });
  assert.equal(a.code, 0, a.stdout + a.stderr);
  const th = await thread(h, t.id);
  assert.equal(th.thread.status, 'done', 'not left "working" after a CLI run');
  assert.match(th.messages.at(-1).text, /Applied plan `p[0-9a-f]{12}`: recycled 1 item\./);
  assert.equal(th.messages.filter((m) => m.role === 'system').length, 1, 'the status line updated in place');
  assert.deepEqual(th.messages.at(-1).action, { type: 'plan_status', plan });
});

test('Undo in the app: the service puts the files back and the thread says undone', async () => {
  const h = await session();
  const svc = startService();
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the service to connect');
  const [a, b] = files(2, 'inbox/undo');
  fs.mkdirSync(path.join(VOL, 'Undo'), { recursive: true });
  const { thread: t, plan } = await (await post(h, { type: 'move', sources: [a, b], dest: path.join(VOL, 'Undo') })).json();
  await until(async () => (await thread(h, t.id)).thread.status === 'done', 5000, 'the move');
  const meta = (await (await fetch(`${base}/api/v1/plans/${plan}`, { headers: h })).json()).plan;
  assert.equal(meta.undoable, true);
  assert.equal(meta.undo_online, true);
  // Only a signed-in session with the CSRF token may ask.
  const noCsrf = await fetch(`${base}/api/v1/plans/${plan}/undo`, { method: 'POST', headers: { ...h, 'x-afs-csrf': 'x' }, body: '{}' });
  assert.equal(noCsrf.status, 403);
  const u = await fetch(`${base}/api/v1/plans/${plan}/undo`, { method: 'POST', headers: h, body: '{}' });
  assert.equal(u.status, 202, await u.clone().text());
  await until(() => fs.existsSync(a) && fs.existsSync(b), 5000, 'the files to come back');
  await until(async () => (await thread(h, t.id)).thread.status === 'undone', 5000, 'the thread to say undone');
  const th = await thread(h, t.id);
  assert.match(th.messages.at(-1).text, /Undid plan `p[0-9a-f]{12}`: moved back 2 items/);
  assert.equal((await (await fetch(`${base}/api/v1/plans/${plan}`, { headers: h })).json()).plan.state, 'undone');
  const again = await fetch(`${base}/api/v1/plans/${plan}/undo`, { method: 'POST', headers: h, body: '{}' });
  assert.equal(again.status, 409, 'an undone plan cannot be undone twice');
  await stop(svc);
  const off = await (await post(h, { type: 'trash', sources: [a] })).json();
  const r = await run('python3', [APPLY, off.plan], { env: appEnv() });
  assert.equal(r.code, 0);
  const noSvc = await fetch(`${base}/api/v1/plans/${off.plan}/undo`, { method: 'POST', headers: h, body: '{}' });
  assert.equal(noSvc.status, 409);
  assert.equal((await noSvc.json()).code, 'no_applier', 'without the service the answer names the host command');
});

test('an approved download starts the installer on the host; a failed run shows its error', async () => {
  const h = await session();
  // A fake docker on PATH that records its arguments and fails like a missing image.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const argsFile = path.join(tmp, 'docker-args');
  // (The service's host scan calls `docker ps` too: only `docker compose` is recorded.)
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = compose ] || exit 1\nprintf '%s\\n' "$@" > '${argsFile}'\necho 'Error response from daemon: No such image: agentic-filesystem-worker:local' >&2\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, 'docker-compose.yml'), 'services: {}\n');
  const svc = startService({ PATH: `${bin}:${process.env.PATH}` });
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the service to connect');
  assert.match(svc.out, /installs from the app: on/);
  assert.equal((await (await fetch(base + '/api/threads', { headers: h })).json()).installRunner, true);
  // Asking is not approving: nothing runs.
  const ask = await (await fetch(base + '/api/v1/tools/installs', { method: 'POST', headers: h, body: JSON.stringify({ entry_id: 'ffmpeg' }) })).json();
  assert.equal(ask.install.state, 'pending');
  await sleep(800);
  assert.ok(!fs.existsSync(argsFile), 'docker was not run for a pending request');
  const d = await (await fetch(`${base}/api/v1/tools/installs/${ask.install.id}/decide`, { method: 'POST', headers: h, body: '{"decision":"approved"}' })).json();
  assert.equal(d.started, true);
  assert.equal(d.next, null, 'no host command while the service runs it');
  await until(() => fs.existsSync(argsFile), 5000, 'docker compose run');
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), ['compose', '--project-directory', HOME, 'run', '--rm', '-T', '--no-deps', 'installer', 'run', 'ffmpeg']);
  await until(async () => (await (await fetch(base + '/api/v1/tools/installs', { headers: h })).json()).installs.find((i) => i.id === ask.install.id)?.state === 'failed', 5000, 'the failure');
  const card = (await (await fetch(base + '/api/v1/tools/installs', { headers: h })).json()).installs.find((i) => i.id === ask.install.id);
  assert.match(card.result.error, /No such image/);
  assert.equal(card.host_command, 'afs tools install ffmpeg', 'the fallback command');
  await stop(svc);
});
