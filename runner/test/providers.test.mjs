// The agent providers (runner/lib/providers) without a server: each adapter's command line, environment and config
// files, its stream parser on that tool's event format, model tiers, the credential order, and the permission
// files generated from manifests/runner-commands.json (checked against the guard hook itself).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const REPO = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const P = require(path.join(REPO, 'runner/lib/providers'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-prov-'));
const GUARD = path.join(REPO, '.claude/hooks/afs-guard.py');

const baseRun = (p, extra = {}) => ({
  repo: REPO, home: path.join(tmp, p.id), env: { AFS_VOLUMES: '/srv/media', AFS_HOST_ROOT: '/host', TMPDIR: '/tmp' }, settings: { max_turns: 40, max_usd_run: 1 },
  thread: 7, msg: 9, kind: 'chat', session: { id: 'sess-1', resume: false }, credential: { kind: 'key', env: {} }, model: { model: null, effort: null },
  childEnv: { AFS_URL: 'http://web:8080', AFS_TOKEN_FILE: '/data/runner/runner.token', AFS_LEASE: '5', AFS_LEASE_THREAD: '7', AFS_AGENT_ID: 'runner-x', AFS_CACHE_DIR: '/tmp/afs-cache', AFS_VOLUMES: '/srv/media', PATH: '/app/cli/bin:/usr/bin' },
  prompt: 'New message in thread 7', ...extra,
});
const guard = (tool, input) => spawnSync('python3', [GUARD, '--role', 'runner'], { input: JSON.stringify({ tool_name: tool, tool_input: input }), encoding: 'utf8', env: { PATH: process.env.PATH, XDG_CACHE_HOME: '/nonexistent' } }).status;

test('model tiers: a tier, a Claude alias or a model id, with an effort after @', () => {
  const codexTiers = { easy: 'gpt-5.4-mini', normal: 'gpt-5.5', hard: 'gpt-5.5@xhigh' };
  assert.deepEqual(P.resolveModel('sonnet', 'claude-code', { easy: 'haiku', normal: 'sonnet', hard: 'opus' }), { model: 'sonnet', effort: null, tier: 'normal' });
  assert.equal(P.resolveModel('hard', 'claude-code', { hard: 'opus' }).model, 'opus');
  assert.equal(P.resolveModel('claude-sonnet-5-5', 'claude-code', {}).model, 'claude-sonnet-5-5');
  assert.deepEqual(P.resolveModel('sonnet', 'codex', codexTiers), { model: 'gpt-5.5', effort: null, tier: 'normal' });
  assert.deepEqual(P.resolveModel('opus', 'codex', codexTiers), { model: 'gpt-5.5', effort: 'xhigh', tier: 'hard' });
  assert.deepEqual(P.resolveModel('haiku', 'gemini', { easy: 'flash' }), { model: 'flash', effort: null, tier: 'easy' });
  assert.deepEqual(P.resolveModel('normal', 'opencode', { normal: '' }), { model: null, effort: null, tier: 'normal' }, "empty = the tool's own default");
  assert.equal(P.resolveModel('anthropic/claude-sonnet-5-5', 'opencode', {}).model, 'anthropic/claude-sonnet-5-5');
});

test('every adapter exists for every catalog entry with adapter: true, and nothing else is choosable', () => {
  const cat = P.catalog(REPO);
  const adapters = Object.entries(cat.agents).filter(([, a]) => a.adapter).map(([id]) => id).sort();
  assert.deepEqual(adapters, Object.keys(P.PROVIDERS).sort());
  assert.equal(cat.default, 'claude-code');
  assert.equal(cat.agents.antigravity.adapter, false);
  assert.match(cat.agents.antigravity.reason, /editor window/);
  for (const id of adapters) for (const k of ['vision', 'structured_output', 'model_tiers', 'cost', 'resume', 'stream']) assert.ok(k in cat.agents[id].capabilities, `${id}.${k}`);
});

