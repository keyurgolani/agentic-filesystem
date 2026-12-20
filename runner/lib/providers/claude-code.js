// Claude Code (the default): `claude -p` with stream-json, its own permission system (--tools, --allowedTools,
// --disallowedTools, dontAsk) and the guard hook (PreToolUse); native skills, CLAUDE.md, --max-turns and
// --max-budget-usd. Sessions: the runner picks the id (--session-id, then --resume).
'use strict';
const path = require('node:path');
const { commands, patText, readRoots, step, thinkStep, AUTH_RE } = require('./common');

module.exports = {
  id: 'claude-code',
  title: 'Claude Code',
  sessionMode: 'assign',
  costMode: 'cumulative', // --resume reports the conversation's total so far
  inlineInstructions: false,
  limits: { turns: 'native', usd: 'native' },
  bin: (env) => env.CLAUDE_BIN || 'claude',
  versionArgs: ['--version'],
  home: (data) => path.join(data, 'claude'),
  ownLogin: () => [],
  keyEnv: (key) => ({ ANTHROPIC_API_KEY: key.api_key }),

  /** --allowedTools from manifests/runner-commands.json, plus the run's agent-view folder (contact sheets and snippets).
   * A run with a consent level (every task and, since wave 4, every conversation: DECISIONS 9) reads content only there,
   * so it gets no Read rule for the volumes; the guard refuses a volume Read at every level that has one anyway. */
  allowedTools(repo, env, view = null, consented = false) {
    return [...commands(repo).allow.map((p) => `Bash(${patText(p)})`), ...[...(consented ? [] : readRoots(env)), ...(view ? [view] : [])].map((v) => `Read(/${v}/**)`)];
  },

  argv(run) {
    const s = run.settings;
    return [
      '-p', run.prompt,
      ...(run.session.resume ? ['--resume', run.session.id] : ['--session-id', run.session.id]),
      '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--tools', 'Bash,Read,Grep,Glob,Skill',
      '--allowedTools', this.allowedTools(run.repo, run.env, run.view || null, !!run.childEnv?.AFS_CONSENT).join(','),
      '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Agent,mcp__*',
      '--setting-sources', 'project', '--settings', path.join(run.repo, 'runner', 'settings', 'runner.json'),
      '--strict-mcp-config',
      '--append-system-prompt-file', path.join(run.repo, 'runner', 'prompt', 'runner-system.md'),
      '--model', String(run.model.model || 'sonnet'),
      '--max-turns', String(s.max_turns || 40),
      ...(s.max_usd_run != null && Number(s.max_usd_run) > 0 ? ['--max-budget-usd', String(s.max_usd_run)] : []),
    ];
  },

  env(run) {
    return { CLAUDE_CONFIG_DIR: run.env.CLAUDE_CONFIG_DIR || run.home, DISABLE_UPDATES: '1', DISABLE_AUTOUPDATER: '1' };
  },

  parser() {
    const st = { result: null, text: '', steps: 0 };
    return {
      feed(ev) {
        const out = [];
        if (ev.type === 'system' && ev.subtype === 'init') {
          out.push({ type: 'init', version: ev.claude_code_version ?? '', tools: ev.tools || [], skills: (ev.skills || ev.slash_commands || []).length });
        } else if (ev.type === 'system' && ev.subtype === 'api_retry' && /authentication/i.test(ev.error || '')) {
          out.push({ type: 'auth_error', message: 'authentication failed' });
        } else if (ev.type === 'assistant') {
          for (const c of ev.message?.content || []) {
            if (c.type === 'tool_use') {
              st.steps++;
              out.push(step(c.name, c.input));
            } else if (c.type === 'text' && c.text) {
              st.text = c.text;
              out.push(thinkStep());
            }
          }
        } else if (ev.type === 'result') {
          st.result = ev;
          if (ev.is_error && AUTH_RE.test(String(ev.result || ''))) out.push({ type: 'auth_error', message: 'the credential was refused' });
        }
        return out;
      },
      finish() {
        const r = st.result;
        if (!r) return null;
        return { text: String(r.result || st.text || ''), is_error: !!r.is_error, turns: r.num_turns ?? st.steps, usd: r.total_cost_usd ?? null, tokens: r.usage ? { input: r.usage.input_tokens ?? 0, output: r.usage.output_tokens ?? 0, cached: r.usage.cache_read_input_tokens ?? 0 } : null, denials: r.permission_denials?.length ?? 0 };
      },
    };
  },
};
