// The background agent with each other agent tool, end to end against a real server: fake Codex, OpenCode and
// Gemini CLIs (runner/test/fixtures/fake-*.mjs; no credential, no model call) that read the config the runner
// wrote, call the guard hook it names, act with `afs`, and print their tool's JSON stream. Checked per tool: the
// choice in Settings reaches the runner, the key typed into Settings reaches the tool's env (and nothing else),
// a reply lands, the guard denies a forbidden command and allows an afs one, steps reach the thread, the session
// resumes on the next message, a refused credential pauses the runner, a request to delete ends as a plan, the
// runner's turn and USD caps stop a run, and a missing tool or credential gets a note instead of a run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
const { validate } = await import(new URL('../../server/src/schema.js', import.meta.url));

const REPO = new URL('../../', import.meta.url).pathname;
const RUNNER = path.join(REPO, 'runner/bin/afs-runner');
const FX = path.join(REPO, 'runner/test/fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-back-'));
// The image's managed Codex requirements (the guard as a managed hook), generated as the Dockerfile does.
const REQS = path.join(tmp, 'codex-requirements.toml');
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-backends';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
let server;
let base;
let fakeWorker;
let serverLog = '';
const runners = [];
async function until(fn, ms = 15000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}\n--- runner log:\n${(runners.at(-1)?.log || '').slice(-2500)}`);
}

before(async () => {
  fs.mkdirSync(path.join(VOL, 'old'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'old', 'junk.tmp'), 'x');
  fs.mkdirSync(DATA, { recursive: true });
  const reqs = await run(process.execPath, [path.join(REPO, 'runner/lib/providers/codex.js'), '--requirements', REPO.replace(/\/$/, '')]);
  fs.writeFileSync(REQS, reqs.stdout);
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fakeWorker = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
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
  server.stderr.on('data', (d) => (serverLog += d));
  server.stdout.on('data', (d) => (serverLog += d));
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(base + '/api/health').catch(() => null))?.status, 10000, 'the server');
});
after(async () => {
  for (const r of runners) if (r.exitCode == null) r.kill('SIGKILL');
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
const say = async (h, id, text) => assert.equal((await fetch(`${base}/api/v1/threads/${id}/messages`, { method: 'POST', headers: h, body: JSON.stringify({ text, action: { type: 'chat' } }) })).status, 201);
const thread = async (h, id) => (await fetch(`${base}/api/v1/threads/${id}`, { headers: h })).json();
const agentsView = async (h) => (await fetch(base + '/api/v1/agents', { headers: h })).json();
const agentToken = () => fs.readFileSync(path.join(DATA, 'server', 'secrets', 'agent.token'), 'utf8').trim();

let n = 0;
function startRunner(extra = {}) {
  for (const o of runners) if (o.exitCode == null) o.kill('SIGKILL'); // one runner at a time, even after a failed test
  const i = n++;
  const rec = path.join(tmp, `rec-${i}.jsonl`);
  const p = spawn(process.execPath, [RUNNER], {
    env: { PATH: process.env.PATH, AFS_RUNNER_ENABLED: 'true', AFS_URL: base, AFS_RUNNER_TOKEN_FILE: path.join(DATA, 'server', 'secrets', 'runner.token'),
      AFS_RUNNER_DATA: path.join(tmp, `runner-${i}`), AFS_REPO: REPO, AFS_RUNNER_LOGINS: path.join(tmp, `logins-${i}`),
      CLAUDE_BIN: path.join(FX, 'fake-claude.mjs'), CODEX_BIN: path.join(FX, 'fake-codex.mjs'), OPENCODE_BIN: path.join(FX, 'fake-opencode.mjs'), GEMINI_BIN: path.join(FX, 'fake-gemini.mjs'),
      FAKE_CLAUDE_RECORD: rec, AFS_VOLUMES: VOL, AFS_CODEX_REQUIREMENTS: REQS, AFS_RUNNER_SIGINT_GRACE_MS: '500', AFS_RUNNER_SIGTERM_GRACE_MS: '500', TMPDIR: tmp,
      AFS_RUNNER_CHILD_ENV: 'FAKE_AGENT_MODE,FAKE_CLAUDE_RECORD,FAKE_CLAUDE_COST,FAKE_CLAUDE_TARGET,FAKE_CLAUDE_RECYCLE_TO,TMPDIR,AFS_CODEX_REQUIREMENTS', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.log = '';
  p.stderr.on('data', (d) => (p.log += d));
  p.records = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  p.data = path.join(tmp, `runner-${i}`);
  p.logins = path.join(tmp, `logins-${i}`);
  runners.push(p);
  return p;
}
// A process that has exited has an exitCode, or a signalCode when a signal ended it (then exitCode stays null).
const exited = (p) => p.exitCode != null || p.signalCode != null;
const stopAll = () => Promise.all(runners.filter((r) => !exited(r)).map((r) => stop(r)));
const stop = (p, sig = 'SIGTERM') => new Promise((r) => { if (exited(p)) return r(p.exitCode); p.once('exit', (c) => r(c)); p.kill(sig); });
const connected = (r) => until(() => /connected as/.test(r.log), 10000, 'the runner to connect');
const reply = (h, id) => until(async () => (await thread(h, id)).messages.some((m) => m.role === 'claude'), 15000, 'the reply');

test('the runner reports the tools in its image; Settings shows them with readiness; the agent view hides key timing', async () => {
  const h = await session();
  const r = startRunner();
  await connected(r);
  await until(async () => (await agentsView(h)).runner_at, 10000, 'the runner report');
  const v = await agentsView(h);
  assert.equal(v.chosen, 'claude-code');
  const by = Object.fromEntries(v.agents.map((a) => [a.id, a]));
  for (const id of ['codex', 'opencode', 'gemini-cli']) assert.equal(by[id].runner.installed, true, id);
  assert.equal(by.codex.runner.version, '0.130.0');
  assert.equal(by.codex.ready, false);
  assert.match(by.codex.ready_why, /no credential/);
  assert.equal(by.antigravity.adapter, false);
  assert.equal(by.antigravity.ready, false);
  assert.equal(by['claude-code'].capabilities.cost, 'usd');
  const ag = await (await fetch(base + '/api/v1/agent/agents', { headers: { authorization: 'Bearer ' + agentToken() } })).json();
  assert.equal(ag.agents.find((a) => a.id === 'codex').key.at, undefined);
  // The engine reads the chosen tool's capability flags from the runner endpoint.
  const rs = await (await fetch(base + '/api/v1/agent/runner', { headers: { authorization: 'Bearer ' + agentToken() } })).json();
  assert.equal(rs.backend, 'claude-code');
  assert.equal(rs.capabilities.vision, true);
  assert.equal(rs.tiers.hard, 'opus');
  assert.deepEqual(validate('agent-provider.v1.json', rs.provider), [], 'the chosen tool as agent-provider.v1');
  for (const a of v.agents.filter((x) => x.adapter)) assert.deepEqual(validate('agent-provider.v1.json', a.provider), [], `${a.id} as agent-provider.v1`);
  assert.equal(by.opencode.provider.tiers.normal.model, 'default', "OpenCode's own default until the owner names one");
  await stop(r);
});

test('afs agents scan reports the host\'s tools (agent token only; found rows only, no secret kept)', async () => {
  const bin = path.join(tmp, 'hostbin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.130.0";; login) echo "Logged in using ChatGPT";; esac\n', { mode: 0o755 });
  const home = path.join(tmp, 'hosthome');
  fs.mkdirSync(home, { recursive: true });
  const res = await run(process.execPath, [path.join(REPO, 'cli/bin/afs'), 'agents', 'scan'], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, AFS_URL: base, AFS_TOKEN_FILE: path.join(DATA, 'server', 'secrets', 'agent.token') } });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /agent scan sent: found codex/);
  const h = await session();
  const codex = (await agentsView(h)).agents.find((a) => a.id === 'codex');
  assert.equal(codex.host.version, '0.130.0');
  assert.equal(codex.host.method, 'chatgpt');
  const runnerTok = fs.readFileSync(path.join(DATA, 'server', 'secrets', 'runner.token'), 'utf8').trim();
  const r = await fetch(base + '/api/v1/agent/agents/scan', { method: 'POST', headers: { authorization: 'Bearer ' + runnerTok, 'content-type': 'application/json' }, body: '{"agents":[]}' });
  assert.equal(r.status, 403, 'the runner never reports host scans');
});

test('keys typed into Settings are write-only and only the runner reads the chosen tool\'s', async () => {
  const h = await session();
  assert.equal((await fetch(base + '/api/v1/agents/codex/key', { method: 'PUT', headers: { ...h, 'x-afs-csrf': 'wrong' }, body: JSON.stringify({ api_key: 'k' }) })).status, 403, 'CSRF');
  assert.equal((await fetch(base + '/api/v1/agents/antigravity/key', { method: 'PUT', headers: h, body: JSON.stringify({ api_key: 'k' }) })).status, 404, 'no adapter, no key');
  assert.equal((await fetch(base + '/api/v1/agents/opencode/key', { method: 'PUT', headers: h, body: JSON.stringify({ api_key: 'k' }) })).status, 400, 'OpenCode needs the provider');
  assert.equal((await fetch(base + '/api/v1/agents/codex/key', { method: 'PUT', headers: h, body: JSON.stringify({ api_key: 'test-only-codex-key' }) })).status, 200);
  const v = await agentsView(h);
  assert.equal(JSON.stringify(v).includes('test-only-codex-key'), false, 'never returned');
  assert.equal(v.agents.find((a) => a.id === 'codex').key.set, true);
  const file = path.join(DATA, 'server', 'secrets', 'agents', 'codex.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const runnerTok = fs.readFileSync(path.join(DATA, 'server', 'secrets', 'runner.token'), 'utf8').trim();
  const cred = (b, tok = runnerTok) => fetch(`${base}/api/v1/agent/runner/credential?backend=${b}`, { headers: { authorization: 'Bearer ' + tok } });
  assert.equal((await cred('codex')).status, 403, 'not the chosen tool yet');
  await setting(h, 'agent.runner.backend', 'codex');
  assert.equal((await (await cred('codex')).json()).key.api_key, 'test-only-codex-key');
  assert.equal((await cred('codex', agentToken())).status, 403, 'the interactive agent never reads keys');
  await setting(h, 'agent.runner.backend', 'claude-code');
});

const ID = { codex: 'codex', opencode: 'opencode', gemini: 'gemini-cli' }; // fake flavor -> agent tool id
for (const flavor of ['codex', 'opencode', 'gemini']) {
  test(`${flavor}: chosen in Settings, it answers with its own permissions and the guard, streams steps, resumes`, async () => {
    const h = await session();
    if (flavor === 'opencode') assert.equal((await fetch(base + '/api/v1/agents/opencode/key', { method: 'PUT', headers: h, body: JSON.stringify({ api_key: 'test-only-oc-key', provider: 'openrouter' }) })).status, 200);
    const env = flavor === 'gemini' ? { GEMINI_API_KEY: 'test-only-gemini-env-key' } : {};
    await setting(h, 'agent.runner.backend', ID[flavor]);
    await setting(h, 'agent.runner.model', 'hard');
    const r = startRunner(env);
    await connected(r);
    const t = await chat(h, `what is in old? (${flavor})`);
    await reply(h, t.id);
    const th = await thread(h, t.id);
    assert.equal(th.thread.status, 'done');
    assert.match(th.messages.find((m) => m.role === 'claude').text, new RegExp(flavor));
    const [call] = r.records();
    assert.equal(call.flavor, flavor);
    assert.deepEqual(call.guarded, { forbidden: 2, takeover: 2, allowed: 0 }, 'the guard the tool calls denies and allows as it should');
    assert.equal(call.env.AFS_CLAUDE_ROLE, 'runner');
    assert.match(call.env.AFS_LEASE, /^\d+$/);
    if (flavor === 'codex') {
      assert.equal(call.env.CODEX_API_KEY, 'test-only-codex-key', 'the key from Settings');
      assert.ok(call.env.CODEX_HOME.startsWith(r.data), 'its own home, not ~/.codex');
      assert.equal(call.args[call.args.indexOf('-m') + 1], 'gpt-5.5');
      assert.ok(call.args.includes('model_reasoning_effort="xhigh"'), 'the hard tier');
      assert.match(call.config.toml, /approval_policy = "never"/);
      assert.match(call.prompt, /Skill afs-serve/, 'skills inlined on the first message');
    }
    if (flavor === 'opencode') {
      assert.equal(JSON.parse(call.env.OPENCODE_AUTH_CONTENT).openrouter.key, 'test-only-oc-key');
      assert.equal(call.config.opencode.permission.bash['*'], 'deny');
      assert.ok(!call.args.includes('--model'), 'no model named: OpenCode\'s default');
      assert.doesNotMatch(call.prompt, /Skill afs-serve/, 'native skills: not inlined');
    }
    if (flavor === 'gemini') {
      assert.equal(call.env.GEMINI_API_KEY, 'test-only-gemini-env-key', 'the key from .env');
      assert.equal(call.args[call.args.indexOf('-m') + 1], 'pro');
      assert.equal(call.config.settings.security.auth.selectedType, 'gemini-api-key');
      assert.ok(call.args.includes('--session-id'));
    }
    for (const k of ['CODEX_API_KEY', 'GEMINI_API_KEY', 'OPENCODE_AUTH_CONTENT']) if (!(flavor === 'codex' && k === 'CODEX_API_KEY') && !(flavor === 'gemini' && k === 'GEMINI_API_KEY') && !(flavor === 'opencode' && k === 'OPENCODE_AUTH_CONTENT')) assert.equal(call.env[k], undefined, `${k} does not reach ${flavor}`);
    // The runner posts its steps as it streams them, so the last ones can land just after the reply: wait for them.
    let steps;
    const stepsIn = async () => {
      steps = await (await fetch(`${base}/api/v1/threads/${t.id}/steps`, { headers: h })).json();
      return steps.steps.some((s) => s.kind === 'tool' && s.tool === 'afs show' && s.model?.provider === ID[flavor]) && steps.steps.some((s) => s.kind === 'done');
    };
    await until(stepsIn, 10000, 'the steps');
    assert.ok(steps.steps.some((s) => s.kind === 'tool' && s.tool === 'afs show' && s.model?.provider === ID[flavor]), 'steps reached the thread');
    assert.ok(steps.steps.some((s) => s.kind === 'done'), 'the run ends with a done step');
    for (const st of steps.steps) assert.deepEqual(validate('agent-step.v1.json', { ...st, task: 't000000000000' }), [], 'agent-step.v1 (a thread run has no task id)');
    assert.equal(JSON.stringify(steps).includes('for-agent'), false, 'never the arguments');
    // The next message resumes the same session.
    await say(h, t.id, 'and now?');
    await until(() => r.records().length === 2, 15000, 'the second run');
    const second = r.records()[1];
    if (flavor === 'codex') assert.deepEqual(second.args.slice(0, 3), ['exec', 'resume', '019a0000-0000-7000-8000-00000000c0de']);
    if (flavor === 'opencode') assert.equal(second.args[second.args.indexOf('--session') + 1], 'ses_fake0000000000000000000001');
    if (flavor === 'gemini') assert.equal(second.args[second.args.indexOf('--resume') + 1], call.args[call.args.indexOf('--session-id') + 1]);
    assert.doesNotMatch(second.prompt, /Skill afs-serve/, 'instructions only once per session');
    const ledger = fs.readFileSync(path.join(r.data, 'spend.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(ledger[0].backend, ID[flavor]);
    if (flavor === 'opencode') assert.equal(ledger[0].usd_reported, true);
    else assert.equal(ledger[0].usd_reported, false, 'tokens only');
    assert.ok(ledger[0].tokens.input > 0);
    await stop(r);
    await setting(h, 'agent.runner.model', 'sonnet');
  });
}

test('codex: a refused credential pauses the runner with that tool\'s name', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'codex');
  const r = startRunner({ FAKE_AGENT_MODE: 'auth' });
  await connected(r);
  const t = await chat(h, 'auth please');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.role === 'claude'), 15000, 'the failure note');
  assert.match((await thread(h, t.id)).messages.find((m) => m.role === 'claude').text, /could not sign in to Codex CLI/);
  const rs = await (await fetch(base + '/api/v1/agent/runner', { headers: { authorization: 'Bearer ' + agentToken() } })).json();
  assert.equal(rs.paused, true);
  assert.match(rs.paused_reason, /Codex CLI credential/);
  await setting(h, 'agent.runner.paused', false);
  await stop(r);
});

test('codex: "delete X" ends as a proposed plan, never a write', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'codex');
  const target = path.join(VOL, 'old', 'junk.tmp');
  const r = startRunner({ FAKE_AGENT_MODE: 'propose', FAKE_CLAUDE_TARGET: target, FAKE_CLAUDE_RECYCLE_TO: path.join(VOL, '.afs-recycle', 'x', 'old', 'junk.tmp') });
  await connected(r);
  const t = await chat(h, 'delete old/junk.tmp');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.action?.type === 'proposal'), 15000, 'a proposal');
  assert.ok(fs.existsSync(target), 'nothing was written');
  await stop(r);
});

test('the runner\'s own limits: Codex stops at the turn cap, OpenCode at the per-run USD cap', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'codex');
  await setting(h, 'agent.runner.max_turns', 5);
  let r = startRunner({ FAKE_AGENT_MODE: 'steps' });
  await connected(r);
  let t = await chat(h, 'many steps');
  await reply(h, t.id);
  let msg = (await thread(h, t.id)).messages.find((m) => m.role === 'claude');
  assert.match(msg.text, /Stopped: it reached the limit of 5 steps/);
  assert.equal((await thread(h, t.id)).thread.status, 'failed');
  await stop(r);
  await setting(h, 'agent.runner.max_turns', 40);
  await setting(h, 'agent.runner.backend', 'opencode');
  // A per-run money limit only when the owner sets one (none by default).
  await setting(h, 'agent.runner.max_usd_run', 1);
  r = startRunner({ FAKE_AGENT_MODE: 'costly' });
  await connected(r);
  t = await chat(h, 'an expensive one');
  await reply(h, t.id);
  msg = (await thread(h, t.id)).messages.find((m) => m.role === 'claude');
  assert.match(msg.text, /Stopped: it reached the per-request limit of \$1/);
  await stop(r);
  await setting(h, 'agent.runner.max_usd_run', null);
});

test('a chosen tool with no credential gets a note, not a run; no lease is taken', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'gemini-cli'); // no GEMINI_API_KEY, no key in Settings, no login
  const r = startRunner();
  await connected(r);
  const t = await chat(h, 'gemini without a key');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.role === 'system' && /no credential/.test(m.text)), 15000, 'the note');
  assert.equal(r.records().length, 0);
  const lease = await (await fetch(`${base}/api/v1/agent/leases/${t.id}`, { headers: { authorization: 'Bearer ' + agentToken() } })).json();
  assert.equal(lease.lease, null);
  await stop(r);
});

test('a mounted login folder: the runner copies the sign-in into its own folder (0600) and Settings says "login"', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'gemini-cli');
  const r0 = startRunner();
  fs.mkdirSync(path.join(r0.logins, 'gemini-cli'), { recursive: true });
  fs.writeFileSync(path.join(r0.logins, 'gemini-cli', 'oauth_creds.json'), '{"test": "not a real sign-in"}');
  await connected(r0);
  const t = await chat(h, 'gemini with a mounted sign-in');
  await reply(h, t.id);
  const copy = path.join(r0.data, 'gemini', '.gemini', 'oauth_creds.json');
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  assert.equal(r0.records()[0].config.settings.security.auth.selectedType, 'oauth-personal');
  await until(async () => (await agentsView(h)).agents.find((a) => a.id === 'gemini-cli').runner?.credential === 'login', 10000, 'the report');
  await stop(r0);
  await setting(h, 'agent.runner.backend', 'claude-code');
});

test('codex outside the runner image (no managed guard hook) gets a note, not a run', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'codex');
  const r = startRunner({ AFS_CODEX_REQUIREMENTS: path.join(tmp, 'no-such-requirements.toml') });
  await connected(r);
  const t = await chat(h, 'codex without its managed hook');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.role === 'system' && /not a managed Codex hook/.test(m.text)), 15000, 'the note');
  assert.equal(r.records().length, 0);
  await until(async () => /managed/.test((await agentsView(h)).agents.find((a) => a.id === 'codex').ready_why || ''), 10000, 'Settings says why');
  await stop(r);
  await setting(h, 'agent.runner.backend', 'claude-code');
});

test('a tool that is not in the image gets a note', async () => {
  const h = await session();
  await setting(h, 'agent.runner.backend', 'opencode');
  const r = startRunner({ OPENCODE_BIN: path.join(tmp, 'no-such-opencode') });
  await connected(r);
  const t = await chat(h, 'opencode missing');
  await until(async () => (await thread(h, t.id)).messages.some((m) => m.role === 'system' && /isn't installed in the runner image/.test(m.text)), 15000, 'the note');
  await stop(r);
  await setting(h, 'agent.runner.backend', 'claude-code');
  void serverLog;
});
