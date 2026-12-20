// Gemini CLI: `gemini -p --output-format stream-json` (sessions: --session-id <uuid>, then --resume <uuid>). Its own
// home (GEMINI_CLI_HOME in the runner's data folder), never the host's ~/.gemini.
// Permissions, all of them Gemini CLI's own plus the guard:
//   - system settings (GEMINI_CLI_SYSTEM_SETTINGS_PATH, the highest-precedence file): no sandbox relaunch, no MCP,
//     no telemetry or usage statistics, no auto-update, AGENTS.md as the context file, a turn cap, hooks on;
//   - a policy file (--policy): every tool denied but the read tools and the afs commands of
//     manifests/runner-commands.json; the admin's commands denied above that; ask_user means deny when headless;
//   - a BeforeTool hook = the guard hook (role runner);
//   - --approval-mode default (never yolo).
// Skills are inlined into the first prompt of a session. Cost: tokens only (the result event's stats).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { commands, patText, readRoots, step, thinkStep, AUTH_RE } = require('./common');

const READ_TOOLS = ['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory', 'write_todos', 'complete_task'];
const q = (s) => JSON.stringify(String(s));

function policyText(repo) {
  const c = commands(repo);
  const rules = ['# Written by afs-runner (docs/agent.md): the background agent\'s Gemini CLI policy.',
    '[[rule]]', 'toolName = "*"', 'decision = "deny"', 'priority = 10', '',
    '[[rule]]', `toolName = [${READ_TOOLS.map(q).join(', ')}]`, 'decision = "allow"', 'priority = 100', ''];
  for (const p of c.allow) rules.push('[[rule]]', 'toolName = "run_shell_command"', `commandPrefix = ${q(patText(p, false))}`, 'decision = "allow"', 'priority = 200', '');
  for (const p of c.deny) rules.push('[[rule]]', 'toolName = "run_shell_command"', `commandPrefix = ${q(patText(p, false))}`, 'decision = "deny"', 'priority = 900', '');
  return rules.join('\n');
}

function systemSettings(run, authType) {
  const guard = `python3 ${path.join(run.repo, '.claude', 'hooks', 'afs-guard.py')} --role runner`;
  return {
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false, checkpointing: { enabled: false } },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    security: { folderTrust: { enabled: false }, ...(authType ? { auth: { selectedType: authType } } : {}) },
    context: { fileName: ['AGENTS.md'] },
    model: { maxSessionTurns: Number(run.settings.max_turns || 40) },
    tools: { sandbox: false },
    skills: { enabled: false },
    mcpServers: {},
    hooksConfig: { enabled: true },
    hooks: { BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: guard, timeout: 30000 }] }] },
  };
}

module.exports = {
  id: 'gemini-cli',
  title: 'Gemini CLI',
  sessionMode: 'assign',
  costMode: 'none',
  inlineInstructions: true,
  limits: { turns: 'native', usd: 'none' },
  bin: (env) => env.GEMINI_BIN || 'gemini',
  versionArgs: ['--version'],
  home: (data) => path.join(data, 'gemini'),
  ownLogin: (home) => [path.join(home, '.gemini', 'oauth_creds.json')],
  keyEnv: (key) => ({ GEMINI_API_KEY: key.api_key }),
  loginHome: (home) => path.join(home, '.gemini'),
  policyText,
  systemSettings,

  prepare(run) {
    fs.mkdirSync(path.join(run.home, '.gemini'), { recursive: true, mode: 0o700 });
    const auth = run.credential?.env?.GEMINI_API_KEY ? 'gemini-api-key' : run.credential?.kind === 'login' ? 'oauth-personal' : null;
    fs.writeFileSync(path.join(run.home, 'system-settings.json'), JSON.stringify(systemSettings(run, auth), null, 1), { mode: 0o600 });
    fs.writeFileSync(path.join(run.home, 'policy.toml'), policyText(run.repo), { mode: 0o600 });
  },

  argv(run) {
    // Only folders that exist here: Gemini CLI stops at start on a missing --include-directories folder.
    const dirs = [...new Set([...readRoots(run.env), run.env.TMPDIR || '/tmp'])].filter((d) => {
      try {
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
    return [
      '-p', run.prompt,
      '--output-format', 'stream-json',
      '--approval-mode', 'default',
      '--policy', path.join(run.home, 'policy.toml'),
      ...(run.model.model ? ['-m', run.model.model] : []),
      ...(run.session.resume ? ['--resume', run.session.id] : ['--session-id', run.session.id]),
      ...dirs.flatMap((d) => ['--include-directories', d]),
    ];
  },

  env(run) {
    return {
      GEMINI_CLI_HOME: run.home, GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(run.home, 'system-settings.json'),
      GEMINI_TELEMETRY_ENABLED: 'false', GEMINI_CLI_NO_RELAUNCH: 'true', NO_BROWSER: 'true', NO_COLOR: '1',
    };
  },

  parser() {
    const st = { session: null, text: '', steps: 0, tokens: null, failed: null, result: null, denials: 0 };
    return {
      feed(ev) {
        const out = [];
        if (ev.type === 'init') {
          st.session = ev.session_id || null;
          out.push({ type: 'init', version: '', tools: [], skills: 0, model: ev.model });
        } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
          st.text = ev.delta ? st.text + ev.content : ev.content;
        } else if (ev.type === 'tool_use') {
          if (st.text) out.push(thinkStep());
          st.text = '';
          st.steps++;
          out.push(step(ev.tool_name, ev.parameters));
        } else if (ev.type === 'tool_result' && ev.status === 'error') {
          st.denials += /polic|denied|blocked|not allowed/i.test(String(ev.error?.message || '')) ? 1 : 0;
        } else if (ev.type === 'error') {
          if (ev.severity === 'error') st.failed = String(ev.message || 'Gemini CLI failed');
          if (AUTH_RE.test(String(ev.message || ''))) out.push({ type: 'auth_error', message: 'the credential was refused' });
        } else if (ev.type === 'result') {
          st.result = ev;
          const s = ev.stats || {};
          st.tokens = { input: s.input_tokens || 0, output: s.output_tokens || 0, cached: s.cached || 0 };
          if (ev.status && ev.status !== 'success') {
            st.failed = String(ev.error?.message || ev.status);
            if (AUTH_RE.test(st.failed)) out.push({ type: 'auth_error', message: 'the credential was refused' });
          }
          out.push({ type: 'usage', tokens: st.tokens });
        }
        return out;
      },
      finish() {
        if (!st.result && !st.failed) return null;
        return { text: st.failed && !st.text ? st.failed : st.text, is_error: !!st.failed, turns: st.result?.stats?.tool_calls ?? st.steps, usd: null, tokens: st.tokens, denials: st.denials, session: st.session };
      },
    };
  },
};