test('Claude Code: the phase 3 command line, from the shared command list', () => {
  const p = P.get('claude-code');
  const a = p.argv(baseRun(p, { model: { model: 'sonnet' } }));
  const val = (f) => a[a.indexOf(f) + 1];
  assert.equal(val('--permission-mode'), 'dontAsk');
  assert.equal(val('--tools'), 'Bash,Read,Grep,Glob,Skill');
  const allowed = val('--allowedTools').split(',');
  assert.ok(allowed.includes('Bash(afs show *)') && allowed.includes('Bash(afs-apply status *)') && allowed.includes('Read(//srv/media/**)'));
  assert.ok(!allowed.some((x) => /takeover|import-key|tools install/.test(x)));
  assert.equal(val('--session-id'), 'sess-1');
  assert.deepEqual(p.argv(baseRun(p, { session: { id: 'sess-1', resume: true } })).slice(2, 4), ['--resume', 'sess-1']);
  assert.ok(!p.argv(baseRun(p, { settings: { max_turns: 40, max_usd_run: null } })).includes('--max-budget-usd'), 'no per-run cap when none is set');
});

test('Codex: config (approval never, features off, no apply_patch, web search disabled), rules, argv', () => {
  const p = P.get('codex');
  const run = baseRun(p, { model: { model: 'gpt-5.5', effort: 'xhigh' } });
  p.prepare(run);
  const cfg = fs.readFileSync(path.join(run.home, 'config.toml'), 'utf8');
  for (const l of ['approval_policy = "never"', 'web_search = "disabled"', 'include_apply_patch_tool = false', 'apps = false', 'multi_agent = false', 'plugins = false', 'hooks = true', 'persistence = "none"', 'enabled = false'])
    assert.ok(cfg.includes(l), l);
  assert.ok(!cfg.includes('[[hooks.PreToolUse]]'), 'the guard is the image\'s managed hook, not a user hook that waits for a review');
  const rules = fs.readFileSync(path.join(run.home, 'rules', 'default.rules'), 'utf8');
  assert.match(rules, /prefix_rule\(pattern=\["afs","lease","takeover"\], decision="forbidden"/);
  assert.match(rules, /prefix_rule\(pattern=\["afs","show"\], decision="allow"\)/);
  const a = p.argv(run);
  assert.deepEqual(a.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
  assert.equal(a[a.indexOf('-m') + 1], 'gpt-5.5');
  assert.ok(a.includes('model_reasoning_effort="xhigh"'));
  assert.ok(a.includes('shell_environment_policy.set.AFS_LEASE="5"'), 'the afs variables reach shell commands; secrets do not');
  assert.equal(a.at(-1), 'New message in thread 7');
  assert.deepEqual(p.argv({ ...run, session: { id: 'th-1', resume: true } }).slice(0, 3), ['exec', 'resume', 'th-1']);
  assert.equal(p.env(run).CODEX_HOME, run.home);
});

test('Codex: the image\'s managed requirements carry the guard hook, the forbidden commands, no MCP and no web search', () => {
  const t = P.get('codex').requirementsText(REPO, `${GUARD} --role runner`);
  assert.match(t, /^allowed_approval_policies = \["never"\]$/m);
  assert.match(t, /^allowed_web_search_modes = \[\]$/m);
  assert.match(t, /^allow_managed_hooks_only = true$/m);
  assert.ok(t.includes(`managed_dir = "${path.dirname(GUARD)}"`), 'managed hook commands live in managed_dir');
  assert.ok(t.includes(`command = "${GUARD} --role runner"`));
  assert.match(t, /\{ token = "afs" \}, \{ token = "lease" \}, \{ token = "takeover" \}\], decision = "forbidden"/);
  assert.match(t, /^\[mcp_servers\]$/m);
  assert.equal(P.get('codex').problem({ AFS_CODEX_REQUIREMENTS: '/nonexistent' }) !== null, true);
});

test('Codex: the parser on its --json events (session, steps, tokens, auth)', () => {
  const p = P.get('codex').parser();
  const evs = [
    { type: 'thread.started', thread_id: 'th-9' }, { type: 'turn.started' },
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'afs show 7 --for-agent', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'Done: two files.' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 } },
  ].flatMap((e) => p.feed(e));
  assert.deepEqual(evs.find((e) => e.type === 'session'), { type: 'session', id: 'th-9' });
  assert.deepEqual(evs.find((e) => e.type === 'step' && e.kind === 'tool'), { type: 'step', kind: 'tool', tool: 'afs show', title: 'Reading the request' }, 'the subcommand only, never its arguments');
  const r = p.finish();
  assert.equal(r.text, 'Done: two files.');
  assert.equal(r.usd, null, 'Codex reports tokens, not dollars');
  assert.deepEqual(r.tokens, { input: 100, output: 25, cached: 40 });
  const q = P.get('codex').parser();
  assert.ok(q.feed({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }).some((e) => e.type === 'auth_error'));
  assert.equal(q.finish().is_error, true);
});

