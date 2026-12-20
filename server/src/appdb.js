// app.db: request threads and their messages.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.js';
import { migrate } from './migrate.js';

// 'undone' is the server's own (an applied plan was put back); agents set the other six.
export const STATUSES = ['queued', 'seen', 'working', 'needs_input', 'done', 'failed', 'undone'];
export const OPEN_STATUSES = ['queued', 'seen', 'working', 'needs_input'];

const db = new DatabaseSync(path.join(config.dataDir, 'app.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    unread_for_user INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'claude', 'system')),
    text TEXT NOT NULL,
    selection TEXT NOT NULL DEFAULT '[]',
    action TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, id);
  CREATE INDEX IF NOT EXISTS messages_undelivered ON messages(id) WHERE role = 'user' AND delivered_at IS NULL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  -- Sign-in sessions: only the SHA-256 of the cookie's id is stored.
  CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    persistent INTEGER NOT NULL DEFAULT 0,
    ua TEXT,
    ip TEXT
  );
  -- Notes Claude (or a local model, or the system) attaches to a file or folder.
  CREATE TABLE IF NOT EXISTS annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    thread_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    item_size INTEGER,
    item_mtime INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    dismissed INTEGER NOT NULL DEFAULT 0,
    UNIQUE (path, kind, key)
  );
  CREATE INDEX IF NOT EXISTS annotations_path ON annotations(path);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Plans the server wrote (data/server/plans/<id>.json, immutable): metadata, state and result.
  -- state: proposed | approved | applying | applied | partial | refused | undone
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    organizer TEXT NOT NULL,
    folder TEXT,
    title TEXT,
    version INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'proposed',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    thread_id INTEGER,
    ops INTEGER NOT NULL DEFAULT 0,
    approved_at INTEGER,
    applied_at INTEGER,
    updated_at INTEGER NOT NULL,
    result TEXT,
    origin TEXT,
    route TEXT
  );
  CREATE INDEX IF NOT EXISTS plans_state ON plans(state);
  -- Approvals: made only from a signed-in UI session (with the CSRF token), bound to the plan's sha256.
  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id TEXT NOT NULL REFERENCES plans(id),
    sha256 TEXT NOT NULL,
    user_id TEXT NOT NULL DEFAULT 'admin',
    at INTEGER NOT NULL,
    via TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'all'
  );
  CREATE INDEX IF NOT EXISTS approvals_plan ON approvals(plan_id);
