// WP-O1: the organization state machine (every transition of PRODUCT.md §3.1, allowed and refused), the store
// (one open organization per scope, resume, archive, the log), the import of the worker's photos jobs and files
// runs (the migration), following the worker's runs and the plans an organization approved, status lines
// (Not responding after 60 s), and Look again keeping answers, edits and notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  STATES, EVENTS, allowed, transition, stageFor, statusLine, createOrganizations, sectionPhase, combinePhases, eventsToward, planEvent, publicOrg, OrgError, HEARTBEAT_MS,
} from '../src/organizations.js';

const SQL = fs.readFileSync(new URL('../migrations/006_organizations.sql', import.meta.url), 'utf8');
function store(extra = {}) {
  const conn = new DatabaseSync(':memory:');
  conn.exec(SQL);
  let t = 1_000_000;
  const changes = [];
  const published = [];
  const s = createOrganizations(conn, { now: () => (t += 10), onChange: (o, ev) => changes.push([ev, o.state]), publish: (type) => published.push(type), ...extra });
  return { s, conn, changes, published, tick: (ms) => (t += ms) };
}
const blank = (state, extra = {}) => ({ id: 'o000000000001', state, stage: stageFor(state, {}), revisions: [], comments: [], answers: [], plans: [], history: [], sections: [], ...extra });

// ------------------------------------------------------------------ the diagram

const ALLOWED = {
  start: ['created'],
  progress: ['understanding', 'proposing', 'refining', 'approved', 'applying', 'undoing'],
  understood: ['understanding'],
  answered: ['clarifying'],
  continue: ['clarifying'],
  proposed: ['understanding', 'clarifying', 'proposing', 'refining', 'ready'],
  nothing_to_do: ['understanding', 'clarifying', 'proposing', 'ready'],
  revise: ['ready'],
  cancel_revise: ['refining'],
  approve: ['ready', 'stale'],
  applying: ['approved'],
  applied: ['approved', 'applying'],
  partial: ['approved', 'applying'],
  apply_failed: ['approved', 'applying'],
  fail: ['created', 'understanding', 'clarifying', 'proposing', 'refining'],
  stopped: ['approved', 'applying'],
  undo: ['done', 'done_with_skips', 'paused'],
  undone: ['undoing', 'done', 'done_with_skips'],
  undo_failed: ['undoing'],
  pause: ['understanding', 'proposing'],
  resume: ['paused'],
  stale: ['clarifying', 'ready'],
  look_again: ['stale', 'ready', 'clarifying', 'failed', 'undone', 'done', 'done_with_skips', 'paused'],
  archive: STATES.filter((s) => !['approved', 'applying', 'undoing', 'archived'].includes(s)),
};

test('every event is allowed exactly from the states of the diagram, and refused from every other one', () => {
  assert.deepEqual(new Set(EVENTS), new Set(Object.keys(ALLOWED)));
  let checked = 0;
  for (const ev of EVENTS) {
    for (const st of STATES) {
      const ok = ALLOWED[ev].includes(st);
      assert.equal(allowed(st, ev), ok, `${ev} from ${st}`);
      if (ok) assert.ok(STATES.includes(transition(blank(st, { previous_state: 'ready' }), ev, { questions: 1 }).state), `${ev} from ${st}`);
      else assert.throws(() => transition(blank(st), ev), (e) => e instanceof OrgError && e.status === 409 && e.code === 'invalid_transition', `${ev} from ${st} must be refused`);
      checked++;
    }
  }
  assert.equal(checked, EVENTS.length * STATES.length);
  assert.throws(() => transition(blank('ready'), 'teleport'), (e) => e.status === 400);
});

test('the happy path: understand, clarify, propose, approve, apply, done, undo', () => {
  let o = blank('created');
  const go = (ev, d) => (o = { ...o, ...transition(o, ev, d) });
  assert.equal(go('start').state, 'understanding');
  assert.equal(o.stage, 'understand');
  assert.equal(go('understood', { questions: 3 }).state, 'clarifying');
  assert.equal(o.stage, 'clarify');
  go('answered', { answer: { question: 7, value: 'Two events' } });
  assert.equal(o.answers.length, 1);
  assert.equal(go('continue').state, 'proposing');
  assert.equal(go('proposed', { revision: { by: 'worker' } }).state, 'ready');
  assert.equal(o.stage, 'propose');
  assert.equal(o.revisions[0].n, 1);
  assert.equal(go('approve', { plans: [{ id: 'p000000000001', state: 'approved' }] }).state, 'approved');
  assert.equal(o.stage, 'apply');
  assert.equal(o.plan_id, 'p000000000001');
  assert.equal(go('applying').state, 'applying');
  assert.equal(go('applied').state, 'done');
  assert.equal(o.stage, 'done');
  assert.equal(go('undo').state, 'undoing');
  assert.equal(go('undone').state, 'undone');
});