test('OpenCode: permission map (bash only the afs commands, the admin\'s denied last), guard plugin, parser with USD', () => {
  const p = P.get('opencode');
  const run = baseRun(p, { model: { model: 'anthropic/claude-sonnet-5-5', effort: 'high' } });
  p.prepare(run);
  const env = p.env(run);
  const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.permission['*'], 'deny');
  assert.equal(cfg.permission.bash['*'], 'deny');
  assert.equal(cfg.permission.bash['afs show *'], 'allow');
  assert.equal(cfg.permission.bash['afs lease takeover *'], 'deny');
  const keys = Object.keys(cfg.permission.bash);
  assert.ok(keys.indexOf('afs lease takeover *') > keys.indexOf('afs lease *'), 'last match wins: the deny comes after the allow');
  for (const k of ['edit', 'webfetch', 'websearch', 'task']) assert.equal(cfg.permission[k], 'deny', k);
  assert.equal(cfg.permission.external_directory['/srv/media/**'], 'allow');
  assert.equal(cfg.permission.external_directory['*'], 'deny');
  assert.deepEqual(cfg.mcp, {});
  assert.ok(cfg.plugin[0].endsWith('runner/agents/opencode/afs-guard.js'));
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(JSON.parse(p.keyEnv({ api_key: 'k-test', provider: 'openrouter' }).OPENCODE_AUTH_CONTENT).openrouter.key, 'k-test');
  const a = p.argv(run);
  assert.deepEqual(a.slice(0, 3), ['run', '--format', 'json']);
  assert.equal(a[a.indexOf('--model') + 1], 'anthropic/claude-sonnet-5-5');
  assert.equal(a[a.indexOf('--variant') + 1], 'high');
  assert.ok(p.argv({ ...run, session: { id: 'ses_1', resume: true } }).includes('--session'));
  const parser = p.parser();
  const sid = 'ses_x';
  parser.feed({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } });
  const st = parser.feed({ type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'afs pending' } } } });
  assert.deepEqual([st[0].tool, st[0].title], ['afs pending', 'Checking the queue']);
  parser.feed({ type: 'step_finish', sessionID: sid, part: { reason: 'tool-calls', cost: 0.01, tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 5 } } } });
  parser.feed({ type: 'text', sessionID: sid, part: { type: 'text', text: 'All set.' } });
  const u = parser.feed({ type: 'step_finish', sessionID: sid, part: { reason: 'stop', cost: 0.02, tokens: { input: 10, output: 3, reasoning: 1, cache: { read: 5 } } } });
  assert.ok(Math.abs(u.find((e) => e.type === 'usage').usd - 0.03) < 1e-9, 'USD summed over the run');
  const r = parser.finish();
  assert.equal(r.text, 'All set.');
  assert.equal(r.session, sid);
  const q = p.parser();
  assert.ok(q.feed({ type: 'error', sessionID: sid, error: { name: 'ProviderAuthError', data: { message: 'bad key' } } }).some((e) => e.type === 'auth_error'));
});

test('OpenCode: the guard plugin calls the guard hook and throws on a deny', async () => {
  process.env.AFS_GUARD = GUARD;
  const mod = await import(path.join(REPO, 'runner/agents/opencode/afs-guard.js'));
  const hooks = await mod.AfsGuard({});
  await assert.rejects(hooks['tool.execute.before']({ tool: 'bash' }, { args: { command: 'ls /srv/media' } }), /background agent may only run afs/);
  await assert.rejects(hooks['tool.execute.before']({ tool: 'webfetch' }, { args: { url: 'https://example.com' } }), /may not use webfetch/);
  await assert.rejects(hooks['tool.execute.before']({ tool: 'edit' }, { args: { filePath: '/tmp/x' } }), /never edits/);
  await hooks['tool.execute.before']({ tool: 'bash' }, { args: { command: 'afs show 3 --for-agent' } });
  await hooks['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/srv/media/a.txt' } });
});