`);
// Later tables and columns (events, consents and installs, leases, users): server/migrations.
migrate(db);
/** The connection, for the modules that keep their own tables (events, leases, tools). */
export const conn = db;

const q = {
  planInsert: db.prepare(`INSERT INTO plans (id, organizer, folder, title, version, sha256, state, created_at, created_by, thread_id, ops, updated_at, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  planGet: db.prepare('SELECT * FROM plans WHERE id = ?'),
  planList: db.prepare('SELECT * FROM plans WHERE state = ? ORDER BY updated_at LIMIT ?'),
  planRecent: db.prepare('SELECT * FROM plans ORDER BY updated_at DESC LIMIT ?'),
  planSetState: db.prepare('UPDATE plans SET state = ?, updated_at = ? WHERE id = ?'),
  planSetThread: db.prepare('UPDATE plans SET thread_id = ?, updated_at = ? WHERE id = ?'),
  planSetRoute: db.prepare('UPDATE plans SET route = ?, updated_at = ? WHERE id = ?'),
  planApproved: db.prepare('UPDATE plans SET state = ?, approved_at = ?, updated_at = ? WHERE id = ?'),
  planResult: db.prepare('UPDATE plans SET state = ?, result = ?, applied_at = ?, updated_at = ? WHERE id = ?'),
  approvalInsert: db.prepare('INSERT INTO approvals (plan_id, sha256, user_id, at, via, scope) VALUES (?, ?, ?, ?, ?, ?) RETURNING *'),
  approvalLatest: db.prepare('SELECT * FROM approvals WHERE plan_id = ? ORDER BY id DESC LIMIT 1'),
  markDeliveredNow: db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ?'),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  delMeta: db.prepare('DELETE FROM meta WHERE key = ?'),
  metaLike: db.prepare('SELECT key, value FROM meta WHERE key LIKE ?'),
  getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
  setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  delSetting: db.prepare('DELETE FROM settings WHERE key = ?'),
  configValues: db.prepare("SELECT key, value FROM settings WHERE key LIKE 'config:%'"),
  createSession: db.prepare(
    'INSERT INTO sessions (id_hash, created_at, expires_at, last_seen, persistent, ua, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ),
  getSession: db.prepare('SELECT * FROM sessions WHERE id_hash = ?'),
  touchSession: db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id_hash = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE id_hash = ?'),
  clearSessions: db.prepare('DELETE FROM sessions'),
  pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  annUpsert: db.prepare(`
    INSERT INTO annotations (path, kind, key, title, body, author, thread_id, created_at, updated_at, item_size, item_mtime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path, kind, key) DO UPDATE SET title = excluded.title, body = excluded.body, author = excluded.author,
      thread_id = coalesce(excluded.thread_id, annotations.thread_id), updated_at = excluded.updated_at,
      item_size = excluded.item_size, item_mtime = excluded.item_mtime, dismissed = 0
    RETURNING *`),
  annById: db.prepare('SELECT * FROM annotations WHERE id = ?'),
  annByKind: db.prepare('SELECT * FROM annotations WHERE kind = ? AND dismissed = 0 ORDER BY updated_at DESC LIMIT ?'),
  annByPath: db.prepare('SELECT * FROM annotations WHERE path = ? ORDER BY pinned DESC, updated_at DESC'),
  annUnder: db.prepare("SELECT * FROM annotations WHERE path = ? OR (path >= ? AND path < ?) ORDER BY path, updated_at DESC LIMIT ?"),
  annForParent: db.prepare(
    "SELECT id, path, kind, key, title, author, thread_id, updated_at, item_size, item_mtime, pinned FROM annotations WHERE dismissed = 0 AND (path = ? OR (path >= ? AND path < ? AND instr(substr(path, ?), '/') = 0)) ORDER BY pinned DESC, updated_at DESC",
  ),
  annDelete: db.prepare('DELETE FROM annotations WHERE id = ? RETURNING path'),
  annDeletePath: db.prepare('DELETE FROM annotations WHERE path = ? RETURNING id'),
  annDeletePathKind: db.prepare('DELETE FROM annotations WHERE path = ? AND kind = ? RETURNING id'),
  annSetPinned: db.prepare('UPDATE annotations SET pinned = ? WHERE id = ? RETURNING *'),
  annSetDismissed: db.prepare('UPDATE annotations SET dismissed = ? WHERE id = ? RETURNING *'),
  updateMessageText: db.prepare('UPDATE messages SET text = ? WHERE id = ? RETURNING *'),
  insertThread: db.prepare(
    'INSERT INTO threads (title, status, created_at, updated_at, unread_for_user, user_id) VALUES (?, ?, ?, ?, 0, ?) RETURNING *',
  ),
  insertMessage: db.prepare(
    'INSERT INTO messages (thread_id, role, text, selection, action, created_at, on_behalf_of) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
  ),
  thread: db.prepare('SELECT * FROM threads WHERE id = ?'),
  messages: db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id'),
  touch: db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?'),
  setStatus: db.prepare('UPDATE threads SET status = ?, updated_at = ? WHERE id = ?'),
  setUnread: db.prepare('UPDATE threads SET unread_for_user = ? WHERE id = ?'),
  del: db.prepare('DELETE FROM threads WHERE id = ?'),
  summaries: db.prepare(`
    SELECT t.*,
      (SELECT count(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
      (SELECT json_object('id', m.id, 'role', m.role, 'text', substr(m.text, 1, 200), 'created_at', m.created_at)
         FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
      (SELECT json_extract(m.action, '$.type') FROM messages m
         WHERE m.thread_id = t.id AND m.action IS NOT NULL ORDER BY m.id DESC LIMIT 1) AS last_action
    FROM threads t WHERE t.user_id = ? ORDER BY t.updated_at DESC LIMIT ?`),
  summary: db.prepare(`
    SELECT t.*,
      (SELECT count(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
      (SELECT json_object('id', m.id, 'role', m.role, 'text', substr(m.text, 1, 200), 'created_at', m.created_at)
         FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
      (SELECT json_extract(m.action, '$.type') FROM messages m
         WHERE m.thread_id = t.id AND m.action IS NOT NULL ORDER BY m.id DESC LIMIT 1) AS last_action
    FROM threads t WHERE t.id = ?`),
  undelivered: db.prepare(
    "SELECT * FROM messages WHERE role = 'user' AND delivered_at IS NULL ORDER BY id",
  ),
  markDelivered: db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL'),
  openActions: db.prepare(`
    SELECT m.thread_id, m.action FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE t.status IN ('queued', 'seen', 'working', 'needs_input') AND t.user_id = ? AND m.action IS NOT NULL
      AND json_extract(m.action, '$.type') IN ('move', 'rename', 'trash', 'apply_plan')`),
  openThreads: db.prepare(`
    SELECT t.*,
      (SELECT count(*) FROM messages m WHERE m.thread_id = t.id AND m.role = 'user' AND m.delivered_at IS NULL) AS undelivered,
      (SELECT max(m.created_at) FROM messages m WHERE m.thread_id = t.id AND m.role = 'user') AS last_user_at
    FROM threads t WHERE t.status IN ('queued', 'seen', 'working') AND t.user_id = ? ORDER BY t.updated_at`),
};

function parseMessage(m) {
  if (!m) return m;
  return { ...m, selection: JSON.parse(m.selection || '[]'), action: m.action ? JSON.parse(m.action) : null };
}

function parseSummary(t) {
  if (!t) return t;
  return { ...t, unread_for_user: !!t.unread_for_user, last_message: t.last_message ? JSON.parse(t.last_message) : null };
}

let depth = 0;
/** Synchronous transaction; nested calls join the outer one. */
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN');
  depth++;
  try {
    const r = fn();
    depth--;
    db.exec('COMMIT');
    return r;
  } catch (e) {
    depth--;
    db.exec('ROLLBACK');
    throw e;
  }
}

