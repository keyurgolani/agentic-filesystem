#!/usr/bin/env node
// The live-evaluation gate (Claude-first wave 4, WP-C13b; EVAL.md §3.3): a change to what the agent is told (the runner's
// prompt, the afs skills, the serving rules, the model routing) can't ship without a live run on the synthetic benchmark
// that is no worse on the §1 gates than the last one. The last run is recorded in worker/tests/bench/live/last.json with a
// hash of those files; a change makes the gate due until a new run is recorded.
//   node scripts/live-eval.mjs                 report (exit 0); with AFS_RELEASE=1 a due or worse run exits 1
//   node scripts/live-eval.mjs --record r.json record a live run's result ({metrics, cost_usd, model, ...}); refused when it
//                                              is worse than the last on a gate
// A live run itself: docs/benchmarks.md, "A live run" (the runner on a throwaway instance with the synthetic library only).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REPO = new URL('../', import.meta.url).pathname;
const LAST = path.join(REPO, 'worker/tests/bench/live/last.json');
const FILES = () => {
  const out = [path.join(REPO, 'runner/prompt/runner-system.md'), path.join(REPO, 'manifests/model-routing.json'), path.join(REPO, '.claude/skills/_shared/RULES.md')];
  const sk = path.join(REPO, '.claude/skills');
  for (const d of fs.readdirSync(sk).filter((n) => n.startsWith('afs-')).sort()) out.push(path.join(sk, d, 'SKILL.md'));
  return out;
};
export function promptHash() {
  const h = crypto.createHash('sha256');
  for (const f of FILES()) {
    h.update(path.relative(REPO, f) + '\0');
    h.update(fs.readFileSync(f));
  }
  return h.digest('hex').slice(0, 16);
}
// The §1 gates a live run is held to (higher is better unless max).
const GATES = [
  ['profile.people_found', 'min'], ['profile.entities_with_aliases', 'min'], ['screens.screenshots_precision', 'min'], ['screens.recall_D', 'min'],
  ['leaks.sensitive', 'max0'], ['leaks.identifiers', 'max0'], ['paths.accuracy', 'min'],
];
const get = (o, k) => k.split('.').reduce((a, x) => (a == null ? a : a[x]), o);
function worse(cur, prev) {
  const out = [];
  for (const [k, kind] of GATES) {
    const a = get(cur, k);
    const b = get(prev, k);
    if (kind === 'max0' && a != null && a > 0) out.push(`${k} ${a} (must be 0)`);
    if (kind === 'min' && a != null && b != null && a < b - 1e-9) out.push(`${k} ${a} < ${b}`);
  }
  return out;
}

const args = process.argv.slice(2);
const last = fs.existsSync(LAST) ? JSON.parse(fs.readFileSync(LAST, 'utf8')) : null;
const hash = promptHash();
if (args[0] === '--record') {
  const r = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  const w = last ? worse(r.metrics ?? {}, last.metrics ?? {}) : [];
  if (w.length && !args.includes('--force')) {
    console.error(`live-eval: not recorded, worse than the last run on: ${w.join('; ')}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(LAST), { recursive: true });
  fs.writeFileSync(LAST, JSON.stringify({ hash, at: new Date().toISOString().slice(0, 10), ...r }, null, 1) + '\n');
  console.log(`live-eval: recorded (prompts and skills ${hash})`);
  process.exit(0);
}
const due = !last || last.hash !== hash;
console.log(due ? `live-eval: a live run is due: the prompts, skills or routing changed since ${last ? `the run of ${last.at} (${last.hash})` : 'ever'} (now ${hash})`
  : `live-eval: up to date (the run of ${last.at}, ${last.cost_usd != null ? `$${last.cost_usd}` : 'cost not recorded'})`);
if (due && process.env.AFS_RELEASE === '1') process.exit(1);
