// Shared parts of the agent providers (docs/agent.md, "Choosing the background agent"): the catalog, the commands the
// background agent may run (manifests/runner-commands.json), model tiers, the instructions for tools without native
// skills, read roots, credentials from the three sources, and a line splitter. Node stdlib only.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function manifest(repo, name) {
  for (const d of [process.env.AFS_MANIFESTS_DIR, path.join(repo, 'manifests'), '/app/manifests'].filter(Boolean)) {
    try {
      return JSON.parse(fs.readFileSync(path.join(d, name), 'utf8'));
    } catch {}
  }
  return null;
}
const catalog = (repo) => manifest(repo, 'agents.json') || { default: 'claude-code', agents: {} };
/** {allow: [['afs','show','*'], …], deny: […]} */
function commands(repo) {
  const m = manifest(repo, 'runner-commands.json') || { allow: [], deny: [] };
  return { allow: m.allow.map((p) => p.split(' ')), deny: m.deny.map((p) => p.split(' ')) };
}
/** 'afs show *' style text of a pattern; `withStar` false drops the trailing ' *' (prefix rules). */
const patText = (p, withStar = true) => (withStar ? p.join(' ') : p.filter((w) => w !== '*').join(' '));

const TIERS = ['easy', 'normal', 'hard'];
const CLAUDE_ALIASES = { haiku: 'easy', sonnet: 'normal', opus: 'hard' };
/** The model (and reasoning effort) for a setting: a tier, a Claude alias (= a tier elsewhere), or a model id.
 * Tier values may carry an effort after '@' (gpt-5.5@xhigh). Empty = the tool's own default. */
function resolveModel(setting, backend, tiers = {}) {
  const s = String(setting ?? '').trim() || 'normal';
  if (backend === 'claude-code') {
    const tier = TIERS.includes(s) ? s : CLAUDE_ALIASES[s] ?? null;
    const m = tier ? tiers[tier] || CLAUDE_ALIASES_REV[tier] : s;
    return { model: m || null, effort: null, tier };
  }
  const tier = TIERS.includes(s) ? s : CLAUDE_ALIASES[s] ?? null;
  const raw = tier ? tiers[tier] || '' : s;
  const [model, effort] = raw.split('@');
  return { model: model || null, effort: effort || null, tier };
}
const CLAUDE_ALIASES_REV = { easy: 'haiku', normal: 'sonnet', hard: 'opus' };

/** The folders the agent may read: each volume as configured and under the host mount, plus the temp folder
 * (contact sheets). The guard hook still refuses protected paths in all of them. */
function readRoots(env = process.env) {
  const host = (env.AFS_HOST_ROOT || '').replace(/\/+$/, '');
  const vols = (env.AFS_VOLUMES || '').split(',').map((v) => v.split('=')[0].trim().replace(/\/+$/, '')).filter((v) => v.startsWith('/'));
  const out = [];
  for (const v of vols) {
    out.push(v);
    if (host && !v.startsWith(host + '/')) out.push(host + v);
  }
  return [...new Set(out)];
}

/** For the tools without native skills (Codex, Gemini CLI): the runner prompt, the serving rules and every afs skill,
 * inlined once per session. Skills are this repo's own files (trusted); they are quoted as they are. */
function instructions(repo, { title }) {
  const read = (p) => {
    try {
      return fs.readFileSync(path.join(repo, p), 'utf8').trim();
    } catch {
      return '';
    }
  };
  const skillsDir = path.join(repo, '.claude', 'skills');
  let names = [];
  try {
    names = fs.readdirSync(skillsDir).filter((n) => n.startsWith('afs-')).sort();
  } catch {}
  // afs-serve first: it routes to the others.
  names = ['afs-serve', ...names.filter((n) => n !== 'afs-serve')].filter((n) => names.includes(n));
  const parts = [
    `# How to serve this request (${title} as the background agent of Agentic Filesystem)`,
    read('runner/prompt/runner-system.md'),
    '## Running in this tool',
    '- Your shell runs exactly one plain `afs` command per call (no pipes, `;`, `&&`, heredocs or redirections outside',
    '  quotes). Quote any argument that holds & ; | < > (`--to "Family & friends"`); `$(…)`, backticks and `${…}` are',
    '  refused even inside quotes. Pass reply text as one quoted argument: `afs reply <thread> --status done "…"`.',
    '- Read the thread with `afs show <thread> --for-agent`. Look at contact sheets and photos with your image tool',
    '  (the path `afs org sheet` prints). There is no web access and no file editing.',
    '- The skills below are this repository\'s own instructions; where one says "Read" a file, use your read or image tool.',
    '## The serving rules (.claude/skills/_shared/RULES.md)',
    read('.claude/skills/_shared/RULES.md'),
    ...names.map((n) => `## Skill ${n} (.claude/skills/${n}/SKILL.md)\n${read(`.claude/skills/${n}/SKILL.md`)}`),
  ];
  return parts.filter(Boolean).join('\n\n');
}

