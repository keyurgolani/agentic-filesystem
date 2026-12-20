// Plans: the server is their only writer. A plan is stored once as canonical JSON in
// <data>/plans/<id>.json and never changed; app.db holds its state, and approvals are bound to the
// sha256 of those exact bytes, so the applier refuses a file that changed after approval.
// Drafts come from the worker (organizers) or from direct actions (drag and drop, rename, trash).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import * as db from './appdb.js';

export const PLAN_ID = /^p[0-9a-f]{6}(?:[0-9a-f]{6})?$/;
export const PLANS_DIR = path.join(config.dataDir, 'plans');
fs.mkdirSync(PLANS_DIR, { recursive: true });
const ORGANIZERS = new Set(['photos', 'files', 'claude', 'action']);
const OPS = new Set(['mkdir', 'move', 'rename', 'recycle']);

export class PlanError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const newPlanId = () => 'p' + crypto.randomBytes(6).toString('hex');
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** JSON with sorted keys and no spaces: the bytes an approval is bound to. */
export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v ?? null);
}

export const planFile = (id) => {
  if (!PLAN_ID.test(id)) throw new PlanError(400, 'invalid plan id');
  return path.join(PLANS_DIR, id + '.json');
};
export function planBytes(id) {
  try {
    return fs.readFileSync(planFile(id));
  } catch (e) {
    if (e instanceof PlanError) throw e;
    throw new PlanError(404, `plan ${id} not found`);
  }
}
export const readPlanFile = (id) => JSON.parse(planBytes(id).toString('utf8'));

/** Shape checks before storing (the applier and the worker run the full validator). */
function checkDraft(p) {
  if (!p || typeof p !== 'object') throw new PlanError(400, 'plan must be an object');
  if (![2, 3].includes(p.version)) throw new PlanError(400, 'plan version must be 2 or 3');
  if (!PLAN_ID.test(p.id || '')) throw new PlanError(400, 'invalid plan id');
  if (!ORGANIZERS.has(p.organizer)) throw new PlanError(400, 'unknown organizer');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.stamp || '')) throw new PlanError(400, 'plan stamp must be YYYY-MM-DD');
  if (!Array.isArray(p.ops) || p.ops.length > 500_000) throw new PlanError(400, 'plan ops must be a list');
  for (const op of p.ops) {
    if (!op || !OPS.has(op.op)) throw new PlanError(400, `unknown op ${JSON.stringify(op?.op)}`);
    for (const k of op.op === 'mkdir' ? ['path'] : ['src', 'dst'])
      if (typeof op[k] !== 'string' || !op[k].startsWith('/') || op[k].includes('\0')) throw new PlanError(400, `op ${op.op}: ${k} must be an absolute path`);
  }
}

let draftHook = null;
/** A check every draft passes before it is stored (index.js: integration-owned roots). It may add units or throw PlanError. */
export const setDraftHook = (fn) => {
  draftHook = fn;
};

/**
 * Store a plan draft. Returns the plans row. `created_by` is {kind: worker|user|agent, id};
 * `origin` says what made it (photos-send, files-send, action:<type>, agent).
 */
export function storeDraft(draft, { created_by, origin = null, thread_id = null } = {}) {
  const p = Object.fromEntries(Object.entries(draft).filter(([k]) => !k.startsWith('_')));
  if (!p.id) p.id = newPlanId();
  checkDraft(p);
  if (db.getPlan(p.id)) throw new PlanError(409, `plan ${p.id} exists already`);
  if (draftHook) draftHook(p);
  p.created_by = created_by;
  const bytes = Buffer.from(canonical(p), 'utf8');
  const fp = planFile(p.id);
  fs.writeFileSync(fp, bytes, { flag: 'wx', mode: 0o640 });
  db.insertPlan({
    id: p.id, organizer: p.organizer, folder: p.folder ?? null, title: p.title ?? null, version: p.version, sha256: sha256(bytes), state: 'proposed',
    created_at: Date.now(), created_by: JSON.stringify(created_by), thread_id, ops: p.ops.length, origin,
  });
  return db.getPlan(p.id);
}

/** Approve a stored plan (UI session only; the caller checks that). Refuses a file that changed. */
export function approve(id, { sha256: expected = null, via = 'ui', user_id = 'admin' } = {}) {
  const row = db.getPlan(id);
  if (!row) throw new PlanError(404, `plan ${id} not found`);
  const actual = sha256(planBytes(id));
  if (actual !== row.sha256) throw new PlanError(409, `plan ${id} changed after it was written; it can't be approved`);
  if (expected && expected !== row.sha256) throw new PlanError(409, 'the plan you saw is not the plan on file');
  if (!['proposed', 'approved'].includes(row.state)) throw new PlanError(409, `plan ${id} is ${row.state}`);
  db.approvePlan(id, row.sha256, { via, user_id });
  return db.getPlan(id);
}

/** Import plan files that predate app.db's plans table (phase 1 and 2 kept only the files). */
export function importLegacyPlans(log = console) {
  let n = 0;
  let files = [];
  try {
    files = fs.readdirSync(PLANS_DIR).filter((f) => /^p[0-9a-f]{6}(?:[0-9a-f]{6})?\.json$/.test(f));
  } catch {
    return 0;
  }
  // Threads that carried an apply_plan action: the user's send was phase 1's approval.
  const sent = new Map();
  for (const t of db.listSummaries(100000)) {
    for (const m of db.getMessages(t.id)) if (m.role === 'user' && m.action?.type === 'apply_plan') sent.set(m.action.plan, t);
  }
  for (const f of files) {
    const id = f.slice(0, -5);
    if (db.getPlan(id)) continue;
    let p;
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(PLANS_DIR, f));
      p = JSON.parse(bytes.toString('utf8'));
    } catch {
      continue;
    }
    const t = sent.get(id);
    db.insertPlan({
      id, organizer: p.organizer || 'files', folder: p.folder ?? null, title: p.title ?? null, version: p.version || 2, sha256: sha256(bytes), state: 'proposed',
      created_at: Date.now(), created_by: JSON.stringify({ kind: 'migration', id: 'pre-phase3' }), thread_id: t?.id ?? null, ops: (p.ops || []).length, origin: 'legacy',
    });
    if (t) db.approvePlan(id, sha256(bytes), { via: 'migration', state: t.status === 'done' ? 'applied' : 'approved' });
    n++;
  }
  if (n) log.log(`plans: imported ${n} plan file(s) from before phase 3`);
  return n;
}

/** What the API shows about a plan (no ops; the file has them). */
export function summary(row, withPlan = false) {
  if (!row) return null;
  const a = db.latestApproval(row.id);
  const out = {
    id: row.id, organizer: row.organizer, folder: row.folder, title: row.title, version: row.version, sha256: row.sha256, state: row.state,
    ops: row.ops, created_at: row.created_at, created_by: JSON.parse(row.created_by || 'null'), thread_id: row.thread_id, origin: row.origin,
    approved: !!a && a.sha256 === row.sha256, approval: a ? { sha256: a.sha256, at: a.at, via: a.via, user_id: a.user_id } : null,
    approved_at: row.approved_at, applied_at: row.applied_at, result: row.result,
  };
  if (withPlan) {
    try {
      const p = readPlanFile(row.id);
      Object.assign(out, { counts: p.counts ?? {}, summary: p.summary ?? null, text: p.text ?? '', base: p.base, options: p.options, job_id: p.job_id, stamp: p.stamp });
    } catch {
      out.missing = true;
    }
  }
  return out;
}
