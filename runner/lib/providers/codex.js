// Codex CLI: `codex exec --json` (resume: `codex exec resume <id>`). Its own home (CODEX_HOME in the runner's data
// folder: config, rules, sessions, a sign-in made for the runner), never the host's ~/.codex.
// Permissions, all of them Codex's own plus the guard:
//   - approval_policy "never": nothing waits for a person;
//   - execution-policy rules (rules/default.rules): the afs commands of manifests/runner-commands.json allowed, the
//     admin's (lease takeover, import-key, tools install, ...) forbidden;
//   - a PreToolUse hook = the guard hook (role runner), for the shell, apply_patch, MCP and the other tools. Codex
//     runs only hooks a person reviewed, or managed ones: the runner image installs it as a managed hook in
//     /etc/codex/requirements.toml (requirementsText, root-owned on a read-only file system), with
//     allow_managed_hooks_only, the forbidden commands, web search off, no MCP server and the features pinned off.
//     Outside the image there is no managed hook, so Codex is supported in the runner image only;
//   - web search, apps, plugins, browser and computer use, image generation, memories and sub-agents off; no MCP;
//   - shell commands get the afs variables (shell_environment_policy); the guard refuses printenv, env and $..KEY.
// Known gap (Codex 0.130, checked against the real binary): PreToolUse hooks don't fire for view_image, and it can't
// be turned off, so the guard's protected-path rule doesn't apply to an image Codex opens (shell, apply_patch and
// every other tool are guarded). docs/agent.md says so.
// sandbox_mode is danger-full-access because the container is the sandbox (read-only volumes and root file system,
// no capabilities, uid 1000): Codex's own Linux sandbox needs user namespaces a hardened container does not grant,
// and its read-only mode would also cut the afs CLI off from the app.
// Session ids come from Codex (thread.started); cost is reported in tokens only.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { commands, step, thinkStep, AUTH_RE } = require('./common');

const tomlStr = (s) => JSON.stringify(String(s)); // TOML basic strings take JSON's escapes
const FEATURES_OFF = ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'image_generation', 'multi_agent',
  'plugins', 'memories', 'tool_suggest', 'goals', 'skill_mcp_dependency_install', 'remote_control', 'workspace_dependencies'];

function rulesText(repo) {
  const c = commands(repo);
  const lines = ['# Written by afs-runner (docs/agent.md). The background agent\'s commands: manifests/runner-commands.json.'];
  for (const p of c.deny) {
    const words = p.filter((w) => w !== '*');
    lines.push(`prefix_rule(pattern=${JSON.stringify(words)}, decision="forbidden", justification="the admin's own command, never the background agent's")`);
  }
  for (const p of c.allow) {
    const words = p.filter((w) => w !== '*');
    lines.push(`prefix_rule(pattern=${JSON.stringify(words)}, decision="allow")`);
  }
  return lines.join('\n') + '\n';
}

/** /etc/codex/requirements.toml for the runner image (built with `node codex.js --requirements`). */
function requirementsText(repo, guard) {
  const c = commands(repo);
  const rule = (p) => `  { pattern = [${p.filter((w) => w !== '*').map((w) => `{ token = ${tomlStr(w)} }`).join(', ')}], decision = "forbidden", justification = "the admin's own command, never the background agent's" },`;
  return [
    '# The background agent\'s Codex requirements (docs/agent.md), generated from manifests/runner-commands.json when the',
    '# runner image is built. Managed: Codex trusts these hooks without a review, and a user config can\'t loosen them.',
    'allowed_approval_policies = ["never"]',
    'allowed_web_search_modes = []',
    '',
    '[features]', 'hooks = true', ...FEATURES_OFF.filter((f) => ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'plugins', 'multi_agent'].includes(f)).map((f) => `${f} = false`), '',
    '[rules]', 'prefix_rules = [', ...c.deny.map(rule), ']', '',
    '[mcp_servers]', '',
    '[hooks]', 'allow_managed_hooks_only = true', `managed_dir = ${tomlStr(path.dirname(guard.split(' ')[0]))}`, '',
    '[[hooks.PreToolUse]]', 'matcher = "*"',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"', `command = ${tomlStr(guard)}`, 'timeout = 30', 'statusMessage = "afs-guard"', '',
  ].join('\n');
}

function configText(repo, guard) {
  return [
    '# Written by afs-runner at each start (docs/agent.md): the background agent\'s Codex settings. Not the owner\'s config.',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'check_for_update_on_startup = false',
    'web_search = "disabled"',
    'project_doc_max_bytes = 65536',
    'include_apply_patch_tool = false',
    '',
    '[history]', 'persistence = "none"', '',
    '[analytics]', 'enabled = false', '',
    '[otel]', 'exporter = "none"', 'metrics_exporter = "none"', 'trace_exporter = "none"', '',
    '[tools]', 'web_search = false', '',
    '[features]', 'shell_tool = true', 'hooks = true', ...FEATURES_OFF.map((f) => `${f} = false`), '',
    '[shell_environment_policy]', 'inherit = "core"', 'exclude = ["*KEY*", "*TOKEN*", "*SECRET*", "*PASSWORD*", "*AUTH*"]', '',
  ].join('\n');
}