test('no questions: understanding goes straight on to a proposal; nothing to change ends done', () => {
  let o = blank('understanding');
  o = { ...o, ...transition(o, 'understood', { questions: 0 }) };
  assert.equal(o.state, 'proposing');
  const n = { ...o, ...transition(o, 'nothing_to_do', { detail: 'nothing' }) };
  assert.equal(n.state, 'done');
  assert.equal(statusLine(n).text, 'Nothing to change');
});

test('refine: ready <-> refining; a revision from Claude resolves the notes it answers; the stage is refine from revision 2', () => {
  let o = blank('ready', { revisions: [{ n: 1, at: 1, by: 'worker' }], comments: [{ id: 'c1', text: 'Keep 2019 apart', state: 'pending' }, { id: 'c2', text: 'later', state: 'pending' }] });
  o = { ...o, ...transition(o, 'revise') };
  assert.equal(o.state, 'refining');
  assert.ok(o.comments.every((c) => c.state === 'sent'));
  assert.equal(statusLine(o).text, 'Writing revision 2');
  o = { ...o, ...transition(o, 'proposed', { revision: { by: 'claude', plan_id: 'p000000000002', resolves: ['c1'] } }) };
  assert.equal(o.state, 'ready');
  assert.equal(o.stage, 'refine');
  assert.deepEqual(o.comments.map((c) => c.state), ['resolved', 'sent']);
  assert.equal(o.comments[0].revision, 2);
  assert.equal(statusLine(o).text, 'Revision 2 ready');
  const back = { ...o, ...transition({ ...o, state: 'refining' }, 'cancel_revise') };
  assert.equal(back.state, 'ready');
});

test('pause and resume, stale and archive remember where to go back to', () => {
  let o = blank('understanding');
  o = { ...o, ...transition(o, 'pause') };
  assert.equal(o.state, 'paused');
  assert.equal(o.previous_state, 'understanding');
  o = { ...o, ...transition(o, 'resume') };
  assert.equal(o.state, 'understanding');
  let r = blank('ready');
  r = { ...r, ...transition(r, 'stale', { changed: 4 }) };
  assert.equal(r.state, 'stale');
  assert.equal(r.stale.changed, 4);
  assert.equal(statusLine(r).text, 'Files changed · look again');
  r = { ...r, ...transition(r, 'archive') };
  assert.equal(r.state, 'archived');
  assert.equal(r.previous_state, 'stale');
  assert.ok(r.archived_at);
});

test('Look again keeps answers, edits and notes, and moves the finished round to history', () => {
  const o = blank('done', {
    answers: [{ question: 1, value: 'Same' }], edits: [{ kind: 'rename', node: '/v/a', to: 'b' }], comments: [{ id: 'c1', text: 'x', state: 'resolved' }],
    plans: [{ id: 'p000000000003', state: 'applied' }], plan_id: 'p000000000003',
  });
  const n = { ...o, ...transition(o, 'look_again') };
  assert.equal(n.state, 'understanding');
  assert.deepEqual(n.answers, o.answers);
  assert.deepEqual(n.edits, o.edits);
  assert.deepEqual(n.comments, o.comments);
  assert.deepEqual(n.plans, []);
  assert.equal(n.history[0].plans[0].id, 'p000000000003');
});

