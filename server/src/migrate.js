// Forward-only SQL migrations for app.db: server/migrations/NNN_name.sql, applied in order inside one
// transaction each, tracked by PRAGMA user_version. down/NNN_name.sql reverts one where it matters
// (tested on a copy; never run automatically).
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATIONS_DIR = process.env.AFS_MIGRATIONS_DIR || new URL('../migrations', import.meta.url).pathname;

export function pending(db, dir = MIGRATIONS_DIR) {
  const v = db.prepare('PRAGMA user_version').get().user_version;
  return fs.readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort().map((f) => ({ n: Number.parseInt(f, 10), f })).filter((m) => m.n > v);
}

export function migrate(db, { dir = MIGRATIONS_DIR, log = console } = {}) {
  const done = [];
  for (const m of pending(db, dir)) {
    db.exec('BEGIN');
    try {
      db.exec(fs.readFileSync(path.join(dir, m.f), 'utf8'));
      db.exec(`PRAGMA user_version = ${m.n}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${m.f} failed: ${e.message}`);
    }
    done.push(m.f);
  }
  if (done.length) log.log(`app.db: applied ${done.join(', ')}`);
  return done;
}

/** Revert the migrations above `to` with their down/ scripts (tests and manual rollback only). */
export function revert(db, to, { dir = MIGRATIONS_DIR } = {}) {
  const v = db.prepare('PRAGMA user_version').get().user_version;
  const files = fs.readdirSync(path.join(dir, 'down')).filter((f) => /^\d{3}_/.test(f)).sort().reverse();
  for (const f of files) {
    const n = Number.parseInt(f, 10);
    if (n > v || n <= to) continue;
    db.exec('BEGIN');
    try {
      db.exec(fs.readFileSync(path.join(dir, 'down', f), 'utf8'));
      db.exec(`PRAGMA user_version = ${n - 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}
