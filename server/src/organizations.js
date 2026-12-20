// Organizations (PRODUCT.md §3.1, WP-O1): saved organize sessions with one server-side state machine.
//
//   created -> understanding -+-> clarifying (needs you) -> proposing -> ready (R1)
//                             +-> ready (no questions)
//   ready (Rn) <-> refining (Claude writing Rn+1)
//   ready -> approved -> applying -> done | done_with_skips | failed
//   done* -> undoing -> undone          any open -> paused | stale (files changed)       any -> archived
//
// Everything the app shows about an organization (the sidebar line, Home's card, Activity) comes from here:
// `state` changes only through transition(), which refuses anything the diagram doesn't allow. The worker's
// runs (a photos job, a files run) are an organization's sections; reconcile() turns what they report into
// events, and onPlan() follows the plans it approved. Nothing here touches files or approves anything:
// approvals stay in index.js (session + CSRF), applying stays with the applier.
import crypto from 'node:crypto';

export const STATES = ['created', 'understanding', 'clarifying', 'proposing', 'ready', 'refining', 'approved', 'applying', 'done', 'done_with_skips', 'failed', 'undoing', 'undone', 'paused', 'stale', 'archived'];
export const STAGES = ['understand', 'clarify', 'propose', 'refine', 'apply', 'done'];
/** States where work runs on the server side and a heartbeat is expected. */
export const RUNNING = ['understanding', 'proposing', 'refining', 'approved', 'applying', 'undoing'];
/** States that wait for the person. */
export const NEEDS_YOU = ['clarifying', 'ready', 'stale', 'failed'];
const OPEN = STATES.filter((s) => s !== 'archived');
/** A running state with no sign of life for this long is "Not responding". */
export const HEARTBEAT_MS = 60_000;

export class OrgError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ------------------------------------------------------------------ the state machine (pure)

const T = {
  start: { from: ['created'], to: 'understanding' },
  progress: { from: ['understanding', 'proposing', 'refining', 'approved', 'applying', 'undoing'], to: (o) => o.state },
  understood: { from: ['understanding'], to: (o, d) => (d.questions > 0 ? 'clarifying' : 'proposing') },
  answered: { from: ['clarifying'], to: 'clarifying' },
  continue: { from: ['clarifying'], to: 'proposing' },
  proposed: { from: ['understanding', 'clarifying', 'proposing', 'refining', 'ready'], to: 'ready' },
  nothing_to_do: { from: ['understanding', 'clarifying', 'proposing', 'ready'], to: 'done' },
  revise: { from: ['ready'], to: 'refining' },
  cancel_revise: { from: ['refining'], to: 'ready' },
  // From stale too: the applier's pre-conditions skip what changed (done with skips), as in the old design.
  approve: { from: ['ready', 'stale'], to: 'approved' },
  applying: { from: ['approved'], to: 'applying' },
  applied: { from: ['approved', 'applying'], to: 'done' },
  partial: { from: ['approved', 'applying'], to: 'done_with_skips' },
  apply_failed: { from: ['approved', 'applying'], to: 'failed' },
  fail: { from: ['created', 'understanding', 'clarifying', 'proposing', 'refining'], to: 'failed' },
  // Stop after this file (WP-A1): what is done stays; the organization waits at Apply, paused, for Resume or Undo.
  stopped: { from: ['approved', 'applying'], to: 'paused' },
  undo: { from: ['done', 'done_with_skips', 'paused'], to: 'undoing' },
  undone: { from: ['undoing', 'done', 'done_with_skips'], to: 'undone' },
  undo_failed: { from: ['undoing'], to: (o) => (o.previous_state === 'done_with_skips' ? 'done_with_skips' : o.previous_state === 'paused' ? 'paused' : 'done') },
  pause: { from: ['understanding', 'proposing'], to: 'paused' },
  resume: { from: ['paused'], to: (o) => (o.previous_state && o.previous_state !== 'paused' ? o.previous_state : 'understanding') },
  stale: { from: ['clarifying', 'ready'], to: 'stale' },
  look_again: { from: ['stale', 'ready', 'clarifying', 'failed', 'undone', 'done', 'done_with_skips', 'paused'], to: 'understanding' },
  archive: { from: OPEN.filter((s) => !['approved', 'applying', 'undoing'].includes(s)), to: 'archived' },
};
export const EVENTS = Object.keys(T);