test('status lines: one honest line per state, and Not responding after 60 s without a heartbeat', () => {
  const now = 10_000_000;
  assert.equal(statusLine(blank('understanding', { progress: { done: 62, total: 100 }, heartbeat_at: now - 1000 }), now).text, 'Understanding · 62%');
  assert.equal(statusLine(blank('clarifying', { sections: [{ questions: 4 }] }), now).text, '4 questions');
  assert.equal(statusLine(blank('clarifying', { sections: [{ questions: 4 }] }), now).tone, 'claude');
  assert.equal(statusLine(blank('ready', { revisions: [{ n: 1 }] }), now).text, 'Ready to review');
  assert.equal(statusLine(blank('applying', { progress: { done: 52, total: 100 }, heartbeat_at: now }), now).text, 'Applying · 52%');
  assert.equal(statusLine(blank('done'), now).text, 'Done · undo available');
  assert.equal(statusLine(blank('done_with_skips', { plans: [{ counts: { skipped: 3 } }] }), now).text, 'Done · 3 skipped');
  assert.match(statusLine(blank('failed', { stage: 'apply', error: 'the applier refused the plan' }), now).text, /^Couldn’t apply: the applier refused/);
  assert.equal(statusLine(blank('paused', { progress: { done: 48, total: 100 } }), now).text, 'Paused at 48%');
  const silent = statusLine(blank('understanding', { heartbeat_at: now - HEARTBEAT_MS - 1 }), now);
  assert.deepEqual([silent.text, silent.tone, silent.since, silent.running], ['Not responding', 'danger', now - HEARTBEAT_MS - 1, false]);
  // A waiting state never "stops responding".
  assert.equal(statusLine(blank('ready', { heartbeat_at: 1 }), now).text, 'Ready to review');
  // Approving starts the clock: an organization approved a minute after its last progress isn't "Not responding".
  const approved = { ...blank('ready', { heartbeat_at: now - 5 * HEARTBEAT_MS, revisions: [{ n: 1, by: 'worker' }] }), ...transition(blank('ready', { heartbeat_at: now - 5 * HEARTBEAT_MS }), 'approve', {}, now) };
  assert.equal(statusLine(approved, now + 1000).text, 'Waiting for the applier');
  // Refine is Claude's: a second revision by the worker (Look again) is still Propose and "Ready to review".
  assert.equal(stageFor('ready', { revisions: [{ n: 1, by: 'worker' }, { n: 2, by: 'worker' }] }), 'propose');
  assert.equal(stageFor('ready', { revisions: [{ n: 1, by: 'worker' }, { n: 2, by: 'claude' }] }), 'refine');
  assert.equal(statusLine(blank('ready', { revisions: [{ n: 1, by: 'worker' }, { n: 2, by: 'worker' }] }), now).text, 'Ready to review');
});

test('plan states as organization events', () => {
  assert.equal(planEvent(['applying']), 'applying');
  assert.equal(planEvent(['applied', 'applied']), 'applied');
  assert.equal(planEvent(['applied', 'partial']), 'partial');
  assert.equal(planEvent(['refused']), 'apply_failed');
  assert.equal(planEvent(['undone', 'undone']), 'undone');
  assert.equal(planEvent(['approved']), null);
  assert.equal(planEvent(['approved', 'approved']), null);
  assert.equal(planEvent(['applied', 'approved']), 'applying', 'one done, one waiting: still applying');
});

test('a worker run phase, the least advanced section, and the events toward it', () => {
  assert.equal(sectionPhase({ state: 'running' }), 'understanding');
  assert.equal(sectionPhase({ state: 'finished', questions: 2, pending: 9 }), 'clarifying');
  assert.equal(sectionPhase({ state: 'finished', questions: 0, pending: 9 }), 'ready');
  assert.equal(sectionPhase({ state: 'finished', questions: 0, pending: 0 }), 'nothing');
  assert.equal(sectionPhase({ state: 'failed' }), 'failed');
  assert.equal(combinePhases(['ready', 'understanding']), 'understanding');
  assert.equal(combinePhases(['ready', 'clarifying']), 'clarifying');
  assert.deepEqual(eventsToward(blank('understanding'), 'ready'), ['understood', 'proposed']);
  assert.deepEqual(eventsToward(blank('clarifying'), 'ready'), ['continue', 'proposed']);
  assert.deepEqual(eventsToward(blank('ready'), 'understanding'), [], 'an old run still reporting does not restart it');
  assert.deepEqual(eventsToward(blank('ready'), 'understanding', { restarted: true }), ['look_again']);
  assert.deepEqual(eventsToward(blank('applying'), 'ready'), [], 'plan-driven states are left to the plans');
});

// ------------------------------------------------------------------ the store

