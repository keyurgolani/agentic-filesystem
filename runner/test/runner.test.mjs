// WP15: the background runner with a fake `claude` (no credential, no model call). It stays off unless
// enabled; it answers a thread when no interactive session is connected, with the expected flags and
// tools; a request to delete ends as a proposed plan, never a write; the daily budget pauses it with a
// note; a takeover stops its run; SIGTERM leaves no child process behind.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const RUNNER = path.join(REPO, 'runner/bin/afs-runner');
const FAKE = path.join(REPO, 'runner/test/fixtures/fake-claude.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-run-'));
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-runner';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
let server;
let base;
let fakeWorker;
const runners = [];
async function until(fn, ms = 15000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  fs.mkdirSync(path.join(VOL, 'old'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'old', 'junk.tmp'), 'x');
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fakeWorker = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      // Wave 2: an organization to start (files), and the profile's evidence check (item #5 was given to the agent).
      if (req.url === '/organize/analyze') return ((res.statusCode = 201), res.end('{"run":{"id":1,"status":"queued"}}'));
      if (req.url.startsWith('/organizers')) return res.end('{"organizers":[]}');
      if (req.url === '/agent/evidence') return res.end('{"members":[5],"nodes":[],"batches":{},"clusters":[]}');
      res.end(req.url === '/plans/validate' ? '{"refusals":[]}' : '{}');
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fakeWorker.once('listening', r));
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${fakeWorker.address().port}`, AFS_RUNNER_ENABLED: 'true', AFS_INTERACTIVE_GRACE_S: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', () => {});
  server.stdout.on('data', () => {});
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(base + '/api/health').catch(() => null))?.status, 10000, 'the server');
});
after(async () => {
  for (const r of runners) if (!exited(r)) r.kill('SIGKILL');
  server?.kill();
  fakeWorker?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
const setting = async (h, key, value) => assert.equal((await fetch(`${base}/api/v1/settings/${key}`, { method: 'PUT', headers: h, body: JSON.stringify({ value }) })).status, 200);
const chat = async (h, text) => (await (await fetch(base + '/api/v1/threads', { method: 'POST', headers: h, body: JSON.stringify({ text, action: { type: 'chat' } }) })).json()).thread;
const thread = async (h, id) => (await fetch(`${base}/api/v1/threads/${id}`, { headers: h })).json();

function startRunner(extra = {}) {
  const rec = path.join(tmp, `rec-${runners.length}.jsonl`);
  const p = spawn(process.execPath, [RUNNER], {
    env: { PATH: process.env.PATH, AFS_RUNNER_ENABLED: 'true', AFS_URL: base, AFS_RUNNER_TOKEN_FILE: path.join(DATA, 'server', 'secrets', 'runner.token'),
      AFS_RUNNER_DATA: path.join(tmp, `runner-${runners.length}`), AFS_REPO: REPO, CLAUDE_BIN: FAKE, FAKE_CLAUDE_RECORD: rec, AFS_VOLUMES: VOL,
      AFS_RUNNER_SIGINT_GRACE_MS: '500', AFS_RUNNER_SIGTERM_GRACE_MS: '500', TMPDIR: tmp,
      AFS_RUNNER_CHILD_ENV: 'FAKE_CLAUDE_MODE,FAKE_CLAUDE_RECORD,FAKE_CLAUDE_COST,FAKE_CLAUDE_TARGET,FAKE_CLAUDE_RECYCLE_TO,TMPDIR', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.log = '';
  p.stderr.on('data', (d) => (p.log += d));
  p.rec = rec;
  p.records = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  runners.push(p);
  return p;
}
// A process that has exited has an exitCode, or a signalCode when a signal ended it (then exitCode stays null).
const exited = (p) => p.exitCode != null || p.signalCode != null;
const stop = (p, sig = 'SIGTERM') => new Promise((r) => { if (exited(p)) return r(p.exitCode); p.once('exit', (c) => r(c)); p.kill(sig); });

test('off unless AFS_RUNNER_ENABLED=true', async () => {
  const p = startRunner({ AFS_RUNNER_ENABLED: 'false' });
  const code = await new Promise((r) => p.once('exit', r));
  assert.equal(code, 0);
  assert.match(p.log, /stays off/);
});

test('answers a thread with no interactive session, with the read-only flags and the afs skills', async () => {
  const h = await session();
  const r = startRunner();
  await until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
  const t = await chat(h, 'what is in old?');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.role === 'claude'), 15000, 'the reply');
  const th = await thread(h, t.id);
  assert.equal(th.thread.status, 'done');
  const [call] = r.records();
  const a = call.args;
  const val = (f) => a[a.indexOf(f) + 1];
  assert.equal(val('--permission-mode'), 'dontAsk');
  assert.equal(val('--permission-prompts'), 'none');
  assert.equal(val('--tools'), 'Bash,Read,Grep,Glob,Skill');
  assert.match(val('--disallowedTools'), /Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Agent,mcp__\*/);
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(val('--setting-sources'), 'project');
  assert.equal(val('--model'), 'sonnet');
  assert.equal(val('--max-turns'), '40');
  assert.ok(!a.includes('--max-budget-usd'), 'no money cap by default (DECISIONS 4): only the owner sets one');
  assert.ok(val('--session-id'), 'the first message of a thread starts a session');
  // Chat follows the consent levels (wave 4, DECISIONS 9): a conversation runs at its level (Names here) with its own
  // agent-view folder, and gets no Read rule for the volumes (the guard refuses them at Names anyway).
  assert.equal(call.env.AFS_CONSENT, 'names');
  assert.match(call.env.AFS_AGENT_VIEW, new RegExp(`afs-agent-view/t${t.id}$`));
  assert.equal(call.env.AFS_THREAD, String(t.id));
  assert.ok(!val('--allowedTools').split(',').includes(`Read(/${VOL}/**)`), 'no volume reads at Names');
  assert.ok(val('--allowedTools').split(',').includes(`Read(/${call.env.AFS_AGENT_VIEW}/**)`), 'its agent-view folder only');
  assert.match(val('-p'), /This conversation is at names: use names and metadata only/);
  assert.ok(!a.includes('--bare'), 'no --bare: it would skip the skills, hooks and the OAuth token');
  assert.equal(call.env.AFS_CLAUDE_ROLE, 'runner');
  assert.match(call.env.AFS_LEASE, /^\d+$/);
  assert.match(r.log, /tools=Bash,Read,Grep,Glob,Skill skills=14/, 'system/init: the expected tools and all fourteen afs skills (afs-understand-library since Claude-first wave 2; afs-design-structure and afs-label-and-review since wave 3; afs-explain since wave 4)');
  await stop(r);
});

test('"delete X" ends as a proposed plan, never a write', async () => {
  const h = await session();
  const target = path.join(VOL, 'old', 'junk.tmp');
  const r = startRunner({ FAKE_CLAUDE_MODE: 'propose', FAKE_CLAUDE_TARGET: target, FAKE_CLAUDE_RECYCLE_TO: path.join(VOL, '.afs-recycle', 'x', 'old', 'junk.tmp') });
  await until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
  const t = await chat(h, 'delete old/junk.tmp');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.action?.type === 'proposal'), 15000, 'a proposal');
  const card = (await thread(h, t.id)).messages.find((m) => m.action?.type === 'proposal');
  const plan = (await (await fetch(`${base}/api/v1/plans/${card.action.plan}`, { headers: h })).json()).plan;
  assert.equal(plan.state, 'proposed');
  assert.equal(plan.created_by.kind, 'agent');
  assert.ok(fs.existsSync(target), 'nothing was written');
  await stop(r);
});

test('a daily limit the owner set pauses it: no claim, one note', async () => {
  const h = await session();
  // The day's spend is the server's (every run of the day): the limit sits just above what the earlier tests spent.
  const before = (await (await fetch(`${base}/api/v1/spend`, { headers: h })).json()).spend.spent.usd ?? 0;
  await setting(h, 'agent.runner.max_usd_day', Math.round((before + 0.01) * 1000) / 1000);
  const r = startRunner({ FAKE_CLAUDE_COST: '0.02' });
  await until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
  const t1 = await chat(h, 'first, spends 0.02');
  await until(async () => (await thread(h, t1.id)).messages.some((m) => m.role === 'claude'), 15000, 'the first reply');
  await sleep(5200); // the runner re-reads its settings every 5 s
  const t2 = await chat(h, 'second, over the budget');
  await until(async () => (await thread(h, t2.id)).messages.some((m) => m.role === 'system' && /today's limit/.test(m.text)), 15000, 'the limit note');
  assert.ok(!(await thread(h, t2.id)).messages.some((m) => m.role === 'claude'));
  assert.equal(r.records().length, 1, 'no second run');
  const lease = await (await fetch(`${base}/api/v1/agent/leases/${t2.id}`, { headers: { authorization: 'Bearer ' + fs.readFileSync(path.join(DATA, 'server', 'secrets', 'agent.token'), 'utf8').trim() } })).json();
  assert.equal(lease.lease, null, 'not claimed');
  await setting(h, 'agent.runner.max_usd_day', null);
  await stop(r);
});

test('a takeover stops its run, and SIGTERM leaves no child process', async () => {
  const h = await session();
  const agentH = { authorization: 'Bearer ' + fs.readFileSync(path.join(DATA, 'server', 'secrets', 'agent.token'), 'utf8').trim(), 'content-type': 'application/json' };
  const r = startRunner({ FAKE_CLAUDE_MODE: 'hang' });
  await until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
  const t = await chat(h, 'a long one');
  await until(() => r.records().length === 1, 15000, 'the child to start');
  const pid1 = r.records()[0].pid;
  await fetch(`${base}/api/v1/agent/leases/${t.id}/takeover`, { method: 'POST', headers: agentH, body: '{}' });
  await until(() => /lease lost/.test(r.log), 15000, 'the runner to notice the takeover');
  await until(() => { try { process.kill(pid1, 0); return false; } catch { return true; } }, 10000, 'the child to stop');
  assert.ok(!(await thread(h, t.id)).messages.some((m) => m.role === 'claude'), 'no reply after the takeover');
  const t2 = await chat(h, 'another long one');
  await sleep(1500);
  await until(() => r.records().length === 2, 15000, 'the second child');
  const pid2 = r.records()[1].pid;
  const code = await stop(r, 'SIGTERM');
  assert.equal(code, 0);
  assert.throws(() => process.kill(pid2, 0), 'the child is gone after SIGTERM');
  void t2;
});

test('an agent task: claimed with the thread, run at its consent and tier (AFS_CONSENT, AFS_AGENT_VIEW), closed by its result, spend recorded', async () => {
  const h = await session();
  const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: h, body: JSON.stringify(body) })).json();
  const o = (await post('/api/v1/organizations', { folders: [path.join(VOL, 'old')], lens: 'files' })).organization;
  assert.ok(o?.id);
  assert.equal((await fetch(`${base}/api/v1/organizations/${o.id}/consent`, { method: 'PUT', headers: h, body: JSON.stringify({ level: 'samples' }) })).status, 200);
  const r = startRunner({ FAKE_CLAUDE_MODE: 'task-noresult' });
  await until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
  const v = await post(`/api/v1/organizations/${o.id}/tasks`, { depth: 'thorough', confirm: true });
  const t = v.tasks.find((x) => x.kind === 'profile');
  const tasks = async () => (await (await fetch(`${base}/api/v1/organizations/${o.id}/tasks`, { headers: h })).json()).tasks;
  await until(async () => (await tasks()).find((x) => x.id === t.id).attempts === 1 && (await tasks()).find((x) => x.id === t.id).state === 'pending', 20000, 'the attempt without a result to go back to the queue');
  const back = (await tasks()).find((x) => x.id === t.id);
  assert.match(back.reason, /valid result/);
  const [call] = r.records();
  const a = call.args;
  const val = (f) => a[a.indexOf(f) + 1];
  assert.equal(call.env.AFS_CONSENT, 'samples');
  assert.equal(call.env.AFS_TASK, t.id);
  assert.equal(call.env.AFS_ORG, o.id);
  assert.match(call.env.AFS_AGENT_VIEW, new RegExp(`/afs-agent-view/${o.id}$`));
  assert.match(call.env.AFS_RUN, /^runner-/);
  assert.equal(val('--model'), 'sonnet', 'the profile is a normal-tier task: Sonnet on Claude Code');
  assert.ok(val('--allowedTools').split(',').includes(`Read(/${call.env.AFS_AGENT_VIEW}/**)`), 'it may Read its agent-view folder');
  assert.match(val('-p'), new RegExp(`Agent task ${t.id} \\(profile\\)`));
  await stop(r);
  // The next attempt posts the profile: the task is done, and the spend is the organization's and the task's.
  const r2 = startRunner({ FAKE_CLAUDE_MODE: 'task', FAKE_CLAUDE_COST: '0.03' });
  await until(() => /connected as/.test(r2.log), 10000, 'the runner to connect');
  await post(`/api/v1/organizations/${o.id}/tasks/control`, { action: 'retry' });
  // the pause between attempts: offer it now (the queue looks every 20 s; a restart of the same depth re-offers)
  await post(`/api/v1/organizations/${o.id}/tasks`, { depth: 'thorough', confirm: true });
  await until(async () => (await tasks()).some((x) => x.kind === 'profile' && x.state === 'done'), 25000, 'the profile task to be done');
  const done = (await tasks()).find((x) => x.kind === 'profile' && x.state === 'done');
  assert.deepEqual(done.route.provider, 'claude-code');
  // The spend is recorded as the run ends, which can be just after the task is marked done: wait for it.
  let sp;
  await until(async () => {
    sp = (await (await fetch(`${base}/api/v1/organizations/${o.id}/spend`, { headers: h })).json()).spend;
    return sp.spent.usd >= 0.03;
  }, 10000, 'the spend of the second run').catch(() => {});
  assert.ok(sp.spent.usd >= 0.03 && sp.spent.runs >= 1, JSON.stringify(sp));
  const prof = (await (await fetch(`${base}/api/v1/organizations/${o.id}/profile`, { headers: h })).json()).profile;
  assert.equal(prof.author, 'runner');
  assert.deepEqual(prof.model, { provider: 'claude-code', model: 'sonnet', tier: 'normal' });
  const steps = (await (await fetch(`${base}/api/v1/threads/${done.thread}/steps`, { headers: h })).json()).steps;
  assert.ok(steps.some((x) => x.task === done.id && x.kind === 'done'), 'the run\'s steps carry the task');
  await stop(r2);
});
