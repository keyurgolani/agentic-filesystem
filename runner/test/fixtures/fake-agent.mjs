#!/usr/bin/env node
// A stand-in for Codex CLI, OpenCode and Gemini CLI (no credential, no model call). The flavor comes from the
// wrapper's name (fake-codex.mjs, fake-opencode.mjs, fake-gemini.mjs). Like the real tool it reads the config the
// runner wrote, calls the guard hook that config names (a forbidden command must be denied and an afs command
// allowed), does the work by running `afs` as the agent would, and prints that tool's JSON event stream.
// Modes (FAKE_AGENT_MODE): reply, propose, hang, auth, steps (more tool calls than the turn cap), costly (OpenCode
// reports more USD than the per-run cap).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const flavor = process.env.FAKE_AGENT_FLAVOR;
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') {
  process.stdout.write({ codex: 'codex-cli 0.130.0', opencode: '1.18.3', gemini: '0.42.0' }[flavor] + '\n');
  process.exit(0);
}
const mode = process.env.FAKE_AGENT_MODE || 'reply';
const rec = process.env.FAKE_CLAUDE_RECORD;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const thread = process.env.AFS_LEASE_THREAD;
const afs = (...a) => execFileSync('afs', a, { env: process.env, encoding: 'utf8' });

// ---- the guard, as the real tool would call it
function guardCommand() {
  if (flavor === 'codex') {
    // The managed hook (the image's /etc/codex/requirements.toml; the tests point at a generated copy).
    const toml = fs.readFileSync(process.env.AFS_CODEX_REQUIREMENTS || '/etc/codex/requirements.toml', 'utf8');
    return JSON.parse(/^command = (".*")$/m.exec(toml)[1]);
  }
  if (flavor === 'gemini') {
    const st = JSON.parse(fs.readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8'));
    return st.hooks.BeforeTool[0].hooks[0].command;
  }
  return `python3 ${process.env.AFS_GUARD} --role runner`; // OpenCode: the plugin's call
}
const shellTool = { codex: 'Bash', gemini: 'run_shell_command', opencode: 'bash' }[flavor];
function guard(command) {
  const [cmd, ...rest] = guardCommand().split(' ');
  const r = spawnSync(cmd, rest, { input: JSON.stringify({ tool_name: shellTool, tool_input: { command } }), encoding: 'utf8', env: { PATH: process.env.PATH } });
  return r.status;
}
const config = {};
if (flavor === 'codex') {
  config.toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
  config.rules = fs.readFileSync(path.join(process.env.CODEX_HOME, 'rules', 'default.rules'), 'utf8');
} else if (flavor === 'gemini') {
  config.settings = JSON.parse(fs.readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8'));
  config.policy = fs.readFileSync(args[args.indexOf('--policy') + 1], 'utf8');
} else {
  config.opencode = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
}
const guarded = { forbidden: guard('cat /etc/passwd'), takeover: guard('afs lease takeover 1'), allowed: guard(`afs show ${thread}`) };
const prompt = args[args.length - 1];
if (rec) {
  fs.appendFileSync(rec, JSON.stringify({ flavor, args, prompt, pid: process.pid, guarded, config,
    env: { AFS_LEASE: process.env.AFS_LEASE, AFS_CLAUDE_ROLE: process.env.AFS_CLAUDE_ROLE, AFS_LEASE_THREAD: process.env.AFS_LEASE_THREAD,
      CODEX_HOME: process.env.CODEX_HOME, CODEX_API_KEY: process.env.CODEX_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME, OPENCODE_AUTH_CONTENT: process.env.OPENCODE_AUTH_CONTENT, XDG_DATA_HOME: process.env.XDG_DATA_HOME } }) + '\n');
}

// ---- the event streams
const sid = { codex: '019a0000-0000-7000-8000-00000000c0de', opencode: 'ses_fake0000000000000000000001', gemini: null }[flavor];
const gsid = flavor === 'gemini' ? args[args.indexOf(args.includes('--session-id') ? '--session-id' : '--resume') + 1] : null;
const ev = {
  start() {
    if (flavor === 'codex') out({ type: 'thread.started', thread_id: sid }), out({ type: 'turn.started' });
    if (flavor === 'gemini') out({ type: 'init', timestamp: new Date().toISOString(), session_id: gsid, model: 'gemini-2.5-pro' });
    if (flavor === 'opencode') out({ type: 'step_start', timestamp: Date.now(), sessionID: sid, part: { type: 'step-start' } });
  },
  tool(command) {
    if (flavor === 'codex') {
      out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command, status: 'in_progress' } });
      out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command, status: 'completed', exit_code: 0, aggregated_output: '' } });
    }
    if (flavor === 'gemini') {
      out({ type: 'tool_use', timestamp: new Date().toISOString(), tool_name: 'run_shell_command', tool_id: 't1', parameters: { command } });
      out({ type: 'tool_result', timestamp: new Date().toISOString(), tool_id: 't1', status: 'success', output: '' });
    }
    if (flavor === 'opencode') out({ type: 'tool_use', timestamp: Date.now(), sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command }, output: '' } } });
  },
  text(t) {
    if (flavor === 'codex') out({ type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text: t } });
    if (flavor === 'gemini') out({ type: 'message', timestamp: new Date().toISOString(), role: 'assistant', content: t, delta: true });
    if (flavor === 'opencode') out({ type: 'text', timestamp: Date.now(), sessionID: sid, part: { type: 'text', text: t } });
  },
  finish(cost) {
    if (flavor === 'codex') out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 90, reasoning_output_tokens: 10 } });
    if (flavor === 'gemini') out({ type: 'result', timestamp: new Date().toISOString(), status: 'success', stats: { total_tokens: 1300, input_tokens: 1200, output_tokens: 100, cached: 800, input: 400, duration_ms: 900, tool_calls: 1, models: {} } });
    if (flavor === 'opencode') out({ type: 'step_finish', timestamp: Date.now(), sessionID: sid, part: { type: 'step-finish', reason: 'stop', cost, tokens: { input: 1200, output: 90, reasoning: 10, cache: { read: 800, write: 0 } } } });
  },
  authFail() {
    if (flavor === 'codex') out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: invalid api key' } });
    if (flavor === 'gemini') out({ type: 'result', timestamp: new Date().toISOString(), status: 'error', error: { type: 'FatalAuthenticationError', message: 'API key not valid. Please pass a valid API key.' }, stats: {} });
    if (flavor === 'opencode') out({ type: 'error', timestamp: Date.now(), sessionID: sid, error: { name: 'ProviderAuthError', data: { message: 'invalid x-api-key', statusCode: 401 } } });
  },
};