module.exports = {
  id: 'codex',
  title: 'Codex CLI',
  sessionMode: 'capture',
  costMode: 'none',
  inlineInstructions: true,
  limits: { turns: 'runner', usd: 'none' },
  bin: (env) => env.CODEX_BIN || 'codex',
  versionArgs: ['--version'],
  home: (data) => path.join(data, 'codex'),
  ownLogin: (home) => [path.join(home, 'auth.json')],
  keyEnv: (key) => ({ CODEX_API_KEY: key.api_key }),
  rulesText,
  configText,
  requirementsText,

  /** Codex serves only where the guard is a managed hook (the runner image's /etc/codex/requirements.toml). */
  problem(env) {
    const fp = env.AFS_CODEX_REQUIREMENTS || '/etc/codex/requirements.toml';
    try {
      if (fs.readFileSync(fp, 'utf8').includes('afs-guard.py --role runner')) return null;
    } catch {}
    return `the guard hook is not a managed Codex hook here (${fp}): run Codex in the runner image (docs/agent.md)`;
  },

  prepare(run) {
    fs.mkdirSync(path.join(run.home, 'rules'), { recursive: true, mode: 0o700 });
    const guard = `python3 ${path.join(run.repo, '.claude', 'hooks', 'afs-guard.py')} --role runner`;
    fs.writeFileSync(path.join(run.home, 'config.toml'), configText(run.repo, guard), { mode: 0o600 });
    fs.writeFileSync(path.join(run.home, 'rules', 'default.rules'), rulesText(run.repo), { mode: 0o600 });
  },

  argv(run) {
    // The afs variables shell commands need (the policy above drops everything with TOKEN/KEY in its name).
    const set = { AFS_URL: run.childEnv.AFS_URL, AFS_TOKEN_FILE: run.childEnv.AFS_TOKEN_FILE, AFS_LEASE: run.childEnv.AFS_LEASE, AFS_LEASE_THREAD: run.childEnv.AFS_LEASE_THREAD,
      AFS_AGENT_ID: run.childEnv.AFS_AGENT_ID, AFS_CACHE_DIR: run.childEnv.AFS_CACHE_DIR, AFS_VOLUMES: run.childEnv.AFS_VOLUMES, AFS_CLAUDE_ROLE: 'runner', PATH: run.childEnv.PATH };
    const cfg = Object.entries(set).filter(([, v]) => v != null).flatMap(([k, v]) => ['-c', `shell_environment_policy.set.${k}=${tomlStr(v)}`]);
    const model = run.model.model ? ['-m', run.model.model] : [];
    const effort = run.model.effort ? ['-c', `model_reasoning_effort=${tomlStr(run.model.effort)}`] : [];
    const images = (run.images || []).flatMap((f) => ['-i', f]);
    const common = ['--json', '--skip-git-repo-check', ...model, ...effort, ...cfg, ...images];
    if (run.session.resume && run.session.id) return ['exec', 'resume', run.session.id, ...common, run.prompt];
    return ['exec', ...common, '--color', 'never', run.prompt];
  },

  env(run) {
    return { CODEX_HOME: run.home, NO_COLOR: '1' };
  },

  parser() {
    const st = { session: null, text: '', steps: 0, tokens: { input: 0, output: 0, cached: 0 }, failed: null, turns: 0, sawTurn: false };
    return {
      feed(ev) {
        const out = [];
        const t = ev.type;
        if (t === 'thread.started' && ev.thread_id) {
          st.session = ev.thread_id;
          out.push({ type: 'session', id: ev.thread_id }, { type: 'init', version: '', tools: [], skills: 0 });
        } else if (t === 'item.started' || t === 'item.completed') {
          const it = ev.item || {};
          if (it.type === 'command_execution' && t === 'item.started') {
            st.steps++;
            out.push(step('shell', { command: it.command }));
          } else if ((it.type === 'mcp_tool_call' || it.type === 'file_change' || it.type === 'web_search') && t === 'item.started') {
            st.steps++;
            out.push(step(it.type === 'mcp_tool_call' ? it.tool || 'mcp' : it.type, it.arguments || {}));
          } else if (it.type === 'agent_message' && t === 'item.completed' && it.text) {
            st.text = it.text;
            out.push(thinkStep());
          } else if (it.type === 'reasoning' && t === 'item.completed' && it.text) {
            out.push(thinkStep());
          } else if (it.type === 'error' && it.message) {
            if (AUTH_RE.test(it.message)) out.push({ type: 'auth_error', message: 'the credential was refused' });
          }
        } else if (t === 'turn.completed') {
          st.sawTurn = true;
          st.turns++;
          const u = ev.usage || {};
          st.tokens.input += u.input_tokens || 0;
          st.tokens.output += (u.output_tokens || 0) + (u.reasoning_output_tokens || 0);
          st.tokens.cached += u.cached_input_tokens || 0;
          out.push({ type: 'usage', tokens: { ...st.tokens } });
        } else if (t === 'turn.failed' || t === 'error') {
          const msg = String(ev.error?.message ?? ev.message ?? 'Codex failed');
          st.failed = msg;
          if (AUTH_RE.test(msg)) out.push({ type: 'auth_error', message: 'the credential was refused' });
        }
        return out;
      },
      finish() {
        if (!st.sawTurn && !st.failed && !st.text) return null;
        return { text: st.failed && !st.text ? st.failed : st.text, is_error: !!st.failed, turns: st.steps || st.turns, usd: null, tokens: st.tokens, denials: 0, session: st.session };
      },
    };
  },
};

// `node runner/lib/providers/codex.js --requirements <repo>`: print /etc/codex/requirements.toml (runner/Dockerfile).
if (require.main === module && process.argv[2] === '--requirements') {
  const repo = process.argv[3] || '/app';
  // A managed hook's command is a script inside managed_dir (Codex refuses others): the guard runs by its shebang.
  process.stdout.write(requirementsText(repo, `${path.join(repo, '.claude', 'hooks', 'afs-guard.py')} --role runner`));
}
