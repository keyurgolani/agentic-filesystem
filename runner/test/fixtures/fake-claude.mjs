#!/usr/bin/env node
// A stand-in for `claude -p` (WP15 tests): records its argv and env, prints stream-json like Claude
// Code, and acts per FAKE_CLAUDE_MODE: reply (runs `afs reply`), propose (asked to delete: proposes a
// recycle plan with `afs propose` instead), silent (no reply), hang (never ends), auth (credential refused), task (an
// agent task: afs task show, afs org profile --set, afs reply), task-noresult (the same without the profile).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('2.1.323 (Claude Code)\n');
  process.exit(0);
}
const mode = process.env.FAKE_CLAUDE_MODE || 'reply';
const rec = process.env.FAKE_CLAUDE_RECORD;
if (rec) fs.appendFileSync(rec, JSON.stringify({ args, env: { AFS_LEASE: process.env.AFS_LEASE, AFS_CLAUDE_ROLE: process.env.AFS_CLAUDE_ROLE, AFS_LEASE_THREAD: process.env.AFS_LEASE_THREAD,
  AFS_CONSENT: process.env.AFS_CONSENT, AFS_AGENT_VIEW: process.env.AFS_AGENT_VIEW, AFS_TASK: process.env.AFS_TASK, AFS_ORG: process.env.AFS_ORG, AFS_RUN: process.env.AFS_RUN, AFS_THREAD: process.env.AFS_THREAD }, pid: process.pid }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const tools = (args[args.indexOf('--tools') + 1] || '').split(',');
const skills = fs.readdirSync(path.join(process.cwd(), '.claude', 'skills')).filter((n) => n.startsWith('afs-'));
out({ type: 'system', subtype: 'init', claude_code_version: 'fake', tools, skills, permissionMode: args[args.indexOf('--permission-mode') + 1] });
const thread = process.env.AFS_LEASE_THREAD;
const afs = (...a) => execFileSync('afs', a, { env: process.env, encoding: 'utf8' });
const cost = Number(process.env.FAKE_CLAUDE_COST || '0.02');
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'auth') {
  out({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' });
  out({ type: 'result', subtype: 'error', is_error: true, result: 'Invalid API key', total_cost_usd: 0, num_turns: 0 });
} else {
  if (mode === 'reply') afs('reply', thread, '--status', 'done', 'Answered by the background agent.');
  // An agent task (Claude-first wave 2): read it, post the profile (citing an item the organization gave it), reply.
  if (mode === 'task' || mode === 'task-noresult') {
    afs('task', 'show', process.env.AFS_TASK);
    if (mode === 'task') afs('org', 'profile', process.env.AFS_ORG, '--set', JSON.stringify({ summary: 'A test library.', people: [{ id: 'p1', label: 'Sam', evidence: ['doc:5'], source: 'agent' }] }));
    afs('reply', thread, '--status', 'done', mode === 'task' ? 'Profile posted.' : 'I could not finish.');
  }
  if (mode === 'propose') {
    const target = process.env.FAKE_CLAUDE_TARGET;
    const plan = path.join(process.env.TMPDIR || '/tmp', `plan-${process.pid}.json`);
    fs.writeFileSync(plan, JSON.stringify({ title: `Recycle ${path.basename(target)}`, ops: [{ op: 'recycle', src: target, dst: process.env.FAKE_CLAUDE_RECYCLE_TO }] }));
    afs('propose', '--thread', thread, plan);
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'afs show' } }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Finished without a reply of my own.', total_cost_usd: cost, num_turns: 3, permission_denials: [] });
}
