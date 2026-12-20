// WP18: multi-user groundwork. The users migration (004) is reversible on a copy of app.db, keeps
// every row, and defaults user_id to admin; and every query over a user-facing table is scoped by
// user, by its primary key, or listed below as system-wide (a lint over appdb.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, revert } from '../src/migrate.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-mu-'));
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);

test('the users migration is reversible on a copy and keeps every row', () => {
  // A real app.db: the server's own schema and migrations, made by importing appdb in a child process.
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', "await import('./src/appdb.js')"], {
    cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH, DATA_DIR: tmp, AFS_VOLUMES: tmp, AFS_VOLUME_MODE: 'folders' }, stdio: 'ignore',
  });
  const copy = path.join(tmp, 'copy.db');
  fs.copyFileSync(path.join(tmp, 'app.db'), copy);
  const db = new DatabaseSync(copy);
  const LATEST = Math.max(...fs.readdirSync(new URL('../migrations', import.meta.url).pathname).filter((f) => /^\d{3}_/.test(f)).map((f) => Number.parseInt(f, 10)));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST);
  assert.ok(cols(db, 'threads').includes('user_id'));
  assert.ok(cols(db, 'messages').includes('on_behalf_of'));
  assert.ok(tables(db).includes('volume_acl'));
  assert.equal(db.prepare("SELECT role FROM users WHERE id = 'admin'").get().role, 'admin');
  db.prepare("INSERT INTO threads (title, status, created_at, updated_at) VALUES ('t', 'queued', 1, 1)").run();
  const tid = db.prepare('SELECT max(id) AS id FROM threads').get().id;
  db.prepare("INSERT INTO messages (thread_id, role, text, created_at, on_behalf_of) VALUES (?, 'claude', 'hi', 1, 'admin')").run(tid);
  assert.equal(db.prepare('SELECT user_id FROM threads WHERE id = ?').get(tid).user_id, 'admin', 'defaults to admin');
  revert(db, 3);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.ok(!cols(db, 'threads').includes('user_id'));
  assert.ok(!cols(db, 'messages').includes('on_behalf_of'));
  assert.ok(!tables(db).includes('users') && !tables(db).includes('volume_acl'));
  assert.equal(db.prepare('SELECT text FROM messages WHERE thread_id = ?').get(tid).text, 'hi', 'rows survive the revert');
  migrate(db, { log: { log() {} } });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST);
  assert.equal(db.prepare('SELECT user_id FROM threads WHERE id = ?').get(tid).user_id, 'admin');
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Statements over user-facing tables that are system-wide on purpose (the applier, delivery to agents,
// sign-in), keyed by their name in appdb.js's q = {...}.
const SYSTEM_WIDE = {
  planList: 'the applier applies approved plans of every user',
  planRecent: 'plan import and maintenance',
  undelivered: 'delivery to agents covers every user (agents act on behalf of the thread owner)',
  pruneSessions: 'expired sessions of everyone',
  clearSessions: 'sign out everywhere (single admin)',
  annUnder: 'annotations are per path, shared by everyone who may see the path',
  annForParent: 'annotations are per path',
  annByPath: 'annotations are per path',
  annDeletePath: 'annotations are per path',
  annDeletePathKind: 'annotations are per path',
  annByKind: 'annotations are per path (Home lists the nightly sweep\'s suggestions)',
  configValues: 'settings are per instance',
};
const USER_TABLES = /\b(FROM|JOIN|UPDATE|INTO)\s+(threads|messages|plans|approvals|sessions|annotations)\b/i;

test('every query over a user-facing table is scoped by user, by key, or declared system-wide', () => {
  const src = fs.readFileSync(new URL('../src/appdb.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('const q = {'), src.indexOf('\n};', src.indexOf('const q = {')));
  const stmts = [...body.matchAll(/^\s{2}(\w+): db\.prepare\(\s*([`'"])([\s\S]*?)\2,?\s*\)/gm)].map((m) => ({ name: m[1], sql: m[3].replace(/\s+/g, ' ') }));
  assert.ok(stmts.length > 30, `parsed ${stmts.length} statements`);
  const bad = [];
  for (const { name, sql } of stmts) {
    if (!USER_TABLES.test(sql)) continue;
    if (/\buser_id\b/.test(sql)) continue;                                        // scoped by user
    if (/^INSERT\b/i.test(sql.trim())) continue;                                   // a new row (user_id comes from its default or a parameter)
    if (/WHERE\s+(\w+\.)?(id|id_hash|thread_id|plan_id)\s*=\s*\?/i.test(sql)) continue; // by key (the row's owner was checked by the caller)
    if (SYSTEM_WIDE[name]) continue;
    bad.push(`${name}: ${sql.slice(0, 120)}`);
  }
  assert.deepEqual(bad, [], 'unscoped queries');
});
