// Sign-in: hash format, right and wrong passwords, lockout, cookie flags, every protected route,
// the agent API, sign-out on a changed hash, and the open mode. Runs the real server.
//   node --test server/test/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeHash, parseHash, verifyPassword } from '../src/auth.js';

const SRC = new URL('../src/index.js', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-auth-'));
const ROOT = path.join(tmp, 'share');
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs', 'a.txt'), 'hello');
const PW = 'test-only-password-1';
let servers = [];

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function start(env, data = path.join(tmp, 'data-' + Math.random().toString(36).slice(2))) {
  fs.mkdirSync(data, { recursive: true });
  const port = await freePort();
  const dump = path.join(data, 'routes.json');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SRC], {
    env: { PATH: process.env.PATH, DATA_DIR: data, NAS_ROOTS: ROOT, PORT: String(port), CRAWL_TIME: '04:44', AFS_ROUTE_DUMP: dump, WORKER_URL: 'http://127.0.0.1:9', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.status) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const s = { child, base, data, port, logs: () => log, routes: () => JSON.parse(fs.readFileSync(dump, 'utf8')) };
  servers.push(s);
  return s;
}
const stop = (s) =>
  new Promise((resolve) => {
    s.child.once('exit', resolve);
    s.child.kill('SIGTERM');
  });

const H = (s, extra = {}) => ({ Host: `127.0.0.1:${s.port}`, Origin: s.base, ...extra });
const login = (s, password, remember = false) =>
  fetch(s.base + '/api/auth/login', { method: 'POST', headers: H(s, { 'content-type': 'application/json' }), body: JSON.stringify({ password, remember }) });
const cookieFrom = (r) => (r.headers.get('set-cookie') || '').split(';')[0];

let hash;
before(async () => {
  hash = await makeHash(PW, { N: 16384 });
});
after(async () => {
  for (const s of servers) if (s.child.exitCode == null) await stop(s);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('hash format: scrypt$N$r$p$salt$hash, verifies the right password only', async () => {
  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  const h = parseHash(hash);
  assert.ok(h);
  assert.equal(await verifyPassword(PW, h), true);
  assert.equal(await verifyPassword(PW + 'x', h), false);
  assert.equal(await verifyPassword('', h), false);
  for (const bad of ['', 'scrypt$1000$8$1$aaaa$bbbb', 'bcrypt$x', 'scrypt$16385$8$1$' + 'a'.repeat(22) + '$' + 'b'.repeat(43)]) assert.equal(parseHash(bad), null, bad);
  assert.notEqual(await makeHash(PW, { N: 16384 }), hash, 'a fresh salt every time');
});

test('with a password: protected routes need a session; health and sign-in do not', async () => {
  const s = await start({ AFS_PASSWORD_HASH: hash });
  const routes = s.routes();
  const sample = (src) =>
    src
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\\\//g, '/')
      .replace(/\(\\d\+\)/g, '1')
      .replace(/\(p\[0-9a-f\]\{6\}\)/g, 'p000000')
      .replace(/\(pin\|dismiss\)/g, 'pin');
  const open = new Set(['/api/health', '/api/auth/status', '/api/auth/login', '/api/auth/logout', '/api/v1/meta']);
  let checked = 0;
  for (const r of routes) {
    const p = sample(r.pattern);
    if (/^\/api\/(v1\/)?(agent|internal|applier)\//.test(p)) continue; // token areas
    const res = await fetch(s.base + p, { method: r.method, headers: H(s, r.method === 'GET' ? {} : { 'content-type': 'application/json' }), body: r.method === 'GET' || r.method === 'HEAD' ? undefined : '{}' });
    if (open.has(p)) assert.notEqual(res.headers.get('x-afs-auth'), 'required', `${r.method} ${p} must stay open`);
    else {
      assert.equal(res.status, 401, `${r.method} ${p} without a session`);
      assert.equal(res.headers.get('x-afs-auth'), 'required');
      checked++;
    }
  }
  assert.ok(checked >= 20, `checked ${checked} routes`);
  // Routes outside the table: the photo worker proxy, file previews, thumbnails, the event stream.
  for (const p of ['/api/photos/jobs', '/api/photos/thumb/' + 'a'.repeat(40), '/api/file?path=' + encodeURIComponent(ROOT + '/docs/a.txt'), '/api/thumb?path=x', '/api/events'])
    assert.equal((await fetch(s.base + p, { headers: H(s) })).status, 401, p);
  assert.equal((await fetch(s.base + '/api/photos/jobs', { method: 'POST', headers: H(s, { 'content-type': 'application/json' }), body: '{}' })).status, 401);
  // The login page itself loads.
  assert.notEqual((await fetch(s.base + '/api/health', { headers: H(s) })).status, 401, 'health stays open (503 here: the test folder is not a read-only mount)');
  const st = await (await fetch(s.base + '/api/auth/status', { headers: H(s) })).json();
  assert.deepEqual(st, { enabled: true, signedIn: false, open: false });
  await stop(s);
});

test('right password signs in; cookie flags; remember me; sign out', async () => {
  const s = await start({ AFS_PASSWORD_HASH: hash });
  const r = await login(s, PW);
  assert.equal(r.status, 200);
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /^afs_session=[A-Za-z0-9_-]{43};/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Strict/);
  assert.match(sc, /Path=\//);
  assert.doesNotMatch(sc, /Max-Age/, 'a session cookie unless "keep me signed in"');
  const c = cookieFrom(r);
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s, { cookie: c }) })).status, 200);
  const ev = await fetch(s.base + '/api/events', { headers: H(s, { cookie: c }), signal: AbortSignal.timeout(1500) });
  assert.equal(ev.status, 200);
  ev.body.cancel().catch(() => {});
  const st = await (await fetch(s.base + '/api/auth/status', { headers: H(s, { cookie: c }) })).json();
  assert.equal(st.signedIn, true);
  const r2 = await login(s, PW, true);
  assert.match(r2.headers.get('set-cookie'), /Max-Age=2592000/);
  // Only the hash of the session id is stored.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(s.data, 'app.db'));
  const ids = db.prepare('SELECT id_hash FROM sessions').all().map((x) => x.id_hash);
  db.close();
  assert.equal(ids.length, 2);
  assert.ok(!ids.includes(c.split('=')[1]));
  await fetch(s.base + '/api/auth/logout', { method: 'POST', headers: H(s, { cookie: c, 'content-type': 'application/json' }), body: '{}' });
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s, { cookie: c }) })).status, 401, 'signed out');
  // Sign out everywhere ends the remembered session too.
  const c2 = cookieFrom(r2);
  assert.equal((await fetch(s.base + '/api/auth/logout-all', { method: 'POST', headers: H(s, { cookie: c2, 'content-type': 'application/json' }), body: '{}' })).status, 200);
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s, { cookie: c2 }) })).status, 401);
  assert.doesNotMatch(s.logs(), new RegExp(PW), 'the password never reaches the log');
  await stop(s);
});