test('one open organization per scope: creating again resumes it (another browser sees the same one)', () => {
  const { s } = store();
  const a = s.create({ folders: ['/srv/media/Downloads/'], lenses: ['files'] });
  assert.equal(a.created, true);
  assert.match(a.org.id, /^o[0-9a-f]{12}$/);
  assert.equal(a.org.title, 'Downloads');
  const b = s.create({ folders: ['/srv/media/Downloads'] });
  assert.equal(b.created, false);
  assert.equal(b.org.id, a.org.id);
  assert.equal(s.get(a.org.id).scope.folders[0], '/srv/media/Downloads');
  // Archived: a new start on the same folder makes a new organization.
  s.apply(a.org.id, 'archive');
  assert.equal(s.list().length, 0);
  assert.equal(s.list({ includeArchived: true }).length, 1);
  const c = s.create({ folders: ['/srv/media/Downloads'] });
  assert.equal(c.created, true);
  assert.notEqual(c.org.id, a.org.id);
});

test('saved transitions are logged and published; a refused one changes nothing', () => {
  const { s, published } = store();
  const { org } = s.create({ folders: ['/srv/media/Camera'], lenses: ['photos'] });
  s.apply(org.id, 'start', {}, 'admin');
  s.apply(org.id, 'progress', { progress: { done: 1, total: 10 } });
  s.apply(org.id, 'progress', { progress: { done: 2, total: 10 } });
  assert.throws(() => s.apply(org.id, 'approve'), (e) => e.status === 409);
  assert.equal(s.get(org.id).state, 'understanding');
  assert.deepEqual(s.get(org.id).progress, { done: 2, total: 10 });
  const log = s.log(org.id).map((l) => l.event).reverse();
  assert.deepEqual(log, ['created', 'start'], 'progress alone is not a log line');
  assert.ok(published.includes('organization.created') && published.includes('organization.start'));
  assert.throws(() => s.apply('o0000000000ff', 'start'), (e) => e.status === 404);
});

const W = (o) => ({ kind: 'files', id: 1, folder: '/srv/media/Downloads', state: 'finished', detail: '4 suggestions', questions: 0, pending: 4, updated_at: 5_000, finished_at: 5_000, ...o });

test('the migration: each worker run becomes an organization, in Propose or Ready (or as its plan ended)', () => {
  const { s } = store();
  const plans = { p000000000010: { state: 'applied', created_at: 9_000, counts: { done: 3 } }, p000000000011: { state: 'refused', created_at: 9_000 } };
  s.reconcile([
    W({ id: 1, folder: '/v/ready' }),
    W({ id: 2, folder: '/v/asks', questions: 2 }),
    { ...W({ id: 3, folder: '/v/camera' }), kind: 'photos', state: 'running', detail: 'Analysing 10 of 100', progress: { done: 10, total: 100 }, heartbeat: 7_000 },
    W({ id: 4, folder: '/v/applied', plan: { id: 'p000000000010' } }),
    W({ id: 5, folder: '/v/refused', plan: { id: 'p000000000011' } }),
    W({ id: 6, folder: '/v/tidy', pending: 0, detail: 'Nothing to tidy' }),
    W({ id: 7, folder: '/v/broken', state: 'failed', detail: 'OSError: gone' }),
  ], (id) => plans[id] ?? null);
  const by = Object.fromEntries(s.list().map((o) => [o.scope.folders[0], o]));
  assert.deepEqual([by['/v/ready'].state, by['/v/ready'].stage, by['/v/ready'].origin], ['ready', 'propose', 'migrated']);
  assert.equal(by['/v/ready'].revisions.length, 1);
  assert.deepEqual([by['/v/asks'].state, by['/v/asks'].stage], ['clarifying', 'clarify']);
  assert.deepEqual([by['/v/camera'].state, by['/v/camera'].lenses[0]], ['understanding', 'photos']);
  assert.equal(statusLine(by['/v/camera'], 8_000).text, 'Understanding · 10%');
  assert.deepEqual([by['/v/applied'].state, by['/v/applied'].plan_id], ['done', 'p000000000010']);
  assert.deepEqual([by['/v/refused'].state, by['/v/refused'].stage], ['failed', 'apply']);
  assert.equal(by['/v/tidy'].state, 'done');
  assert.equal(statusLine(by['/v/tidy']).text, 'Nothing to change');
  assert.deepEqual([by['/v/broken'].state, by['/v/broken'].error], ['failed', 'OSError: gone']);
  // Idempotent: the same runs again import nothing new.
  s.reconcile([W({ id: 1, folder: '/v/ready' })], () => null);
  assert.equal(s.list().length, 7);
});