/** The first message of a session carries the instructions; a resumed one only the new message. An agent task (kind
 * agent_task) names the task, its skill and what the agent may see. */
function promptFor({ thread, msg, kind, firstInSession, inline, repo, title, task = null, chat = null }) {
  const ask = task
    ? `Agent task ${task.id} (${task.kind}) of organization ${task.org}, offered in thread ${thread} (msg ${msg}). The task is already claimed ` +
      `(AFS_TASK; the thread's lease is AFS_LEASE). Read it with afs task show ${task.id} and do it with the ${task.skill || 'afs-serve'} skill. ` +
      `You may see this organization at ${task.level}${task.level === 'names' ? ': names, counts, dates and local labels only (no contact sheets, no snippets)' : `: contact sheets and redacted snippets go to ${task.view}, the only folder you may Read`}. ` +
      `Post the result with its afs command (the server checks it and refuses uncited claims); if you can't, afs task fail ${task.id} --reason "…". ` +
      `Then reply in the thread with afs reply ${thread} --status done "…" (one short line).`
    : `New message in thread ${thread} (msg ${msg}, kind ${kind}). Serve it with the afs-serve skill (steps 2-5); ` +
      `the lease is already claimed (AFS_LEASE). Reply with afs reply.` +
      // Chat follows the consent levels (DECISIONS 9): what this conversation lets the agent see, and how to ask for more.
      (chat ? ` This conversation is at ${chat.level}${chat.level === 'local_only' ? ': you see nothing of its content (names only in what the owner wrote); never ask for content'
        : chat.level === 'names' ? ': use names and metadata only (sizes, dates, types, duration and resolution); read no content. If the answer needs content, ask with ' +
          `afs chat consent request ${thread} --items <#id or path>... --what text|image --reason "…" and finish with status needs_input; the owner's answer comes back as a message of kind consent. ` +
          `What the owner allows you read only through afs read <item> --thread ${thread} and afs chat sheet ${thread} --items …, which write to ${chat.view}, the only folder you may Read`
        : `: you may read samples of its places through afs read <item> --thread ${thread} and afs chat sheet ${thread} --items … (written to ${chat.view}, the only folder you may Read); never a file on a volume`}.` : '');
  if (!inline || !firstInSession) return ask;
  return `${instructions(repo, { title })}\n\n# The request\n\n${ask}`;
}

/** Credentials, in this order (docs/agent.md): a key typed into Settings (from the server, for this run only), an
 * env variable from the deployment's .env, a sign-in in the runner's own folder or a mounted login folder. Returns
 * {kind: 'key'|'env'|'login'|'none', env: {…child env…}, files: [[src, dst]], problem}. Never logs a value. */
function credential(entry, { key = null, env = process.env, home, ownLogin = [], loginDir = null, keyEnv }) {
  const creds = entry?.credentials || [];
  const keySpec = creds.find((c) => c.kind === 'key');
  if (key && keySpec && key[keySpec.field]) return { kind: 'key', env: keyEnv(key, keySpec), files: [] };
  for (const c of creds.filter((x) => x.kind === 'env')) {
    const v = env[c.child_env];
    if (v) return { kind: 'env', env: { [c.child_env]: v }, files: [] };
  }
  // A sign-in made for the runner (in its own data folder) wins over a mounted copy of the host's.
  for (const f of ownLogin) if (fs.existsSync(f)) return { kind: 'login', env: {}, files: [] };
  const login = creds.find((c) => c.kind === 'login');
  const mount = loginDir || login?.mount;
  if (login && mount && fs.existsSync(mount)) {
    const files = (login.files || []).map((n) => [path.join(mount, n), path.join(home, n)]).filter(([src]) => fs.existsSync(src));
    if (files.length) return { kind: 'login', env: {}, files, mounted: true };
  }
  return { kind: 'none', env: {}, files: [] };
}

