// Wave B (WP8, WP9, WP14): API v1 and its aliases, schema validation on writes, the event bus with
// Last-Event-ID resume, leases (interactive first, the runner after the grace period, takeover fences
// the runner), consents (agents ask, only the admin answers), and plans an agent proposes (Approve
// only from the app). A fake worker answers the server's worker calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-v1-'));
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(50);
  }
  return fn();
}
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
let server;
let base;
let log = '';
let fake;
const workerCalls = [];
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const A = (n = 'agent', extra = {}) => ({ authorization: 'Bearer ' + tok(n), 'content-type': 'application/json', ...extra });
const W = () => ({ 'x-afs-token': tok('worker'), 'content-type': 'application/json' });

before(async () => {
  fs.mkdirSync(path.join(VOL, 'inbox'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'inbox', 'a.txt'), 'a');
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      workerCalls.push({ method: req.method, url: req.url, body: b ? JSON.parse(b) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/plans/validate') {
        const p = JSON.parse(b).plan;
        const bad = p.ops.filter((o) => (o.dst || '').includes('REFUSE'));
        return res.end(JSON.stringify({ refusals: bad.map((o) => ({ code: 'test', message: `refused ${o.dst}` })) }));
      }
      if (req.url.startsWith('/tools') || req.url === '/capabilities') return res.end(JSON.stringify({ capabilities: {}, ok: true }));
      res.end('{}');
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${fake.address().port}`, AFS_INTERACTIVE_GRACE_S: '1' },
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
const chat = async (h, text) => (await (await fetch(base + '/api/v1/threads', { method: 'POST', headers: h, body: JSON.stringify({ text, action: { type: 'chat' } }) })).json()).thread;

/** An agent stream (NDJSON) that collects its lines. */
function stream(role, mode) {
  const ctrl = new AbortController();
  const lines = [];
  const ready = (async () => {
    const r = await fetch(`${base}/api/v1/agent/stream?mode=${mode}&agent=${role}-test`, { headers: A(role), signal: ctrl.signal });
    (async () => {
      const dec = new TextDecoder();
      let buf = '';
      try {
        for await (const c of r.body) {
          buf += dec.decode(c, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const l = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (l.trim()) lines.push(JSON.parse(l));
          }
        }
      } catch {}
    })();
  })();
  return { lines, ready, close: () => ctrl.abort(), offers: () => lines.filter((l) => l.type === 'message') };
}

test('v1 and the phase 1 paths are the same endpoints; meta negotiates the version', async () => {
  const h = await session();
  const a = await (await fetch(base + '/api/threads', { headers: h })).json();
  const b = await (await fetch(base + '/api/v1/threads', { headers: h })).json();
  assert.deepEqual(a.threads, b.threads);
  const p1 = await fetch(base + '/api/agent/pending', { headers: A() });
  const p2 = await fetch(base + '/api/v1/agent/pending', { headers: A() });
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  const meta = await (await fetch(base + '/api/v1/meta')).json();
  assert.equal(meta.api.split('.')[0], '1');
  assert.equal(meta.schemas.plan, 3);
  // The runner token works in the agent area only.
  assert.equal((await fetch(base + '/api/v1/agent/pending', { headers: A('runner') })).status, 200);
  assert.equal((await fetch(base + '/api/v1/threads', { headers: A('runner') })).status, 403);
  assert.equal((await fetch(base + '/api/v1/applier/plans', { headers: A('runner') })).status, 403);
});

test('write bodies are checked against schemas/api.v1.json', async () => {
  const h = await session();
  const t = await chat(h, 'schema check');
  const r = await fetch(`${base}/api/v1/agent/threads/${t.id}/messages`, { method: 'POST', headers: A(), body: JSON.stringify({ text: 5 }) });
  assert.equal(r.status, 400);
  const d = await r.json();
  assert.equal(d.code, 'schema');
  assert.match(d.error, /text: must be string/);
  const s = await fetch(`${base}/api/v1/agent/threads/${t.id}/status`, { method: 'POST', headers: A(), body: JSON.stringify({ status: 'nope' }) });
  assert.equal(s.status, 400);
});

/** Read an SSE stream until `n` events with ids arrive (or a timeout). */
async function sse(h, lastId, want) {
  const ctrl = new AbortController();
  const r = await fetch(base + '/api/events', { headers: { ...h, ...(lastId ? { 'last-event-id': String(lastId) } : {}) }, signal: ctrl.signal });
  const evs = [];
  const dec = new TextDecoder();
  let buf = '';
  const t = setTimeout(() => ctrl.abort(), 3000);
  try {
    for await (const c of r.body) {
      buf += dec.decode(c, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = {};
        for (const line of block.split('\n')) {
          const m = /^(id|event|data): ?(.*)$/.exec(line);
          if (m) ev[m[1]] = m[2];
        }
        if (ev.event) evs.push(ev);
        if (want(evs)) {
          clearTimeout(t);
          ctrl.abort();
          return evs;
        }
      }
    }
  } catch {}
  clearTimeout(t);
  return evs;
}

test('the UI reconnects with Last-Event-ID and gets what it missed', async () => {
  const h = await session();
  const first = await sse(h, null, (e) => e.some((x) => x.event === 'hello'));
  const hello = Number(first.find((x) => x.event === 'hello').id);
  assert.ok(hello >= 0);
  const t = await chat(h, 'sent while the browser was away');
  const again = await sse(h, hello, (e) => e.some((x) => x.event === 'message' && JSON.parse(x.data).thread_id === t.id));
  const msg = again.find((x) => x.event === 'message' && JSON.parse(x.data).thread_id === t.id);
  assert.ok(msg, 'the missed message event is replayed');
  assert.ok(Number(msg.id) > hello);
  assert.ok(again.some((x) => x.event === 'thread'), 'and the thread update');
  const log2 = await (await fetch(`${base}/api/v1/agent/events?after=${hello}&types=message.created`, { headers: A() })).json();
  assert.ok(log2.events.every((e) => e.type === 'message.created' && e.v === 1 && e.id > hello));
  assert.ok(log2.events.some((e) => e.data.thread_id === t.id));
});

test('leases: interactive first, the runner after the grace period, each message answered once', async () => {
  const h = await session();
  const inter = stream('agent', 'interactive');
  const runner = stream('runner', 'runner');
  await Promise.all([inter.ready, runner.ready]);
  await sleep(200);
  const t1 = await chat(h, 'first: the interactive session takes it');
  await until(() => inter.offers().some((l) => l.message.thread_id === t1.id));
  assert.equal(inter.offers().filter((l) => l.message.thread_id === t1.id).length, 1);
  assert.equal(runner.offers().filter((l) => l.message.thread_id === t1.id).length, 0, 'the runner waits for the grace period');
  const c = await fetch(base + '/api/v1/agent/leases', { method: 'POST', headers: A(), body: JSON.stringify({ thread_id: t1.id, agent_id: 'agent-test' }) });
  assert.equal(c.status, 200);
  const { lease } = await c.json();
  await sleep(1500);
  assert.equal(runner.offers().filter((l) => l.message.thread_id === t1.id).length, 0, 'claimed in time: never offered to the runner');
  const rc = await fetch(base + '/api/v1/agent/leases', { method: 'POST', headers: A('runner'), body: JSON.stringify({ thread_id: t1.id, agent_id: 'runner-test' }) });
  assert.equal(rc.status, 409);
  assert.equal((await rc.json()).holder_mode, 'interactive');
  const rr = await fetch(`${base}/api/v1/agent/threads/${t1.id}/messages`, { method: 'POST', headers: A('runner'), body: JSON.stringify({ text: 'me too' }) });
  assert.equal(rr.status, 409, 'the runner cannot answer a thread the interactive session holds');
  const ok = await fetch(`${base}/api/v1/agent/threads/${t1.id}/messages`, { method: 'POST', headers: A('agent', { 'x-afs-lease': String(lease.token) }), body: JSON.stringify({ text: 'answered', status: 'done' }) });
  assert.equal(ok.status, 201);
  // Nobody claims the second one: after the grace period the runner gets it.
  const t2 = await chat(h, 'second: nobody interactive answers');
  await sleep(500);
  assert.equal(runner.offers().filter((l) => l.message.thread_id === t2.id).length, 0, 'not before the grace period');
  await until(() => runner.offers().some((l) => l.message.thread_id === t2.id));
  assert.equal(runner.offers().filter((l) => l.message.thread_id === t2.id).length, 1, 'offered to the runner after the grace period');
  const rl = await (await fetch(base + '/api/v1/agent/leases', { method: 'POST', headers: A('runner'), body: JSON.stringify({ thread_id: t2.id, agent_id: 'runner-test' }) })).json();
  // A takeover from the interactive session fences the runner.
  const tk = await (await fetch(`${base}/api/v1/agent/leases/${t2.id}/takeover`, { method: 'POST', headers: A(), body: '{}' })).json();
  assert.ok(tk.lease.token > rl.lease.token);
  const late = await fetch(`${base}/api/v1/agent/threads/${t2.id}/messages`, { method: 'POST', headers: A('runner', { 'x-afs-lease': String(rl.lease.token) }), body: JSON.stringify({ text: 'late' }) });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, 'lease_lost');
  assert.equal((await fetch(`${base}/api/v1/agent/leases/${t2.id}/takeover`, { method: 'POST', headers: A('runner'), body: '{}' })).status, 403, 'the runner never takes over');
  // The interactive session goes away: its next thread is the runner's after the grace period.
  inter.close();
  await sleep(300);
  const t3 = await chat(h, 'third: the interactive session is gone');
  await until(() => runner.offers().some((l) => l.message.thread_id === t3.id), 800);
  assert.equal(runner.offers().filter((l) => l.message.thread_id === t3.id).length, 1, 'no interactive agent: the runner at once');
  runner.close();
});

test('consents: an agent asks; only the admin in the app answers; the installer sees only approved requests', async () => {
  const h = await session();
  const t = await chat(h, 'install something');
  const ask = await fetch(base + '/api/v1/agent/installs', { method: 'POST', headers: A(), body: JSON.stringify({ entry_id: 'yunet-2023mar', thread_id: t.id, reason: 'faces', evidence: { summary: 'test' } }) });
  assert.equal(ask.status, 201);
  const { install } = await ask.json();
  assert.equal(install.state, 'pending');
  assert.equal((await fetch(base + '/api/v1/agent/installs', { method: 'POST', headers: A(), body: JSON.stringify({ entry_id: 'yunet-2023mar', decision: 'approved' }) })).status, 403);
  for (const role of ['agent', 'runner', 'applier'])
    assert.equal((await fetch(`${base}/api/v1/tools/installs/${install.id}/decide`, { method: 'POST', headers: A(role), body: JSON.stringify({ decision: 'approved' }) })).status, 403, role);
  assert.equal((await fetch(`${base}/api/v1/tools/installs/${install.id}/decide`, { method: 'POST', headers: W(), body: JSON.stringify({ decision: 'approved' }) })).status, 403, 'worker');
  const before1 = await (await fetch(base + '/api/v1/internal/installs?state=approved', { headers: W() })).json();
  assert.equal(before1.installs.length, 0, 'nothing approved: the installer gets nothing');
  const noCsrf = { ...h };
  delete noCsrf['x-afs-csrf'];
  assert.equal((await fetch(`${base}/api/v1/tools/installs/${install.id}/decide`, { method: 'POST', headers: noCsrf, body: JSON.stringify({ decision: 'approved' }) })).status, 403, 'CSRF needed');
  const d = await fetch(`${base}/api/v1/tools/installs/${install.id}/decide`, { method: 'POST', headers: h, body: JSON.stringify({ decision: 'approved' }) });
  assert.equal(d.status, 200);
  const list = await (await fetch(base + '/api/v1/internal/installs?state=approved', { headers: W() })).json();
  assert.equal(list.installs.length, 1);
  assert.match(list.installs[0].consent_id, /^c[0-9a-f]{16}$/);
  assert.equal((await (await fetch(base + '/api/v1/agent/installs?entry=yunet-2023mar', { headers: A() })).json()).approved, true);
  const done = await fetch(`${base}/api/v1/internal/installs/${install.id}/state`, { method: 'POST', headers: W(), body: JSON.stringify({ state: 'done', receipt: { version: 'x', source: 'cache' } }) });
  assert.equal(done.status, 200);
  const th = await (await fetch(`${base}/api/v1/threads/${t.id}`, { headers: h })).json();
  assert.ok(th.messages.some((m) => m.action?.type === 'consent_request'), 'the card is in the thread');
  assert.ok(th.messages.some((m) => /Installed `yunet-2023mar`/.test(m.text)));
  const never = await (await fetch(base + '/api/v1/tools/installs', { method: 'POST', headers: h, body: JSON.stringify({ entry_id: 'ffmpeg' }) })).json();
  await fetch(`${base}/api/v1/tools/installs/${never.install.id}/decide`, { method: 'POST', headers: h, body: JSON.stringify({ decision: 'never' }) });
  const again = await fetch(base + '/api/v1/agent/installs', { method: 'POST', headers: A(), body: JSON.stringify({ entry_id: 'ffmpeg' }) });
  assert.equal(again.status, 409, '"Never ask" holds');
});

test('afs propose: validated, stored as proposed, approved only from the app, then for the applier', async () => {
  const h = await session();
  const t = await chat(h, 'tidy the inbox');
  const src = path.join(VOL, 'inbox', 'a.txt');
  const bad = await fetch(base + '/api/v1/agent/plans', { method: 'POST', headers: A(), body: JSON.stringify({ thread_id: t.id, ops: [{ op: 'move', src, dst: path.join(VOL, 'REFUSE', 'a.txt') }] }) });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).refusals.length, 1);
  const outside = await fetch(base + '/api/v1/agent/plans', { method: 'POST', headers: A(), body: JSON.stringify({ thread_id: t.id, ops: [{ op: 'move', src: '/etc/passwd', dst: path.join(VOL, 'x') }] }) });
  assert.ok([400, 403].includes(outside.status), 'paths off the writable volumes are refused before the validator');
  const r = await fetch(base + '/api/v1/agent/plans', { method: 'POST', headers: A(), body: JSON.stringify({ thread_id: t.id, title: 'Sort the inbox', ops: [{ op: 'move', src, dst: path.join(VOL, 'Docs', 'a.txt') }] }) });
  assert.equal(r.status, 201);
  const { plan } = await r.json();
  assert.equal(plan.state, 'proposed');
  assert.equal(plan.created_by.kind, 'agent');
  const th = await (await fetch(`${base}/api/v1/threads/${t.id}`, { headers: h })).json();
  const card = th.messages.find((m) => m.action?.type === 'proposal');
  assert.equal(card.action.plan, plan.id);
  assert.equal(th.thread.status, 'needs_input');
  for (const role of ['agent', 'runner'])
    assert.equal((await fetch(`${base}/api/v1/plans/${plan.id}/approve`, { method: 'POST', headers: A(role), body: '{}' })).status, 403, `${role} cannot approve`);
  const ap = await fetch(`${base}/api/v1/plans/${plan.id}/approve`, { method: 'POST', headers: h, body: JSON.stringify({ sha256: plan.sha256 }) });
  assert.equal(ap.status, 200);
  const ready = await (await fetch(base + '/api/v1/applier/plans', { headers: A('applier') })).json();
  assert.ok(ready.plans.some((p) => p.id === plan.id), 'approved in the app: the applier may fetch it');
});

test('worker events: allowed types only', async () => {
  assert.equal((await fetch(base + '/api/v1/internal/events', { method: 'POST', headers: W(), body: JSON.stringify({ type: 'job.progress', data: { id: 1 } }) })).status, 201);
  assert.equal((await fetch(base + '/api/v1/internal/events', { method: 'POST', headers: W(), body: JSON.stringify({ type: 'plan.approved', data: {} }) })).status, 400);
});