test('the migration: a run untouched for 30 days goes straight to History (archived), not to Needs you', () => {
  const { s } = store({ now: () => 40 * 86_400_000 });
  s.reconcile([W({ id: 8, folder: '/v/old', updated_at: 1, finished_at: 1 }), W({ id: 9, folder: '/v/recent', updated_at: 39 * 86_400_000, finished_at: 39 * 86_400_000 })], () => null);
  const old = s.list({ includeArchived: true }).find((o) => o.scope.folders[0] === '/v/old');
  assert.deepEqual([old.state, old.previous_state, old.stage], ['archived', 'ready', 'propose']);
  assert.ok(old.archived_at);
  assert.deepEqual(s.list().map((o) => o.scope.folders[0]), ['/v/recent']);
});

test('following a run: running, questions, answered, ready; a new run of a finished one looks again', () => {
  const { s, tick } = store();
  const { org } = s.create({ folders: ['/v/dl'], lenses: ['files'], sections: [{ lens: 'files', folder: '/v/dl', source: { kind: 'files_run', id: 9 }, phase: 'understanding' }] });
  s.apply(org.id, 'start');
  s.reconcile([W({ id: 9, folder: '/v/dl', state: 'running', progress: { done: 3, total: 9 }, heartbeat: 1_000_100 })]);
  assert.equal(s.get(org.id).state, 'understanding');
  assert.deepEqual(s.get(org.id).progress, { done: 3, total: 9 });
  s.reconcile([W({ id: 9, folder: '/v/dl', questions: 2 })]);
  assert.equal(s.get(org.id).state, 'clarifying');
  s.reconcile([W({ id: 9, folder: '/v/dl', questions: 0 })]);
  assert.equal(s.get(org.id).state, 'ready');
  assert.equal(s.get(org.id).revisions.length, 1);
  // The same finished run again: nothing moves.
  s.reconcile([W({ id: 9, folder: '/v/dl' })]);
  assert.equal(s.get(org.id).state, 'ready');
  // Re-analyse in the old design: a new run for the folder replaces the section and the organization looks again.
  tick(10_000);
  s.reconcile([W({ id: 10, folder: '/v/dl', state: 'running', heartbeat: 99_000_000 })]);
  const o = s.get(org.id);
  assert.equal(o.state, 'understanding');
  assert.equal(o.sections.length, 1);
  assert.equal(o.sections[0].source.id, 10);
});

test('stopped at Apply: the sync loop leaves it paused (only Resume or Undo moves it on)', () => {
  const { s } = store();
  const { org } = s.create({ folders: ['/v/stop'], lenses: ['files'], sections: [{ lens: 'files', folder: '/v/stop', source: { kind: 'files_run', id: 31 }, phase: 'understanding' }] });
  s.apply(org.id, 'start');
  s.reconcile([W({ id: 31, folder: '/v/stop' })], () => null);
  assert.equal(s.get(org.id).state, 'ready');
  s.apply(org.id, 'approve', { plans: [{ id: 'p0000000000a1', section: 'files', state: 'approved' }] });
  s.onPlan('p0000000000a1', 'applying', { done: 3, total: 9 });
  s.onPlan('p0000000000a1', 'stopped', { done: 3, total: 9 });
  assert.deepEqual([s.get(org.id).state, s.get(org.id).stage], ['paused', 'apply']);
  // The worker still reports the run as finished (ready) on every sync: nothing changes.
  s.reconcile([W({ id: 31, folder: '/v/stop' })], () => null);
  s.reconcile([W({ id: 31, folder: '/v/stop', updated_at: 9_000 })], () => null);
  assert.deepEqual([s.get(org.id).state, s.get(org.id).stage], ['paused', 'apply']);
});

test('a run of an archived organization stays there: a new organization of that folder keeps its one lens', () => {
  const { s } = store();
  const { org: old } = s.create({ folders: ['/v/cam'], lenses: ['files'], sections: [{ lens: 'files', folder: '/v/cam', source: { kind: 'files_run', id: 21 }, phase: 'understanding' }] });
  s.apply(old.id, 'start');
  s.apply(old.id, 'archive');
  const { org } = s.create({ folders: ['/v/cam'], lenses: ['photos'], sections: [{ lens: 'photos', folder: '/v/cam', source: { kind: 'photos_job', id: 5 }, phase: 'understanding' }] });
  s.apply(org.id, 'start');
  s.reconcile([W({ id: 21, folder: '/v/cam', questions: 2 }), { ...W({ id: 5, folder: '/v/cam' }), kind: 'photos', state: 'running', progress: { done: 1, total: 9 }, heartbeat: 1_000_100 }]);
  const now = s.get(org.id);
  assert.deepEqual(now.lenses, ['photos']);
  assert.equal(now.sections.length, 1);
  assert.equal(s.get(old.id).state, 'archived');
  assert.equal(s.get(old.id).sections[0].source.id, 21);
});

