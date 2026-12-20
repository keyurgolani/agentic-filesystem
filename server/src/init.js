// The init service (compose: runs once before web and worker, as root with only CHOWN, SETUID and
// SETGID, no network). It prepares <data> for the split by owner:
//   data/server/          the web app: app.db, index.db, thumbs/, plans/, volumes.json
//   data/server/secrets/  tokens (0700, files 0600): agent, runner, applier, worker, csrf.key
//   data/worker/          the worker: photos/ (photos.db, thumbnails), jobs.db, and a copy of worker.token
//   data/models/, data/tools/   written only by the installer (after the admin's consent); read-only elsewhere
//   data/runner/          the background runner (profile agent): its Claude config, sessions, spend ledger
// The worker never mounts data/server, so it can't forge approvals or change plans.
// STATE_ROOT (optional; compose mounts AFS_STATE_DIR there): the applier's journal folder. When Docker created it
// as root (a fresh ./state), it is given to uid 1000 with mode 0700; its contents are never read.
//
// A data folder from phase 1 or 2 (everything at the top) is migrated once, by renames only, and
// data/MIGRATED lists every rename (from, to) so it can be undone by hand. Stop web and worker
// before the first run on old data; back data/ up first. Idempotent: later runs only make sure the
// folders and tokens exist.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.DATA_ROOT || '/data';
const UID = Number(process.env.AFS_UID || 1000);
const GID = Number(process.env.AFS_GID || UID);
const S = path.join(ROOT, 'server');
const SEC = path.join(S, 'secrets');
const W = path.join(ROOT, 'worker');
const MARK = path.join(ROOT, 'MIGRATED');
const STATE = process.env.STATE_ROOT || '';
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const log = (...a) => console.log('init:', ...a);

const own = (p) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) fs.lchownSync(p, UID, GID);
};

/**
 * Started as root (compose: only CHOWN, SETUID and SETGID): give uid 1000 what Docker or an old version created
 * as root (the data folder itself on a fresh install), then drop to uid 1000 for everything else, so no step
 * below can override file permissions (no DAC_OVERRIDE, no FOWNER).
 */
function dropRoot() {
  const fix = (p, depth) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.uid !== 0 && st.gid !== 0) return; // already someone else's: not entered (root can't, without DAC_OVERRIDE)
    fs.lchownSync(p, UID, GID);
    if (st.isDirectory() && depth < 8) for (const n of fs.readdirSync(p)) fix(path.join(p, n), depth + 1);
  };
  fix(ROOT, 0);
  if (STATE && exists(STATE) && fs.lstatSync(STATE).uid === 0) {
    // Entries first and the folder last, while root still owns it (no DAC_OVERRIDE or FOWNER after the chown).
    for (const n of fs.readdirSync(STATE)) fix(path.join(STATE, n), 1);
    fs.chmodSync(STATE, 0o700);
    fs.lchownSync(STATE, UID, GID);
    log('gave the applier journal folder to uid ' + UID);
  }
  process.setgroups?.([GID]);
  process.setgid(GID);
  process.setuid(UID);
  log(`ownership fixed; running as uid ${UID}`);
}
function dir(p, mode) {
  if (!fs.existsSync(p)) {
    fs.mkdirSync(p, { mode });
    log('created', path.relative(ROOT, p) + '/');
  }
  fs.chmodSync(p, mode);
  own(p);
}
const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// What moves where (relative to ROOT).
const MOVES = [
  ...['app.db', 'app.db-wal', 'app.db-shm', 'index.db', 'index.db-wal', 'index.db-shm', 'thumbs', 'volumes.json', 'plans'].map((n) => [n, `server/${n}`]),
  ...['agent.token', 'applier.token', 'worker.token'].map((n) => [n, `server/secrets/${n}`]),
  ['photos', 'worker/photos'],
];

function migrate() {
  const todo = MOVES.filter(([from]) => exists(path.join(ROOT, from)));
  if (!todo.length) return null;
  for (const [from, to] of todo)
    if (exists(path.join(ROOT, to))) throw new Error(`both ${from} and ${to} exist; move one aside by hand, then start again`);
  log(`migrating a phase 1/2 data folder: ${todo.length} items, renames only`);
  const moved = [];
  for (const [from, to] of todo) {
    fs.renameSync(path.join(ROOT, from), path.join(ROOT, to));
    moved.push([from, to]);
  }
  const left = fs.readdirSync(ROOT).filter((n) => !['server', 'worker', 'MIGRATED'].includes(n));
  return { moved, left };
}

function token(name) {
  const fp = path.join(SEC, `${name}.token`);
  try {
    fs.writeFileSync(fp, crypto.randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
    log(`created secrets/${name}.token`);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  fs.chmodSync(fp, 0o600);
  own(fp);
  return fs.readFileSync(fp, 'utf8');
}

function main() {
  if (!exists(ROOT)) throw new Error(`${ROOT} is not mounted`);
  if (asRoot) dropRoot();
  own(ROOT);
  dir(S, 0o750);
  dir(SEC, 0o700);
  dir(W, 0o750);
  let result = null;
  if (!exists(MARK)) {
    result = migrate();
    fs.writeFileSync(MARK, JSON.stringify({ version: 1, at: new Date().toISOString(), ...(result ?? { fresh: true }) }, null, 1) + '\n', { mode: 0o640 });
    own(MARK);
    if (result) log(`moved ${result.moved.length} items; data/MIGRATED lists them${result.left.length ? `; left in place: ${result.left.join(', ')}` : ''}`);
  }
  dir(path.join(S, 'plans'), 0o750);
  for (const d of ['models', 'tools']) dir(path.join(ROOT, d), 0o755);
  dir(path.join(ROOT, 'runner'), 0o700);
  for (const n of ['agent', 'runner', 'applier']) token(n);
  // The runner's own copy of its token (it never sees data/server).
  const rt = fs.readFileSync(path.join(SEC, 'runner.token'), 'utf8');
  const rcopy = path.join(ROOT, 'runner', 'runner.token');
  if (!exists(rcopy) || fs.readFileSync(rcopy, 'utf8') !== rt) {
    fs.writeFileSync(rcopy + '.tmp', rt, { mode: 0o600 });
    own(rcopy + '.tmp');
    fs.renameSync(rcopy + '.tmp', rcopy);
  }
  const w = token('worker');
  // The worker's own copy (it never sees data/server).
  const copy = path.join(W, 'worker.token');
  if (!exists(copy) || fs.readFileSync(copy, 'utf8') !== w) {
    fs.writeFileSync(copy + '.tmp', w, { mode: 0o600 });
    own(copy + '.tmp');
    fs.renameSync(copy + '.tmp', copy);
  }
  fs.chmodSync(copy, 0o600);
  // Ownership of what the migration moved in: the top level of each folder only (fast; renames keep owners).
  for (const d of [S, W]) for (const n of fs.readdirSync(d)) if (n !== 'secrets') own(path.join(d, n));
  log('data folders ready');
}

try {
  main();
} catch (e) {
  console.error('init: FAILED:', e.message);
  process.exit(1);
}