test('Gemini CLI: system settings, policy (deny all, allow reads and the afs commands, admin commands denied above), argv, parser', () => {
  const p = P.get('gemini-cli');
  const run = baseRun(p, { credential: { kind: 'key', env: { GEMINI_API_KEY: 'g-test' } }, model: { model: 'pro' } });
  p.prepare(run);
  const st = JSON.parse(fs.readFileSync(path.join(run.home, 'system-settings.json'), 'utf8'));
  assert.equal(st.security.auth.selectedType, 'gemini-api-key');
  assert.equal(st.tools.sandbox, false);
  assert.deepEqual(st.mcpServers, {});
  assert.equal(st.telemetry.enabled, false);
  assert.equal(st.privacy.usageStatisticsEnabled, false);
  assert.deepEqual(st.context.fileName, ['AGENTS.md']);
  assert.equal(st.model.maxSessionTurns, 40);
  assert.equal(st.hooks.BeforeTool[0].hooks[0].command, `python3 ${GUARD} --role runner`);
  const pol = fs.readFileSync(path.join(run.home, 'policy.toml'), 'utf8');
  assert.match(pol, /toolName = "\*"\ndecision = "deny"\npriority = 10/);
  assert.match(pol, /commandPrefix = "afs show"\ndecision = "allow"/);
  assert.match(pol, /commandPrefix = "afs lease takeover"\ndecision = "deny"\npriority = 900/);
  assert.ok(!/write_file|web_fetch/.test(pol.split('decision = "allow"')[0].split('priority = 10')[1] || ''), 'no write or web tool is allowed');
  const a = p.argv(run);
  assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(a[a.indexOf('--approval-mode') + 1], 'default');
  assert.equal(a[a.indexOf('--session-id') + 1], 'sess-1');
  assert.ok(!a.includes('--yolo') && !a.includes('-y'));
  assert.ok(a.includes('/tmp') && !a.includes('/srv/media'), 'only folders that exist (Gemini CLI stops on a missing one)');
  const ra = p.argv({ ...run, session: { id: 'sess-1', resume: true } });
  assert.equal(ra[ra.indexOf('--resume') + 1], 'sess-1');
  assert.ok(!ra.includes('--session-id'));
  const parser = p.parser();
  parser.feed({ type: 'init', session_id: 'sess-1', model: 'gemini-2.5-pro' });
  assert.equal(parser.feed({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 't', parameters: { command: 'afs pending' } }).find((e) => e.kind === 'tool').tool, 'afs pending');
  parser.feed({ type: 'message', role: 'assistant', content: 'Two ', delta: true });
  parser.feed({ type: 'message', role: 'assistant', content: 'files.', delta: true });
  parser.feed({ type: 'result', status: 'success', stats: { input_tokens: 50, output_tokens: 7, cached: 20, tool_calls: 1 } });
  const r = parser.finish();
  assert.equal(r.text, 'Two files.');
  assert.deepEqual(r.tokens, { input: 50, output: 7, cached: 20 });
  const q = p.parser();
  assert.ok(q.feed({ type: 'result', status: 'error', error: { message: 'API key not valid. Please pass a valid API key.' } }).some((e) => e.type === 'auth_error'));
});

test('the permission lists agree with the guard hook: every allowed command passes it, every denied one is refused', () => {
  const c = P.commands(REPO);
  for (const pat of c.allow) assert.equal(guard('Bash', { command: pat.map((w) => (w === '*' ? '12' : w)).join(' ') }), 0, pat.join(' '));
  for (const pat of c.deny) assert.equal(guard('Bash', { command: pat.map((w) => (w === '*' ? '12' : w)).join(' ') }), 2, pat.join(' '));
});