export function createThread({ title, role, text, selection, action, user_id = 'admin' }) {
  return tx(() => {
    const now = Date.now();
    const thread = q.insertThread.get(title, 'queued', now, now, user_id);
    const message = q.insertMessage.get(thread.id, role, text, JSON.stringify(selection ?? []), action ? JSON.stringify(action) : null, now, null);
    return { thread: getSummary(thread.id), message: parseMessage(message) };
  });
}

/** on_behalf_of: the user an agent's reply acts for (the thread's owner; ARCHITECTURE §11). */
export function addMessage(threadId, { role, text, selection, action, on_behalf_of = null }) {
  return tx(() => {
    const now = Date.now();
    const message = q.insertMessage.get(threadId, role, text, JSON.stringify(selection ?? []), action ? JSON.stringify(action) : null, now, on_behalf_of);
    q.touch.run(now, threadId);
    return parseMessage(message);
  });
}

export const getThreadRow = (id) => q.thread.get(id);
export const getSummary = (id) => parseSummary(q.summary.get(id));
export const listSummaries = (limit = 200, user = 'admin') => q.summaries.all(user, limit).map(parseSummary);
export const getMessages = (id) => q.messages.all(id).map(parseMessage);
export const setStatus = (id, status) => q.setStatus.run(status, Date.now(), id);
export const setUnread = (id, unread) => q.setUnread.run(unread ? 1 : 0, id);
export const deleteThread = (id) => q.del.run(id).changes > 0;
export const undeliveredMessages = () => q.undelivered.all().map(parseMessage);
export const markDelivered = (id, at = Date.now()) => q.markDelivered.run(at, id).changes > 0;
export const openThreads = (user = 'admin') => q.openThreads.all(user);

/** Paths with an open move/rename/trash request: [{ path, thread_id, type }]. */
export function pendingPaths(user = 'admin') {
  const out = [];
  for (const row of q.openActions.all(user)) {
    const a = JSON.parse(row.action);
    const paths = a.type === 'rename' ? [a.source] : a.type === 'apply_plan' ? [a.folder] : a.sources ?? [];
    for (const p of paths) out.push({ path: p, thread_id: row.thread_id, type: a.type });
  }
  return out;
}

// ------------------------------------------------------------------ meta, settings, sessions

export const getMeta = (k) => q.getMeta.get(k)?.value ?? null;
export const setMeta = (k, v) => q.setMeta.run(k, String(v));
export const delMeta = (k) => q.delMeta.run(k);
/** Meta rows whose key starts with a prefix (undo requests: undo:<plan>). */
export const metaWithPrefix = (prefix) => q.metaLike.all(prefix.replace(/[%_]/g, '') + '%');
export const getSetting = (k, fallback = null) => {
  const r = q.getSetting.get(k);
  if (!r) return fallback;
  try {
    return JSON.parse(r.value);
  } catch {
    return fallback;
  }
};
export const setSetting = (k, v) => q.setSetting.run(k, JSON.stringify(v));
export const deleteSetting = (k) => q.delSetting.run(k);
/** UI values of settings: {key: value} (stored as "config:<key>"). */
export function configValues() {
  const out = {};
  for (const r of q.configValues.all()) {
    try {
      out[r.key.slice('config:'.length)] = JSON.parse(r.value);
    } catch {
      /* skip a broken row */
    }
  }
  return out;
}
export const createSession = (s) => q.createSession.run(s.id_hash, s.created_at, s.expires_at, s.last_seen, s.persistent, s.ua, s.ip);
export const getSession = (h) => q.getSession.get(h) ?? null;
export const touchSession = (h, at, expires) => q.touchSession.run(at, expires, h);
export const deleteSession = (h) => q.deleteSession.run(h);
export const clearSessions = () => Number(q.clearSessions.run().changes);
export const pruneSessions = () => Number(q.pruneSessions.run(Date.now()).changes);