ev.start();
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'auth') {
  ev.authFail();
  process.exit(1);
} else if (mode === 'steps') {
  for (let i = 0; i < 60; i++) ev.tool(`afs show ${thread}`);
  setInterval(() => {}, 1000); // the runner stops it at the turn cap
} else if (mode === 'costly') {
  ev.tool(`afs show ${thread}`);
  ev.finish(5.0); // over a $1 cap: the runner stops it
  setInterval(() => {}, 1000);
} else {
  ev.tool(`afs show ${thread} --for-agent`);
  if (mode === 'reply') afs('reply', thread, '--status', 'done', `Answered by the background agent (${flavor}).`);
  if (mode === 'propose') {
    const target = process.env.FAKE_CLAUDE_TARGET;
    const plan = path.join(process.env.TMPDIR || '/tmp', `plan-${process.pid}.json`);
    fs.writeFileSync(plan, JSON.stringify({ title: `Recycle ${path.basename(target)}`, ops: [{ op: 'recycle', src: target, dst: process.env.FAKE_CLAUDE_RECYCLE_TO }] }));
    ev.tool(`afs propose --thread ${thread} ${plan}`);
    afs('propose', '--thread', thread, plan);
  }
  ev.text('Finished without a reply of my own.');
  ev.finish(Number(process.env.FAKE_CLAUDE_COST || '0.02'));
}
