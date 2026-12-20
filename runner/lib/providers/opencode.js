// OpenCode: `opencode run --format json` (resume: --session <id>). Its own folders under the runner's data folder
// (XDG_CONFIG_HOME, XDG_DATA_HOME: config, sessions, a sign-in made for the runner), never the host's.
// Permissions, all of them OpenCode's own plus the guard:
//   - the permission map (OPENCODE_CONFIG_CONTENT): bash only for the afs commands of manifests/runner-commands.json,
//     everything else denied; edit, webfetch, websearch, task, lsp and question denied; reads outside the repo only
//     in the volumes and the temp folder (external_directory); .env files denied;
//   - a tool.execute.before plugin (runner/agents/opencode/afs-guard.js) = the guard hook (role runner);
//   - no MCP, no sharing, no auto-update, no project config from the repo.
// Native: AGENTS.md and the skills in .claude/skills. Cost: USD per step (step_finish), summed per run.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { commands, patText, readRoots, step, thinkStep, AUTH_RE } = require('./common');

function configContent(run) {
  const c = commands(run.repo);
  const bash = { '*': 'deny' };
  for (const p of c.allow) bash[patText(p)] = 'allow';
  for (const p of c.deny) bash[patText(p)] = 'deny'; // last match wins: the admin's commands stay denied
  const ext = { '*': 'deny' };
  for (const r of [...readRoots(run.env), '/tmp']) ext[`${r}/**`] = 'allow';
  const plugin = path.join(run.repo, 'runner', 'agents', 'opencode', 'afs-guard.js');
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    mcp: {},
    plugin: [`file://${plugin}`],
    permission: {
      '*': 'deny',
      bash,
      read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '*.env.example': 'allow' },
      glob: 'allow', grep: 'allow', list: 'allow', skill: 'allow', todowrite: 'allow', todoread: 'allow',
      edit: 'deny', webfetch: 'deny', websearch: 'deny', codesearch: 'deny', task: 'deny', lsp: 'deny', question: 'deny', doom_loop: 'deny',
      external_directory: ext,
    },
  };
}

/** OPENCODE_AUTH_CONTENT for a key typed into Settings: {"<provider>": {"type": "api", "key": "…"}}. */
const authContent = (provider, key) => JSON.stringify({ [provider]: { type: 'api', key } });

module.exports = {
  id: 'opencode',
  title: 'OpenCode',
  sessionMode: 'capture',
  costMode: 'run',
  inlineInstructions: false,
  limits: { turns: 'runner', usd: 'runner' },
  bin: (env) => env.OPENCODE_BIN || 'opencode',
  versionArgs: ['--version'],
  home: (data) => path.join(data, 'opencode'),
  ownLogin: (home) => [path.join(home, 'data', 'opencode', 'auth.json')],
  keyEnv: (key) => ({ OPENCODE_AUTH_CONTENT: authContent(key.provider || 'anthropic', key.api_key) }),
  configContent,
  authContent,

  prepare(run) {
    for (const d of ['config', 'data', 'state']) fs.mkdirSync(path.join(run.home, d), { recursive: true, mode: 0o700 });
    // A mounted login folder: its auth.json goes to OpenCode in memory, not to disk.
    const mounted = (run.credential?.files || []).find(([src]) => src.endsWith('auth.json'));
    run.loginContent = null;
    if (mounted) {
      try {
        run.loginContent = fs.readFileSync(mounted[0], 'utf8');
      } catch {}
    }
  },

  argv(run) {
    const m = run.model.model ? ['--model', run.model.model] : [];
    const v = run.model.effort ? ['--variant', run.model.effort] : [];
    const files = (run.images || []).flatMap((f) => ['--file', f]);
    return ['run', '--format', 'json', '--dir', run.repo, ...m, ...v, ...files, ...(run.session.resume && run.session.id ? ['--session', run.session.id] : []), run.prompt];
  },

  env(run) {
    return {
      XDG_CONFIG_HOME: path.join(run.home, 'config'), XDG_DATA_HOME: path.join(run.home, 'data'), XDG_STATE_HOME: path.join(run.home, 'state'),
      XDG_CACHE_HOME: path.join(run.env.TMPDIR || '/tmp', 'opencode-cache'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(configContent(run)),
      OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_SHARE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      AFS_GUARD: path.join(run.repo, '.claude', 'hooks', 'afs-guard.py'),
      ...(run.loginContent ? { OPENCODE_AUTH_CONTENT: run.loginContent } : {}),
    };
  },

  parser() {
    const st = { session: null, text: '', steps: 0, usd: 0, sawUsd: false, tokens: { input: 0, output: 0, cached: 0 }, failed: null, finished: false };
    return {
      feed(ev) {
        const out = [];
        if (ev.sessionID && !st.session) {
          st.session = ev.sessionID;
          out.push({ type: 'session', id: ev.sessionID }, { type: 'init', version: '', tools: [], skills: 0 });
        }
        const p = ev.part || {};
        if (ev.type === 'tool_use') {
          st.steps++;
          out.push(step(p.tool, p.state?.input));
        } else if (ev.type === 'text' && p.text) {
          st.text = p.text;
          out.push(thinkStep());
        } else if (ev.type === 'step_finish') {
          if (typeof p.cost === 'number') {
            st.usd += p.cost;
            st.sawUsd = true;
          }
          const tk = p.tokens || {};
          st.tokens.input += tk.input || 0;
          st.tokens.output += (tk.output || 0) + (tk.reasoning || 0);
          st.tokens.cached += tk.cache?.read || 0;
          if (p.reason === 'stop') st.finished = true;
          out.push({ type: 'usage', usd: st.sawUsd ? st.usd : null, tokens: { ...st.tokens } });
        } else if (ev.type === 'error') {
          const e = ev.error || {};
          const msg = String(e.data?.message || e.message || e.name || 'OpenCode failed');
          st.failed = msg;
          if (e.name === 'ProviderAuthError' || e.data?.statusCode === 401 || e.data?.statusCode === 403 || AUTH_RE.test(msg)) out.push({ type: 'auth_error', message: 'the credential was refused' });
        }
        return out;
      },
      finish() {
        if (!st.session && !st.failed) return null;
        return { text: st.failed && !st.text ? st.failed : st.text, is_error: !!st.failed, turns: st.steps, usd: st.sawUsd ? st.usd : null, tokens: st.tokens, denials: 0, session: st.session };
      },
    };
  },
};