/** Where the flow is for a state (failed, paused, stale and archived keep the stage they were in). */
export function stageFor(state, org) {
  switch (state) {
    case 'created':
    case 'understanding':
      return 'understand';
    case 'clarifying':
      return 'clarify';
    case 'proposing':
      return 'propose';
    case 'ready':
      // Refine is Claude's revisions; the worker proposing again after Look again is still Propose.
      return (org?.revisions ?? []).some((r) => r.by === 'claude') ? 'refine' : 'propose';
    case 'refining':
      return 'refine';
    case 'approved':
    case 'applying':
      return 'apply';
    case 'done':
    case 'done_with_skips':
    case 'undoing':
    case 'undone':
      return 'done';
    default:
      return org?.stage ?? 'understand';
  }
}

/** Is `event` allowed from `state`? */
export const allowed = (state, event) => !!T[event] && T[event].from.includes(state);

/**
 * Apply an event to an organization (a plain object; not saved). Returns the changed fields, or throws
 * OrgError 409 when the diagram doesn't allow it. `d` carries the event's data.
 */
export function transition(org, event, d = {}, now = Date.now()) {
  const t = T[event];
  if (!t) throw new OrgError(400, `unknown event ${event}`, 'unknown_event');
  if (!t.from.includes(org.state)) throw new OrgError(409, `an organization that is ${org.state.replace(/_/g, ' ')} can't ${event.replace(/_/g, ' ')}`, 'invalid_transition');
  const to = typeof t.to === 'function' ? t.to(org, d) : t.to;
  const patch = { state: to, updated_at: now };
  // Pause, stale and archive remember where to go back to; undo remembers which done it was.
  if (['pause', 'stale', 'archive', 'undo', 'stopped'].includes(event)) patch.previous_state = org.state === 'approved' && event === 'stopped' ? 'applying' : org.state;
  if (event === 'resume' || event === 'undo_failed') patch.previous_state = null;
  if (event === 'archive') patch.archived_at = now;
  // Work that starts now (approved, undoing, refining included) is alive from now: "Not responding" counts from here.
  if (['start', 'progress', 'resume', 'look_again', 'applying', 'approve', 'undo', 'revise'].includes(event)) patch.heartbeat_at = d.heartbeat_at ?? now;
  if (d.progress !== undefined) patch.progress = d.progress;
  if (d.detail !== undefined) patch.detail = d.detail;
  if (event === 'understood') patch.understood_at = now;
  if (event === 'proposed' || event === 'nothing_to_do') {
    patch.proposed_at = now;
    patch.progress = null;
    patch.stale = null;
    if (d.revision) {
      const revs = [...(org.revisions ?? [])];
      const n = (revs.at(-1)?.n ?? 0) + 1;
      revs.push({ n, at: now, by: d.revision.by ?? 'worker', plan_id: d.revision.plan_id ?? null, counts: d.revision.counts ?? null, summary: d.revision.summary ?? null });
      patch.revisions = revs;
      // Notes for Claude that this revision answers are resolved.
      // Each may carry the line saying what Claude saw and did (WP-C11, Revise by looking).
      if (d.revision.resolves?.length || d.revision.by === 'claude') {
        const lines = d.revision.resolutions ?? {};
        patch.comments = (org.comments ?? []).map((c) => (c.state === 'sent' && (!d.revision.resolves?.length || d.revision.resolves.includes(c.id))
          ? { ...c, state: 'resolved', revision: n, ...(lines[c.id] ? { resolution: String(lines[c.id]).slice(0, 300) } : {}) } : c));
      }
    }
  }
  if (event === 'fail' || event === 'apply_failed') patch.error = String(d.error ?? 'it stopped').slice(0, 500);
  if (event === 'look_again') {
    patch.error = null;
    patch.stale = null;
    patch.progress = null;
    // Keep answers, edits and comments: they are rules and notes, not run options. The round's plans move to history.
    if (org.plans?.length) {
      patch.history = [...(org.history ?? []), { plans: org.plans, state: org.state, at: now }];
      patch.plans = [];
      patch.plan_id = null;
    }
  }
  if (event === 'stale') patch.stale = { since: now, changed: d.changed ?? null };
  if (event === 'approve') {
    patch.plans = d.plans ?? org.plans ?? [];
    patch.plan_id = patch.plans.at(-1)?.id ?? org.plan_id ?? null;
    patch.error = null;
  }
  if (event === 'revise') {
    patch.comments = (org.comments ?? []).map((c) => (c.state === 'pending' ? { ...c, state: 'sent', sent_at: now } : c));
  }
  if (event === 'answered' && d.answer) patch.answers = [...(org.answers ?? []), { ...d.answer, at: now }];
  patch.stage = stageFor(to, { ...org, ...patch });
  return patch;
}

// ------------------------------------------------------------------ status lines (PRODUCT.md §4.5)