test('wrong passwords back off after five tries, per client', async () => {
  const s = await start({ AFS_PASSWORD_HASH: hash });
  for (let i = 1; i <= 5; i++) assert.equal((await login(s, 'nope' + i)).status, 401, `try ${i}`);
  const locked = await login(s, PW);
  assert.equal(locked.status, 429, 'even the right password waits while locked');
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await login(s, 'nope6')).status, 401);
  const r = await login(s, PW);
  assert.equal(r.status, 429, 'the wait doubles');
  assert.match(s.logs(), /failed sign-in from 127\.0\.0\.1 \(5 in a row/);
  assert.doesNotMatch(s.logs(), /nope/);
  await stop(s);
});

test('the agent API keeps using its Bearer token', async () => {
  const s = await start({ AFS_PASSWORD_HASH: hash });
  const token = fs.readFileSync(path.join(s.data, 'secrets', 'agent.token'), 'utf8').trim();
  assert.equal((await fetch(s.base + '/api/agent/pending', { headers: H(s, { authorization: 'Bearer ' + token }) })).status, 200);
  assert.equal((await fetch(s.base + '/api/agent/pending', { headers: H(s) })).status, 401);
  const a = await fetch(s.base + '/api/agent/annotations', {
    method: 'POST',
    headers: H(s, { authorization: 'Bearer ' + token, 'content-type': 'application/json' }),
    body: JSON.stringify({ path: ROOT + '/docs', kind: 'stats', title: '1 file' }),
  });
  assert.equal(a.status, 201);
  await stop(s);
});

test('changing the password hash signs everyone out; a restart with the same hash does not', async () => {
  const data = path.join(tmp, 'data-rotate');
  let s = await start({ AFS_PASSWORD_HASH: hash }, data);
  const c = cookieFrom(await login(s, PW, true));
  await stop(s);
  s = await start({ AFS_PASSWORD_HASH: hash }, data);
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s, { cookie: c }) })).status, 200, 'same hash: still signed in');
  await stop(s);
  const other = await makeHash('another-password', { N: 16384 });
  s = await start({ AFS_PASSWORD_HASH: other }, data);
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s, { cookie: c }) })).status, 401, 'new hash: signed out');
  assert.equal((await login(s, PW)).status, 401);
  assert.equal((await login(s, 'another-password')).status, 200);
  await stop(s);
});

test('a plaintext AFS_PASSWORD works, warns once, and never appears in the log', async () => {
  const s = await start({ AFS_PASSWORD: PW });
  assert.equal((await login(s, PW)).status, 200);
  assert.match(s.logs(), /Switch to a hash: run bin\/afs set-password/);
  assert.doesNotMatch(s.logs(), new RegExp(PW));
  await stop(s);
  const both = await start({ AFS_PASSWORD: 'plain-one-xyz', AFS_PASSWORD_HASH: hash });
  assert.equal((await login(both, 'plain-one-xyz')).status, 401, 'the hash wins');
  assert.equal((await login(both, PW)).status, 200);
  await stop(both);
});

test('no password configured: the app stays open', async () => {
  const s = await start({});
  assert.equal((await fetch(s.base + '/api/roots', { headers: H(s) })).status, 200);
  const { csrf, ...st } = await (await fetch(s.base + '/api/auth/status', { headers: H(s) })).json();
  assert.deepEqual(st, { enabled: false, signedIn: false, open: true });
  assert.match(csrf, /^[A-Za-z0-9_-]{40,}$/, 'the open app still hands the page its CSRF token');
  assert.match(s.logs(), /sign-in: off/);
  await stop(s);
});