/** Copy mounted sign-in files into the runner's own folder (0600) when missing or older than the mount's. */
function copyLogin(files) {
  for (const [src, dst] of files) {
    try {
      const s = fs.statSync(src);
      let d = null;
      try {
        d = fs.statSync(dst);
      } catch {}
      if (d && d.mtimeMs >= s.mtimeMs) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      const tmp = `${dst}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(src, tmp);
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, dst);
    } catch {
      /* unreadable mount: the run reports no credential */
    }
  }
}

// Per-step events follow schemas/agent-step.v1.json: a kind, a title in plain words and, for an afs call, the
// subcommand only. Never a tool's arguments: they hold file names and other untrusted text.
const SHELLS = new Set(['Bash', 'bash', 'shell', 'run_shell_command', 'exec_command', 'local_shell', 'shell_command']);
const READS = new Set(['Read', 'read', 'read_file', 'read_many_files', 'NotebookRead']);
const LOOKS = new Set(['view_image']);
const SEARCHES = new Set(['Grep', 'Glob', 'grep', 'glob', 'grep_search', 'list_directory', 'list', 'ls', 'LS']);
const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'replace', 'edit', 'write', 'patch', 'file_change']);
const SKILLS = new Set(['Skill', 'skill', 'activate_skill']);
const PLANS = new Set(['TodoWrite', 'todowrite', 'write_todos', 'update_plan', 'todo_list']);
const AFS_TITLES = {
  show: 'Reading the request', pending: 'Checking the queue', reply: 'Replying', status: 'Updating the status', propose: 'Proposing a plan',
  ask: 'Asking you a question', questions: 'Reading the questions', annotate: 'Adding a note', annotations: 'Reading notes', plan: 'Reading a plan',
  'org show': 'Reading the organization', 'org sheet': 'Making contact sheets', 'org revise': 'Posting a revision', 'org consent': 'Checking what it may see',
  'org frame': 'Reading the sampling frame', 'org map': 'Reading the folder map', 'org profile': 'Writing the library profile', 'org budget': 'Checking the budget',
  'org tasks': 'Reading the work queue', sample: 'Choosing a sample to look at', read: 'Reading a redacted snippet', 'task show': 'Reading the task', 'task claim': 'Picking up the task',
  'task done': 'Finishing the task', 'task fail': 'Giving the task back', 'task list': 'Reading the work queue',
  summarize: 'Summarizing', 'send-to': 'Proposing to send files', attrs: 'Reading attributes', capabilities: 'Checking capabilities',
  'tools list': 'Checking the tools', 'tools scan': 'Checking the tools', 'tools recommend': 'Checking the tools', lease: 'Checking the lease',
  'integrations list': 'Checking integrations', 'integrations show': 'Checking integrations',
};
const IMAGE = /\.(jpe?g|png|webp|gif|heic|avif|tiff?)$/i;
function describeStep(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (SHELLS.has(tool)) {
    const raw = i.command ?? i.cmd ?? '';
    let cmd = Array.isArray(raw) ? (raw.length >= 3 && /sh$/.test(String(raw[0])) && /^-l?c$/.test(String(raw[1])) ? String(raw[2]) : raw.join(' ')) : String(raw);
    const m = /^\s*\/bin\/\w*sh\s+-l?c\s+'(.*)'\s*$/.exec(cmd); // Codex reports "/bin/bash -lc '...'"
    if (m) cmd = m[1];
    const w = cmd.trim().split(/\s+/);
    const exe = (w[0] || '').split('/').pop();
    if (exe === 'afs' || exe === 'afs-apply') {
      const two = `${w[1] || ''} ${w[2] || ''}`.trim();
      const sub = AFS_TITLES[two] ? two : w[1] || '';
      const name = `${exe} ${sub}`.trim().slice(0, 60);
      const kind = sub === 'org sheet' ? 'look' : ['read', 'sample', 'org frame', 'org map', 'task show', 'org show'].includes(sub) ? 'read' : sub === 'org profile' || sub === 'org revise' ? 'write' : 'tool';
      return { kind, tool: name, title: AFS_TITLES[sub] || `Running ${name}` };
    }
    return { kind: 'tool', tool: 'shell', title: 'Running a command' };
  }
  const p = String(i.file_path ?? i.absolute_path ?? i.filePath ?? i.path ?? '');
  if (LOOKS.has(tool) || (READS.has(tool) && IMAGE.test(p))) return { kind: 'look', tool: 'read', title: 'Looking at an image' };
  if (READS.has(tool)) return { kind: 'read', tool: 'read', title: 'Reading a file' };
  if (SEARCHES.has(tool)) return { kind: 'read', tool: 'search', title: 'Searching files' };
  if (WRITES.has(tool)) return { kind: 'write', tool: 'edit', title: 'Trying to edit a file' };
  if (SKILLS.has(tool)) return { kind: 'read', tool: 'skill', title: 'Reading a skill' };
  if (PLANS.has(tool)) return { kind: 'think', tool: 'plan', title: 'Planning' };
  return { kind: 'tool', tool: String(tool || 'tool').slice(0, 60), title: `Using ${String(tool || 'a tool').slice(0, 60)}` };
}
const step = (tool, input) => ({ type: 'step', ...describeStep(tool, input) });
const thinkStep = () => ({ type: 'step', kind: 'think', tool: null, title: 'Thinking' });

function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      onLine(ev);
    }
  };
}

const AUTH_RE = /authenticat|unauthori[sz]ed|invalid[ _-]?api[ _-]?key|api key not valid|\b401\b|refresh token|not logged in|please (log|sign) in|login required|oauth|credential/i;

module.exports = { manifest, catalog, commands, patText, resolveModel, TIERS, readRoots, instructions, promptFor, credential, copyLogin, describeStep, step, thinkStep, lineSplitter, AUTH_RE };