// ------------------------------------------------------------------ plans and approvals

const planOut = (r) => (r ? { ...r, result: r.result ? JSON.parse(r.result) : null } : null);
export const insertPlan = (p) =>
  q.planInsert.run(p.id, p.organizer, p.folder ?? null, p.title ?? null, p.version, p.sha256, p.state ?? 'proposed', p.created_at ?? Date.now(), p.created_by, p.thread_id ?? null, p.ops ?? 0, Date.now(), p.origin ?? null);
export const getPlan = (id) => planOut(q.planGet.get(id));
export const plansInState = (state, limit = 200) => q.planList.all(state, limit).map(planOut);
export const recentPlans = (limit = 100) => q.planRecent.all(limit).map(planOut);
export const setPlanState = (id, state) => q.planSetState.run(state, Date.now(), id);
export const setPlanThread = (id, threadId) => q.planSetThread.run(threadId, Date.now(), id);
/** applier (auto mode) or agent ("Send every change through Claude"): who applies an approved plan. */
export const setPlanRoute = (id, route) => q.planSetRoute.run(route, Date.now(), id);
export function approvePlan(id, sha256, { user_id = 'admin', via = 'ui', scope = 'all', state = 'approved' } = {}) {
  return tx(() => {
    const now = Date.now();
    const a = q.approvalInsert.get(id, sha256, user_id, now, via, scope);
    q.planApproved.run(state, now, now, id);
    return a;
  });
}
export const latestApproval = (id) => q.approvalLatest.get(id) ?? null;
// The applier's live progress per plan (WP-A1) and the "Stop after this file" request.
export function getPlanProgress(id) {
  const r = db.prepare('SELECT data, stop, at FROM plan_progress WHERE plan_id = ?').get(id);
  return r ? { data: JSON.parse(r.data), stop: !!r.stop, at: r.at } : null;
}
export function setPlanProgress(id, data) {
  db.prepare('INSERT INTO plan_progress (plan_id, data, stop, at) VALUES (?, ?, 0, ?) ON CONFLICT(plan_id) DO UPDATE SET data = excluded.data, at = excluded.at')
    .run(id, JSON.stringify(data), Date.now());
}
export function setPlanStop(id, stop) {
  db.prepare('INSERT INTO plan_progress (plan_id, data, stop, at) VALUES (?, ?, ?, ?) ON CONFLICT(plan_id) DO UPDATE SET stop = excluded.stop')
    .run(id, '{}', stop ? 1 : 0, Date.now());
}
export const setPlanResult = (id, state, result) => q.planResult.run(state, JSON.stringify(result ?? null), Date.now(), Date.now(), id);
/** A message that no agent should be offered (the applier handles it): delivered at once. */
export const markDeliveredNow = (id) => q.markDeliveredNow.run(Date.now(), id);

// ------------------------------------------------------------------ annotations

export const ANNOTATION_KINDS = ['summary', 'info', 'stats', 'warning', 'suggestion', 'question', 'note'];
const annOut = (r) => (r ? { ...r, pinned: !!r.pinned, dismissed: !!r.dismissed } : r);

export function upsertAnnotation(a) {
  const now = Date.now();
  return annOut(
    q.annUpsert.get(a.path, a.kind, a.key ?? '', a.title, a.body ?? '', a.author, a.thread_id ?? null, now, now, a.item_size ?? null, a.item_mtime ?? null),
  );
}
export const getAnnotation = (id) => annOut(q.annById.get(id));
/** The newest notes of one kind (Home's "Worth a look": the nightly sweep's suggestions). */
export const annotationsOfKind = (kind, limit = 20) => q.annByKind.all(kind, limit).map(annOut);
export const annotationsAt = (p) => q.annByPath.all(p).map(annOut);
export const annotationsUnder = (p, limit = 5000) => q.annUnder.all(p, p + '/', p + '0', limit).map(annOut);
/** Annotations on a folder and its direct children (not dismissed), without bodies. */
export const annotationsForListing = (dir) => q.annForParent.all(dir, dir + '/', dir + '0', dir.length + 2).map(annOut);
export const deleteAnnotation = (id) => q.annDelete.get(id)?.path ?? null;
export const deleteAnnotationsAt = (p, kind) => (kind ? q.annDeletePathKind.all(p, kind) : q.annDeletePath.all(p)).length;
export const setAnnotationPinned = (id, on) => annOut(q.annSetPinned.get(on ? 1 : 0, id));
export const setAnnotationDismissed = (id, on) => annOut(q.annSetDismissed.get(on ? 1 : 0, id));
export const updateMessageText = (id, text) => parseMessage(q.updateMessageText.get(text, id));
