// The event bus (ARCHITECTURE §5.2). Every change the UI, agents, the applier or the worker care
// about is published once: persisted in app.db.events (7 days or 200k rows) and pushed to the
// listeners (the UI's SSE stream, the agent and applier streams). The UI resumes after a dropped
// connection with Last-Event-ID; agents and tools read envelopes from GET /api/v1/events/log.
//
// Envelope (schemas/event.v1.json): {id, ts, type, v: 1, subject: {kind, id | path}, actor: {kind, id}, data}.
import * as db from './appdb.js';

/** The web UI's SSE event names and the bus types they carry. */
export const UI_TYPES = {
  thread: 'thread.updated', thread_deleted: 'thread.deleted', message: 'message.created', pending: 'thread.pending',
  annotations: 'annotation.changed', refresh: 'index.refresh', reindexed: 'index.reindexed', plans: 'plan.state',
  questions: 'question.changed', photos: 'photos.changed', settings: 'settings.changed', auth: 'auth.changed',
  tools: 'tool.changed', leases: 'lease.changed', jobs: 'job.progress', integrations: 'integration.changed',
  organizations: 'organization.changed', agents: 'agent.backends',
  // snapshots, re-sent on every connect: not persisted
  index: 'index.status', presence: 'agent.presence', org_progress: 'organization.progress',
  // the background agent's per-step events (tool calls, text): live only, not persisted
  agent_step: 'agent.step',
  // a conversation's spend changed (a background run reported it): spend.v1 for the thread
  thread_spend: 'agent.spend',
};
const EPHEMERAL = new Set(['index.status', 'agent.presence', 'organization.progress', 'agent.step']);
const MAX_ROWS = 200_000;
const MAX_AGE_MS = 7 * 86_400_000;
const listeners = new Set();
const c = db.conn;
const q = {
  ins: c.prepare('INSERT INTO events (ts, type, v, ui, subject, actor, data) VALUES (?, ?, 1, ?, ?, ?, ?) RETURNING id'),
  after: c.prepare('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?'),
  afterTypes: c.prepare("SELECT * FROM events WHERE id > ? AND (? = '' OR instr(',' || ? || ',', ',' || type || ',') > 0) ORDER BY id LIMIT ?"),
  last: c.prepare('SELECT max(id) AS id FROM events'),
  pruneAge: c.prepare('DELETE FROM events WHERE ts < ?'),
  pruneRows: c.prepare('DELETE FROM events WHERE id <= (SELECT max(id) FROM events) - ?'),
};

export const lastId = () => q.last.get().id ?? 0;

export function envelope(r) {
  return {
    id: r.id, ts: r.ts, type: r.type, v: r.v, ui: r.ui ?? undefined,
    subject: r.subject ? JSON.parse(r.subject) : null, actor: r.actor ? JSON.parse(r.actor) : null, data: r.data ? JSON.parse(r.data) : null,
  };
}

/** Publish one event. Returns its envelope (id null for snapshot types, which are not stored). */
export function publish(type, data, { ui = null, subject = null, actor = { kind: 'system', id: 'web' } } = {}) {
  const ts = Date.now();
  let id = null;
  if (!EPHEMERAL.has(type)) id = q.ins.get(ts, type, ui, subject ? JSON.stringify(subject) : null, JSON.stringify(actor), JSON.stringify(data ?? null)).id;
  const ev = { id, ts, type, v: 1, ui, subject, actor, data };
  for (const fn of listeners) {
    try {
      fn(ev);
    } catch {
      /* one broken listener must not stop the others */
    }
  }
  return ev;
}

/** The UI's broadcast(event, data): an SSE name, published under its bus type. */
export const fromUi = (name, data, extra = {}) => publish(UI_TYPES[name] ?? `ui.${name}`, data, { ui: name, ...extra });

export function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Stored events after an id (for resume), oldest first. */
export const replay = (afterId, limit = 2000, types = '') => (types ? q.afterTypes.all(afterId, types, types, limit) : q.after.all(afterId, limit)).map(envelope);

export function prune() {
  const a = Number(q.pruneAge.run(Date.now() - MAX_AGE_MS).changes);
  const b = Number(q.pruneRows.run(MAX_ROWS).changes);
  return a + b;
}
setInterval(prune, 3600_000).unref();