const pct = (p) => (p && p.total ? Math.max(0, Math.min(1, (p.done ?? 0) / p.total)) : null);
const plural = (n, one, many = one + 's') => `${Number(n).toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The one honest line every view shows: {tone, text, ring, running, needs_you, since}. `tone` is ok, warn,
 * danger, info, run, claude or neutral; `ring` is 0..1 when progress is known; `since` is set when running
 * work has not reported for HEARTBEAT_MS ("Not responding since 9:41").
 */
export function statusLine(o, now = Date.now()) {
  const p = o.progress;
  const ring = pct(p);
  const running = RUNNING.includes(o.state);
  const silent = running && o.heartbeat_at && now - o.heartbeat_at > HEARTBEAT_MS;
  if (silent) return { tone: 'danger', text: 'Not responding', ring, running: false, needs_you: true, since: o.heartbeat_at, retry: true };
  const qs = (o.sections ?? []).reduce((a, s) => a + (s.questions || 0), 0);
  switch (o.state) {
    case 'created':
      return { tone: 'run', text: 'Starting…', ring: null, running: true, needs_you: false };
    case 'understanding':
      return { tone: 'run', text: ring != null ? `Understanding · ${Math.round(ring * 100)}%` : o.detail || 'Understanding', ring, running: true, needs_you: false };
    case 'clarifying':
      return { tone: 'claude', text: qs ? plural(qs, 'question') : 'Questions waiting', ring: null, running: false, needs_you: true, questions: qs };
    case 'proposing':
      return { tone: 'run', text: 'Writing the proposal', ring, running: true, needs_you: false };
    case 'refining':
      return { tone: 'run', text: `Writing revision ${(o.revisions?.at(-1)?.n ?? 1) + 1}`, ring: null, running: true, needs_you: false };
    case 'ready':
      return { tone: 'ok', text: o.revisions?.at(-1)?.by === 'claude' ? `Revision ${o.revisions.at(-1).n} ready` : 'Ready to review', ring: 1, running: false, needs_you: true };
    case 'approved':
      return { tone: 'run', text: 'Waiting for the applier', ring: null, running: true, needs_you: false };
    case 'applying':
      return { tone: 'run', text: ring != null ? `Applying · ${Math.round(ring * 100)}%` : 'Applying', ring, running: true, needs_you: false };
    case 'done':
      return { tone: 'ok', text: o.detail === 'nothing' ? 'Nothing to change' : 'Done · undo available', ring: 1, running: false, needs_you: false, undo: o.detail !== 'nothing' };
    case 'done_with_skips': {
      const skipped = (o.plans ?? []).reduce((a, x) => a + (x.counts?.skipped ?? 0) + (x.counts?.errors ?? 0), 0);
      return { tone: 'warn', text: skipped ? `Done · ${plural(skipped, 'skipped', 'skipped')}` : 'Done · some skipped', ring: 1, running: false, needs_you: false, undo: true };
    }
    case 'failed':
      return { tone: 'danger', text: o.stage === 'apply' ? `Couldn’t apply: ${o.error || 'see Details'}` : `Couldn’t finish: ${o.error || 'see Details'}`, ring: null, running: false, needs_you: true };
    case 'undoing':
      return { tone: 'run', text: 'Undoing', ring: null, running: true, needs_you: false };
    case 'undone':
      return { tone: 'neutral', text: 'Undone · everything put back', ring: null, running: false, needs_you: false };
    case 'paused':
      if (o.stage === 'apply')
        return { tone: 'warn', text: ring != null ? `Stopped at ${Math.round(ring * 100)}% · resume or undo` : 'Stopped · resume or undo', ring, running: false, needs_you: true, undo: true };
      return { tone: 'neutral', text: ring != null ? `Paused at ${Math.round(ring * 100)}%` : 'Paused', ring, running: false, needs_you: false };
    case 'stale':
      return { tone: 'warn', text: 'Files changed · look again', ring: null, running: false, needs_you: true };
    case 'archived':
      return { tone: 'neutral', text: 'Archived', ring: null, running: false, needs_you: false };
    default:
      return { tone: 'neutral', text: o.state, ring: null, running: false, needs_you: false };
  }
}

// ------------------------------------------------------------------ sections from the worker's runs

/** The phase a worker run is in: understanding, paused, clarifying, failed, ready or nothing. */
export function sectionPhase(item) {
  if (item.state === 'running') return 'understanding';
  if (item.state === 'paused' || item.state === 'stopped') return 'paused';
  if (item.state === 'failed') return 'failed';
  if ((item.questions ?? 0) > 0) return 'clarifying';
  if ((item.pending ?? 0) > 0) return 'ready';
  return 'nothing';
}
const PHASE_ORDER = ['understanding', 'paused', 'clarifying', 'failed', 'ready', 'nothing'];
/** An organization with several sections waits for the least advanced one. */
export function combinePhases(phases) {
  const ps = phases.filter(Boolean);
  if (!ps.length) return null;
  return [...ps].sort((a, b) => PHASE_ORDER.indexOf(a) - PHASE_ORDER.indexOf(b))[0];
}

/** The events that bring `org` to what its sections report (only legal ones; plan-driven states are left alone). */
export function eventsToward(org, phase, { questions = 0, error = null, restarted = false } = {}) {
  const s = org.state;
  if (['approved', 'applying', 'undoing', 'archived', 'refining'].includes(s) || !phase) return [];
  // Paused at Apply ("Stop after this file"): only Resume or Undo moves it on. Its runs read long ago, so their phase
  // must not resume it (that set it "applying" with its plan still stopped: stuck, then "Not responding").
  if (s === 'paused' && (org.stage === 'apply' || ['approved', 'applying'].includes(org.previous_state))) return [];
  switch (phase) {
    case 'understanding':
      if (s === 'created') return ['start'];
      if (s === 'paused') return ['resume'];
      if (s === 'understanding') return ['progress'];
      // A new run of a finished organization (Look again, or Re-analyse in the old design).
      if (restarted && allowed(s, 'look_again')) return ['look_again'];
      return [];
    case 'paused':
      return s === 'understanding' ? ['pause'] : s === 'created' ? ['start', 'pause'] : [];
    case 'failed':
      if (s === 'created') return ['start', 'fail'];
      return allowed(s, 'fail') && s !== 'clarifying' ? ['fail'] : [];
    case 'clarifying':
      if (s === 'created') return ['start', 'understood'];
      if (s === 'understanding') return ['understood'];
      if (s === 'paused') return ['resume', 'understood'];
      return [];
    case 'ready':
      if (s === 'created') return ['start', 'understood', 'proposed'];
      if (s === 'understanding') return questions ? ['understood', 'continue', 'proposed'] : ['understood', 'proposed'];
      if (s === 'clarifying') return ['continue', 'proposed'];
      if (s === 'proposing') return ['proposed'];
      if (s === 'paused') return ['resume', 'understood', 'proposed'];
      return [];
    case 'nothing':
      if (s === 'created') return ['start', 'understood', 'nothing_to_do'];
      if (s === 'understanding') return ['understood', 'nothing_to_do'];
      if (s === 'clarifying' || s === 'proposing') return ['nothing_to_do'];
      if (s === 'paused') return ['resume', 'understood', 'nothing_to_do'];
      return [];
    default:
      return [];
  }
}

/** A plan state from app.db as the organization's event (applied -> applied, partial -> partial, ...). */
export function planEvent(states) {
  const st = states.filter(Boolean);
  if (!st.length) return null;
  if (st.every((x) => x === 'undone')) return 'undone';
  // A plan stopped by the admin, and nothing else still running: the round waits (Resume or Undo).
  if (st.some((x) => x === 'stopped') && !st.some((x) => x === 'applying')) return 'stopped';
  if (st.some((x) => x === 'refused')) return 'apply_failed';
  // Work started on the round (one plan applying, or one done while another waits): applying.
  if (st.some((x) => x === 'applying') || (st.some((x) => x === 'approved') && st.some((x) => ['applied', 'partial', 'undone'].includes(x)))) return 'applying';
  if (st.some((x) => x === 'approved')) return null;
  if (st.every((x) => x === 'applied' || x === 'undone')) return 'applied';
  if (st.every((x) => ['applied', 'partial', 'undone'].includes(x))) return 'partial';
  return null;
}

// ------------------------------------------------------------------ the store

const JSON_COLS = ['scope', 'lenses', 'sections', 'progress', 'answers', 'assumptions', 'revisions', 'comments', 'edits', 'plans', 'history', 'stale'];
export const newId = () => 'o' + crypto.randomBytes(6).toString('hex');
export const scopeKey = (folders) => [...new Set(folders.map((f) => f.replace(/\/+$/, '') || '/'))].sort().join('\n');
const baseName = (p) => p.replace(/\/+$/, '').split('/').pop() || p;

/**
 * The organizations store over app.db. `hooks` lets index.js react without a cycle: onChange(org, event)
 * after every saved change (broadcast, thread status), publish(type, data, meta) for the event log.
 */
export function createOrganizations(conn, hooks = {}) {
  const now = hooks.now ?? (() => Date.now());
  const q = {
    insert: conn.prepare(`INSERT INTO organizations (id, title, scope, scope_key, lenses, sections, stage, state, previous_state, progress, heartbeat_at,
      answers, assumptions, revisions, comments, edits, plans, history, plan_id, thread_id, detail, error, origin, understood_at, proposed_at, stale,
      created_at, updated_at, archived_at, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    get: conn.prepare('SELECT * FROM organizations WHERE id = ?'),
    openByScope: conn.prepare("SELECT * FROM organizations WHERE scope_key = ? AND state != 'archived'"),
    list: conn.prepare('SELECT * FROM organizations ORDER BY updated_at DESC LIMIT ?'),
    listOpen: conn.prepare("SELECT * FROM organizations WHERE state != 'archived' ORDER BY updated_at DESC LIMIT ?"),
    byPlan: conn.prepare("SELECT * FROM organizations WHERE plans LIKE ? AND state != 'archived'"),
    log: conn.prepare('INSERT INTO organization_log (org_id, at, event, from_state, to_state, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    logFor: conn.prepare('SELECT * FROM organization_log WHERE org_id = ? ORDER BY id DESC LIMIT ?'),
    logSince: conn.prepare('SELECT l.*, o.title FROM organization_log l JOIN organizations o ON o.id = l.org_id WHERE l.id > ? ORDER BY l.id DESC LIMIT ?'),
  };

  const parse = (r) => {
    if (!r) return null;
    const o = { ...r };
    for (const k of JSON_COLS) o[k] = r[k] == null ? (k === 'progress' || k === 'stale' ? null : k === 'scope' ? { folders: [] } : []) : JSON.parse(r[k]);
    return o;
  };
  const get = (id) => parse(q.get.get(id));

  function save(o) {
    const cols = Object.keys(o).filter((k) => k !== 'id');
    const sets = cols.map((k) => `${k} = ?`).join(', ');
    const vals = cols.map((k) => (JSON_COLS.includes(k) ? (o[k] == null ? null : JSON.stringify(o[k])) : o[k] ?? null));
    conn.prepare(`UPDATE organizations SET ${sets} WHERE id = ?`).run(...vals, o.id);
  }

  /** Apply an event and save it; returns the new organization. Throws OrgError when not allowed. */
  function apply(id, event, d = {}, actor = 'system') {
    const org = get(id);
    if (!org) throw new OrgError(404, `organization ${id} not found`, 'not_found');
    const patch = transition(org, event, d, now());
    if (d.set) Object.assign(patch, d.set);
    save({ id, ...patch });
    if (event !== 'progress' || patch.state !== org.state) q.log.run(id, now(), event, org.state, patch.state, actor, d.logDetail ?? (d.error ? String(d.error).slice(0, 300) : null));
    const out = get(id);
    if (event !== 'progress' || org.state !== out.state) hooks.publish?.(`organization.${event}`, { id, from: org.state, to: out.state }, { subject: { kind: 'organization', id }, actor: { kind: actor === 'system' ? 'system' : 'user', id: actor } });
    hooks.onChange?.(out, event, org);
    return out;
  }

  /** Apply a list of events, skipping any the state no longer allows (used by reconcile). */
  function applyAll(id, events, d = {}, actor = 'system') {
    let o = get(id);
    for (const ev of events) {
      if (!allowed(o.state, ev)) continue;
      o = apply(id, ev, typeof d === 'function' ? d(ev, o) : d, actor);
    }
    return o;
  }

  /** Change fields that are not state (sections, progress, comments...), without an event. */
  function patch(id, fields) {
    save({ id, ...fields, updated_at: now() });
    const o = get(id);
    hooks.onChange?.(o, 'patch', null);
    return o;
  }

  function create({ folders, lenses = [], title = null, origin = 'app', sections = [], state = 'created', stage = null, extra = {} }) {
    const fs = [...new Set(folders.map((f) => f.replace(/\/+$/, '') || '/'))];
    if (!fs.length) throw new OrgError(400, 'an organization needs a folder', 'no_scope');
    const key = scopeKey(fs);
    const open = parse(q.openByScope.get(key));
    if (open) return { org: open, created: false };
    const id = newId();
    const t = now();
    const o = {
      id, title: title || (fs.length === 1 ? baseName(fs[0]) : `${baseName(fs[0])} and ${fs.length - 1} more`), scope: { folders: fs }, scope_key: key, lenses, sections,
      stage: stage ?? stageFor(state, { revisions: extra.revisions ?? [] }), state, previous_state: extra.previous_state ?? null, progress: extra.progress ?? null, heartbeat_at: extra.heartbeat_at ?? null,
      answers: [], assumptions: [], revisions: extra.revisions ?? [], comments: [], edits: [], plans: extra.plans ?? [], history: [], plan_id: extra.plan_id ?? null,
      thread_id: extra.thread_id ?? null, detail: extra.detail ?? null, error: extra.error ?? null, origin, understood_at: extra.understood_at ?? null,
      proposed_at: extra.proposed_at ?? null, stale: null, created_at: extra.created_at ?? t, updated_at: extra.updated_at ?? t, archived_at: extra.archived_at ?? null, user_id: 'admin',
    };
    q.insert.run(o.id, o.title, JSON.stringify(o.scope), key, JSON.stringify(o.lenses), JSON.stringify(o.sections), o.stage, o.state, o.previous_state,
      o.progress ? JSON.stringify(o.progress) : null, o.heartbeat_at, '[]', '[]', JSON.stringify(o.revisions), '[]', '[]', JSON.stringify(o.plans), '[]', o.plan_id,
      o.thread_id, o.detail, o.error, origin, o.understood_at, o.proposed_at, null, o.created_at, o.updated_at, o.archived_at, 'admin');
    q.log.run(id, t, origin === 'migrated' ? 'imported' : 'created', null, state, origin === 'app' ? 'admin' : 'system', null);
    hooks.publish?.('organization.created', { id, state, origin }, { subject: { kind: 'organization', id }, actor: { kind: origin === 'app' ? 'user' : 'system', id: origin === 'app' ? 'admin' : 'migration' } });
    const out = get(id);
    hooks.onChange?.(out, 'created', null);
    return { org: out, created: true };
  }

  const list = ({ includeArchived = false, limit = 200 } = {}) => (includeArchived ? q.list : q.listOpen).all(limit).map(parse);
  const findByPlan = (planId) => q.byPlan.all(`%"${planId}"%`).map(parse).filter((o) => o.plans.some((p) => p.id === planId));
  // An open organization's run first; a run an archived organization holds stays with it (it must never be merged into a
  // newer organization of the same folder as a second lens: archiving a files organization and starting a photos one
  // on that folder made a "both lenses" organization out of the old files run).
  const holds = (kind, sid) => (o) => o.sections.some((s) => s.source?.kind === kind && String(s.source.id) === String(sid));
  const findBySource = (kind, sid) => list({ limit: 1000 }).find(holds(kind, sid)) ?? list({ includeArchived: true, limit: 5000 }).find(holds(kind, sid)) ?? null;
  const findOpenByScope = (folders) => parse(q.openByScope.get(scopeKey(folders)));
  const log = (id, limit = 50) => q.logFor.all(id, limit);
  const logSince = (afterId = 0, limit = 100) => q.logSince.all(afterId, limit);

  /**
   * A plan of this organization changed state (approved, applying, applied, partial, refused, undone): update
   * its entry in `plans` and move the organization when every plan of the round agrees.
   */
  function onPlan(planId, state, counts = null) {
    for (const o of findByPlan(planId)) {
      const plans = o.plans.map((p) => (p.id === planId ? { ...p, state, ...(counts ? { counts } : {}) } : p));
      let cur = patchQuiet(o.id, { plans });
      const ev = planEvent(plans.map((p) => p.state));
      const total = plans.reduce((a, p) => a + (p.counts?.total ?? p.ops ?? 0), 0);
      const done = plans.reduce((a, p) => a + (p.counts?.done ?? 0), 0);
      if (ev === 'applying' && cur.state === 'approved') cur = apply(o.id, 'applying', { progress: total ? { done, total } : null });
      else if (ev === 'applied' || ev === 'partial') {
        if (cur.state === 'approved') cur = apply(o.id, 'applying', {});
        if (allowed(cur.state, ev)) cur = apply(o.id, ev, { progress: null });
        else if (cur.state === 'undoing' && ev === 'applied') cur = apply(o.id, 'undo_failed', {});
      } else if (ev === 'apply_failed' && allowed(cur.state, 'apply_failed')) {
        cur = apply(o.id, 'apply_failed', { error: 'the applier refused the plan' });
      } else if (ev === 'undone' && allowed(cur.state, 'undone')) cur = apply(o.id, 'undone', {});
      else if (ev === 'stopped' && allowed(cur.state, 'stopped')) cur = apply(o.id, 'stopped', {});
      else hooks.onChange?.(cur, 'plan', o);
    }
  }

  /** The applier reported progress on a plan (its journal): the round's done of total, rate and time left. */
  function onPlanProgress(planId, data) {
    for (const o of findByPlan(planId)) {
      if (!['approved', 'applying'].includes(o.state)) continue;
      const progress = {};
      let done = 0;
      let total = 0;
      for (const p of o.plans) {
        const d = p.id === planId ? data : hooks.planProgress?.(p.id) ?? null;
        done += d?.done ?? (['applied', 'partial'].includes(p.state) ? p.counts?.total ?? p.ops ?? 0 : 0);
        total += d?.total ?? p.ops ?? 0;
      }
      Object.assign(progress, { done, total, rate: data.rate ?? null, eta_s: data.eta_s ?? null, phase: 'apply' });
      if (o.state === 'approved') apply(o.id, 'applying', { progress });
      else apply(o.id, 'progress', { progress, heartbeat_at: Date.now() });
    }
  }
  function patchQuiet(id, fields) {
    save({ id, ...fields });
    return get(id);
  }

  /**
   * Bring organizations in line with the worker's runs (GET /organizers?all=1 items, each with kind, id, folder,
   * state, detail, questions, pending, progress, heartbeat, finished_at, plan). A run with no organization
   * becomes one (the migration of photos jobs and files runs); its plan, if any, decides done, failed or undone.
   */
  function reconcile(items, planState = () => null) {
    const touched = new Set();
    for (const it of items) {
      const kind = it.kind === 'photos' ? 'photos_job' : 'files_run';
      const lens = it.kind === 'photos' ? 'photos' : 'files';
      const section = {
        lens, folder: it.folder, source: { kind, id: it.id }, phase: sectionPhase(it), detail: it.detail ?? null, questions: it.questions ?? 0,
        pending: it.pending ?? 0, progress: it.progress ?? null, heartbeat_at: it.heartbeat ?? it.updated_at ?? null, finished_at: it.finished_at ?? null,
        updated_at: it.updated_at ?? null, plan: it.plan?.id ?? null,
      };
      let org = findBySource(kind, it.id);
      if (!org) {
        const byScope = findOpenByScope([it.folder]);
        if (byScope) {
          // A newer run of a folder that already has an organization (Re-analyse, or the other lens): it replaces
          // that lens's section.
          const sections = [...byScope.sections.filter((s) => s.lens !== lens), section];
          org = patchQuiet(byScope.id, { sections, lenses: [...new Set([...byScope.lenses, lens])] });
        } else {
          org = importRun(it, section, planState);
          touched.add(org.id);
          continue;
        }
      } else {
        const prev = org.sections.find((s) => s.source?.kind === kind && String(s.source.id) === String(it.id));
        const sections = org.sections.map((s) => (s === prev ? { ...prev, ...section } : s));
        org = patchQuiet(org.id, { sections });
      }
      touched.add(org.id);
    }
    for (const id of touched) step(id, planState);
    return [...touched];
  }

  /** One reconcile step for an organization from its sections. */
  function step(id, planState) {
    let o = get(id);
    if (!o || o.state === 'archived') return o;
    // A plan the old design approved for one of these runs (Sort, Apply): follow it.
    for (const s of o.sections) {
      if (!s.plan || o.plans.some((p) => p.id === s.plan) || o.history.some((h) => h.plans?.some((p) => p.id === s.plan))) continue;
      const ps = planState(s.plan);
      if (ps && ps.state !== 'proposed' && (ps.created_at ?? 0) >= (s.finished_at ?? 0) - 1000) o = adoptPlan(id, s.plan, s.lens, ps);
    }
    if (['approved', 'applying', 'undoing'].includes(o.state)) return o;
    const phase = combinePhases(o.sections.map((s) => s.phase));
    const qs = o.sections.reduce((a, s) => a + (s.questions || 0), 0);
    const restarted = o.sections.some((s) => s.phase === 'understanding' && (s.heartbeat_at ?? 0) > o.updated_at);
    const runningSection = o.sections.find((s) => s.phase === 'understanding');
    const progress = runningSection?.progress ?? null;
    const heartbeat = Math.max(0, ...o.sections.filter((s) => s.phase === 'understanding').map((s) => s.heartbeat_at ?? 0)) || null;
    const err = o.sections.find((s) => s.phase === 'failed')?.detail ?? null;
    const evs = eventsToward(o, phase, { questions: qs, restarted });
    o = applyAll(id, evs, (ev) => {
      if (ev === 'progress' || ev === 'start' || ev === 'resume' || ev === 'look_again') return { progress, detail: runningSection?.detail ?? null, heartbeat_at: heartbeat ?? undefined };
      if (ev === 'understood') return { questions: qs };
      if (ev === 'proposed') return { revision: { by: 'worker', summary: o.sections.map((s) => s.detail).filter(Boolean).join(' · ') || null } };
      if (ev === 'nothing_to_do') return { detail: 'nothing' };
      if (ev === 'fail') return { error: err };
      return {};
    });
    return o;
  }

  /**
   * A plan someone approved for one of this organization's runs outside its workspace (Sort or Apply in the old
   * design): it becomes the round's plan (clarifying and proposing move on to ready first), then follows it.
   */
  function adoptPlan(id, planId, lens, ps) {
    let o = get(id);
    if (!o || o.plans.some((p) => p.id === planId)) return o;
    const entry = { id: planId, section: lens, state: ps.state, counts: ps.counts ?? null };
    const path = { clarifying: ['continue', 'proposed', 'approve'], proposing: ['proposed', 'approve'], ready: ['approve'], stale: ['approve'] }[o.state];
    if (path) {
      o = applyAll(id, path, (ev) => (ev === 'approve' ? { plans: [...o.plans, entry] } : ev === 'proposed' ? { revision: { by: 'worker' } } : {}), 'admin');
    } else if (['approved', 'applying'].includes(o.state)) {
      o = patchQuiet(id, { plans: [...o.plans, entry], plan_id: planId });
    } else return o;
    onPlan(planId, ps.state, ps.counts ?? null);
    return get(id);
  }
  /** The same for a run named by its source (index.js calls it when the old design sends a plan). */
  function adoptPlanFor(kind, sourceId, planId, ps) {
    const o = findBySource(kind, sourceId);
    return o ? adoptPlan(o.id, planId, kind === 'photos_job' ? 'photos' : 'files', ps) : null;
  }

  /** Create the organization for a worker run that has none (stage Propose or Ready, or done/failed by its plan). */
  function importRun(it, section, planState) {
    const ps = it.plan?.id ? planState(it.plan.id) : null;
    const fresh = ps && (ps.created_at ?? 0) >= (it.finished_at ?? 0) - 1000;
    const phase = section.phase;
    let state;
    const extra = { created_at: it.created_at ?? it.updated_at ?? now(), updated_at: it.updated_at ?? now(), heartbeat_at: section.heartbeat_at, progress: section.progress, detail: it.detail ?? null };
    if (fresh && ps.state !== 'proposed') {
      extra.plans = [{ id: it.plan.id, section: section.lens, state: ps.state, counts: ps.counts ?? null }];
      extra.plan_id = it.plan.id;
      extra.revisions = [{ n: 1, at: it.finished_at ?? extra.updated_at, by: 'worker', plan_id: null, counts: null, summary: it.detail ?? null }];
      extra.proposed_at = it.finished_at ?? null;
      state = { applied: 'done', partial: 'done_with_skips', undone: 'undone', refused: 'failed', approved: 'approved', applying: 'applying' }[ps.state] ?? 'ready';
      if (state === 'failed') extra.error = 'the applier refused the plan';
      if (state === 'done' || state === 'done_with_skips') extra.detail = null;
    } else if (phase === 'understanding') state = 'understanding';
    else if (phase === 'paused') {
      state = 'paused';
      extra.previous_state = 'understanding';
    } else if (phase === 'failed') {
      state = 'failed';
      extra.error = it.detail ?? null;
    } else if (phase === 'clarifying') state = 'clarifying';
    else if (phase === 'nothing') {
      state = 'done';
      extra.detail = 'nothing';
    } else {
      state = 'ready';
      extra.revisions = [{ n: 1, at: it.finished_at ?? extra.updated_at, by: 'worker', plan_id: null, counts: null, summary: it.detail ?? null }];
      extra.proposed_at = it.finished_at ?? null;
    }
    const stage = state === 'failed' ? (fresh ? 'apply' : 'understand') : null;
    // A run nobody touched for 30 days goes straight to History (archived), as finished organizations do: it would
    // otherwise fill Needs you with old proposals. Starting on that folder again makes a new organization.
    if (now() - (it.updated_at ?? now()) > 30 * 86_400_000 && !['understanding', 'approved', 'applying'].includes(state)) {
      extra.previous_state = state;
      extra.archived_at = now();
      const o = create({ folders: [it.folder], lenses: [section.lens], sections: [section], origin: 'migrated', state: 'archived', stage: stage ?? stageFor(state, { revisions: extra.revisions ?? [] }), extra }).org;
      return o;
    }
    return create({ folders: [it.folder], lenses: [section.lens], sections: [section], origin: 'migrated', state, stage, extra }).org;
  }

  return { get, list, create, apply, applyAll, patch, patchQuiet, findByPlan, findBySource, findOpenByScope, onPlan, onPlanProgress, adoptPlan, adoptPlanFor, reconcile, step, log, logSince };
}

/** The organization as the API returns it: everything, plus its status line. */
// The agent work queue's line for an organization (agent-work.js summary(): what Claude is doing or waiting for).
let claudeOf = () => null;
export const setClaudeSummary = (fn) => {
  claudeOf = fn;
};

export function publicOrg(o, now = Date.now()) {
  if (!o) return null;
  const { scope_key, user_id, ...rest } = o;
  void scope_key;
  void user_id;
  let claude = null;
  try {
    claude = claudeOf(o.id);
  } catch {
    /* the queue's tables are not there yet */
  }
  return { ...rest, status: statusLine(o, now), questions_open: (o.sections ?? []).reduce((a, s) => a + (s.questions || 0), 0), claude };
}