test('credentials: a key from Settings, then .env, then the runner\'s own sign-in, then a mounted login folder', () => {
  const entry = P.catalog(REPO).agents.codex;
  const home = path.join(tmp, 'cred-home');
  const mount = path.join(tmp, 'mount');
  fs.mkdirSync(mount, { recursive: true });
  const keyEnv = P.get('codex').keyEnv;
  const own = [path.join(home, 'auth.json')];
  assert.equal(P.credential(entry, { key: { api_key: 'k' }, env: { CODEX_API_KEY: 'e' }, home, ownLogin: own, loginDir: mount, keyEnv }).env.CODEX_API_KEY, 'k');
  assert.deepEqual(P.credential(entry, { key: null, env: { CODEX_API_KEY: 'e' }, home, ownLogin: own, loginDir: mount, keyEnv }), { kind: 'env', env: { CODEX_API_KEY: 'e' }, files: [] });
  assert.equal(P.credential(entry, { key: null, env: {}, home, ownLogin: own, loginDir: mount, keyEnv }).kind, 'none');
  fs.writeFileSync(path.join(mount, 'auth.json'), '{"test": true}');
  const c = P.credential(entry, { key: null, env: {}, home, ownLogin: own, loginDir: mount, keyEnv });
  assert.equal(c.kind, 'login');
  P.copyLogin(c.files);
  assert.equal(fs.statSync(path.join(home, 'auth.json')).mode & 0o777, 0o600);
  assert.equal(P.credential(entry, { key: null, env: {}, home, ownLogin: own, loginDir: path.join(tmp, 'none'), keyEnv }).kind, 'login', 'the runner\'s own copy counts');
});

test('instructions for tools without native skills: the runner prompt, the rules and every afs skill, once per session', () => {
  const first = P.promptFor({ thread: 3, msg: 4, kind: 'chat', firstInSession: true, inline: true, repo: REPO, title: 'Codex CLI' });
  for (const s of ['afs-serve', 'afs-revise', 'afs-organize-photos', 'Serving rules', 'one plain `afs` command']) assert.ok(first.includes(s), s);
  assert.ok(first.indexOf('Skill afs-serve') < first.indexOf('Skill afs-annotate'), 'afs-serve first');
  const later = P.promptFor({ thread: 3, msg: 5, kind: 'chat', firstInSession: false, inline: true, repo: REPO, title: 'Codex CLI' });
  assert.ok(!later.includes('Serving rules') && later.includes('thread 3'));
  assert.ok(!P.promptFor({ thread: 3, msg: 4, kind: 'chat', firstInSession: true, inline: false, repo: REPO, title: 'OpenCode' }).includes('Serving rules'));
});

test('steps follow agent-step.v1: plain titles, the afs subcommand only, never a file name', () => {
  const d = P.describeStep;
  assert.deepEqual(d('Bash', { command: 'afs org sheet o0123456789ab --folder "Family/Maya 2019"' }), { kind: 'look', tool: 'afs org sheet', title: 'Making contact sheets' });
  assert.deepEqual(d('shell', { command: "/bin/bash -lc 'afs reply 3 --status done \"Moved secret-plans.pdf\"'" }), { kind: 'tool', tool: 'afs reply', title: 'Replying' });
  assert.deepEqual(d('exec_command', { cmd: 'cat /srv/media/passport.jpg' }), { kind: 'tool', tool: 'shell', title: 'Running a command' });
  assert.deepEqual(d('Read', { file_path: '/srv/media/IMG_0001.JPG' }), { kind: 'look', tool: 'read', title: 'Looking at an image' });
  assert.deepEqual(d('read_file', { file_path: '/srv/media/taxes-2025.pdf' }), { kind: 'read', tool: 'read', title: 'Reading a file' });
  assert.equal(d('write_file', { file_path: '/x' }).kind, 'write');
  assert.equal(d('activate_skill', { name: 'afs-serve' }).tool, 'skill');
  for (const t of [d('Bash', { command: 'afs show /srv/media/Maya --for-agent' }), d('read', { filePath: '/srv/media/Maya/a.txt' })])
    assert.ok(!JSON.stringify(t).includes('Maya'), 'no names in a step');
});
