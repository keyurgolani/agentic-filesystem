// The agent's question round trip: `afs ask` -> the worker's stack -> the owner answers -> the
// worker posts /api/internal/answers -> bin/agent-listen prints kind=answer. The worker is a fake
// here (its side is tested in worker/tests/test_questions.py); the server, CLI and listener are real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SRC = new URL('../src/index.js', import.meta.url).pathname;
const BIN = new URL('../../cli/bin/', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-q-'));
const ROOT = path.join(tmp, 'share');
const DATA = path.join(tmp, 'data');
fs.mkdirSync(path.join(ROOT, 'inbox'), { recursive: true });
fs.mkdirSync(DATA);

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// A fake worker that records what it was asked.
const asked = [];
let worker;
let server;
let base;
let port;
let listener;
let listenOut = '';

before(async () => {
  const wport = await freePort();
  worker = http
    .createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && req.url === '/questions/ask') {
          const b = JSON.parse(body);
          asked.push(b);
          res.statusCode = 201;
          return res.end(JSON.stringify({ question: { id: 7, type: b.type, options: b.options.map((o) => ({ value: o, label: o })), thread_id: b.thread_id ?? null, state: 'open' } }));
        }
        if (req.method === 'GET' && req.url === '/questions/7')
          return res.end(JSON.stringify({ question: { id: 7, state: 'answered', answer: { value: 'Recycle', similar: true, state: 'answered' } } }));
        res.statusCode = 404;
        res.end('{"error":"no"}');
      });
    })
    .listen(wport, '127.0.0.1');
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SRC], {
    env: { PATH: process.env.PATH, DATA_DIR: DATA, NAS_ROOTS: ROOT, PORT: String(port), CRAWL_TIME: '04:44', WORKER_URL: `http://127.0.0.1:${wport}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(base + '/api/health')).status) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  listener = spawn(process.execPath, [path.join(BIN, 'afs-listen'), '--legacy-prefix'], { env: { PATH: process.env.PATH, AFS_URL: base, AFS_DATA: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
  listener.stdout.on('data', (d) => (listenOut += d));
  await new Promise((r) => setTimeout(r, 800));
});

after(async () => {
  listener?.kill('SIGTERM');
  await new Promise((r) => (server.once('exit', r), server.kill('SIGTERM')));
  worker.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const afs = (args, input) =>
  new Promise((resolve) => {
    const c = execFile(process.execPath, [path.join(BIN, 'afs'), ...args], { env: { PATH: process.env.PATH, AFS_URL: base, AFS_DATA: DATA } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
    if (input != null) c.stdin.end(input);
  });
const H = { Host: `127.0.0.1:${0}` };
const workerToken = () => fs.readFileSync(path.join(DATA, 'secrets', 'worker.token'), 'utf8').trim();
const agentToken = () => fs.readFileSync(path.join(DATA, 'secrets', 'agent.token'), 'utf8').trim();

test('afs ask puts a question on the stack for a thread, with paths normalised', async () => {
  const t = await fetch(base + '/api/threads', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: base, Host: `127.0.0.1:${port}` },
    body: JSON.stringify({ text: 'tidy the inbox please', action: { type: 'chat' } }),
  }).then((r) => r.json());
  const tid = t.thread.id;
  const r = await afs(['ask', String(tid), '--about', path.join(ROOT, 'inbox') + '/', '--type', 'single', '--option', 'Keep', '--option', 'Recycle', '--apply-to-similar', '--why', 'It looks old', '-'], 'Keep the inbox folder?\n');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /question 7 asked \(single: Keep \/ Recycle\)/);
  const b = asked.at(-1);
  assert.deepEqual(
    { organizer: b.organizer, thread_id: b.thread_id, about: b.about, options: b.options, prompt: b.prompt, similar: b.apply_to_similar, why: b.why },
    { organizer: 'claude', thread_id: tid, about: [path.join(ROOT, 'inbox')], options: ['Keep', 'Recycle'], prompt: 'Keep the inbox folder?', similar: true, why: 'It looks old' },
  );
  // The answer comes back through the internal API, as a user message of kind "answer".
  const a = await fetch(base + '/api/internal/answers', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-afs-token': workerToken() },
    body: JSON.stringify({ question: 7, thread_id: tid, prompt: 'Keep the inbox folder?', answer: 'Recycle', value: 'Recycle', state: 'answered', similar: true, about: [path.join(ROOT, 'inbox')] }),
  }).then((x) => x.json());
  assert.equal(a.thread_id, tid);
  for (let i = 0; i < 40 && !/kind=answer/.test(listenOut); i++) await new Promise((x) => setTimeout(x, 50));
  assert.match(listenOut, new RegExp(`NASB thread=${tid} msg=\\d+ kind=answer items=1 text="Answer to “Keep the inbox folder\\?”: Recycle \\(apply to similar\\)"`));
  const th = await fetch(`${base}/api/agent/threads/${tid}`, { headers: { authorization: `Bearer ${agentToken()}` } }).then((x) => x.json());
  const last = th.messages.at(-1);
  assert.deepEqual([last.role, last.action.type, last.action.question, last.action.value], ['user', 'answer', 7, 'Recycle']);
  assert.ok(['queued', 'seen'].includes(th.thread.status), 'queued for Claude (seen once the listener delivered it)');
});

test('--wait prints the answer; an organizer target without a thread opens a new one on answer', async () => {
  const r = await afs(['ask', 'files', '--about', path.join(ROOT, 'inbox'), '--type', 'yesno', '--wait', 'Is', 'this', 'a', 'backup?']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /in a new thread/);
  assert.match(r.stdout, /answer: Recycle \(apply to similar\)/);
  assert.equal(asked.at(-1).organizer, 'files');
  assert.equal(asked.at(-1).prompt, 'Is this a backup?');
  const a = await fetch(base + '/api/internal/answers', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-afs-token': workerToken() },
    body: JSON.stringify({ question: 8, thread_id: null, prompt: 'Is this a backup?', answer: 'skipped', state: 'skipped', about: [] }),
  }).then((x) => x.json());
  assert.ok(a.thread_id > 1);
});

test('refusals: no target, unknown thread, path outside the roots, internal route without the worker token', async () => {
  const auth = { authorization: `Bearer ${agentToken()}`, 'content-type': 'application/json' };
  const post = (body) => fetch(base + '/api/agent/questions', { method: 'POST', headers: auth, body: JSON.stringify(body) });
  assert.equal((await post({ prompt: 'x', type: 'yesno' })).status, 400);
  assert.equal((await post({ target: 9999, prompt: 'x', type: 'yesno' })).status, 404);
  assert.ok([400, 403].includes((await post({ target: 'files', prompt: 'x', type: 'yesno', about: ['/etc/passwd'] })).status));
  assert.equal((await fetch(base + '/api/agent/questions', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(base + '/api/internal/answers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  void H;
});