test('plans: approved -> applying -> applied is done; partial, refused and undone too; a plan the old design sent is followed', () => {
  const { s } = store();
  const { org } = s.create({ folders: ['/v/a'], lenses: ['files'], state: 'ready', extra: { revisions: [{ n: 1, at: 1, by: 'worker' }] } });
  s.apply(org.id, 'approve', { plans: [{ id: 'p0000000000a1', section: 'files', state: 'approved' }] });
  s.onPlan('p0000000000a1', 'applying');
  assert.equal(s.get(org.id).state, 'applying');
  s.onPlan('p0000000000a1', 'applied', { done: 3, moved: 3 });
  assert.equal(s.get(org.id).state, 'done');
  assert.equal(s.get(org.id).plans[0].counts.moved, 3);
  s.apply(org.id, 'undo');
  s.onPlan('p0000000000a1', 'undone');
  assert.equal(s.get(org.id).state, 'undone');

  const b = s.create({ folders: ['/v/b'], lenses: ['files'], state: 'ready', extra: { revisions: [{ n: 1, at: 1, by: 'worker' }] } }).org;
  s.apply(b.id, 'approve', { plans: [{ id: 'p0000000000b1', state: 'approved' }, { id: 'p0000000000b2', state: 'approved' }] });
  s.onPlan('p0000000000b1', 'applied');
  assert.equal(s.get(b.id).state, 'applying', 'waits for the second plan');
  s.onPlan('p0000000000b2', 'partial', { skipped: 2 });
  assert.equal(s.get(b.id).state, 'done_with_skips');
  assert.equal(statusLine(s.get(b.id)).text, 'Done · 2 skipped');

  const c = s.create({ folders: ['/v/c'], lenses: ['files'], state: 'ready', extra: { revisions: [{ n: 1, at: 1, by: 'worker' }] } }).org;
  s.apply(c.id, 'approve', { plans: [{ id: 'p0000000000c1', state: 'approved' }] });
  s.onPlan('p0000000000c1', 'refused');
  assert.deepEqual([s.get(c.id).state, s.get(c.id).stage], ['failed', 'apply']);

  // Sort in the old design: the run's organization (clarifying) adopts the approved plan and follows it.
  const d = s.create({ folders: ['/v/d'], lenses: ['photos'], state: 'clarifying', sections: [{ lens: 'photos', folder: '/v/d', source: { kind: 'photos_job', id: 4 }, phase: 'clarifying' }] }).org;
  s.adoptPlanFor('photos_job', 4, 'p0000000000d1', { state: 'approved', created_at: 1 });
  assert.equal(s.get(d.id).state, 'approved');
  s.onPlan('p0000000000d1', 'applied');
  assert.equal(s.get(d.id).state, 'done');
});

test('the API shape: status line and open questions', () => {
  const { s } = store();
  const { org } = s.create({ folders: ['/v/q'], lenses: ['photos'], state: 'clarifying', sections: [{ lens: 'photos', folder: '/v/q', questions: 3 }] });
  const p = publicOrg(org);
  assert.equal(p.status.text, '3 questions');
  assert.equal(p.questions_open, 3);
  assert.equal(p.scope_key, undefined);
});

test('stop after this file: the round waits at Apply (paused), resumes to applying, or undoes', () => {
  let o = blank('applying', { stage: 'apply', progress: { done: 52, total: 100 } });
  const go = (ev, d) => (o = { ...o, ...transition(o, ev, d) });
  assert.equal(go('stopped').state, 'paused');
  assert.equal(o.stage, 'apply', 'it stays at Apply');
  assert.equal(o.previous_state, 'applying');
  const line = statusLine(o);
  assert.equal(line.text, 'Stopped at 52% · resume or undo');
  assert.ok(line.needs_you && line.undo);
  assert.equal(go('resume').state, 'applying');
  go('stopped');
  assert.equal(go('undo').state, 'undoing');
  assert.equal(go('undone').state, 'undone');
  assert.equal(planEvent(['applied', 'stopped']), 'stopped');
  assert.equal(planEvent(['applying', 'stopped']), 'applying');
});
