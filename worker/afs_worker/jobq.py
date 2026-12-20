"""The unified job queue (ARCHITECTURE §5.1): <data>/jobs.db, shared by every worker on this host.

Each job has a type, a JSON spec, a resource class (io, cpu, gpu), a checkpoint and a lease. A
worker claims a queued job atomically (BEGIN IMMEDIATE + UPDATE ... WHERE status = 'queued'), so
two workers never run the same job; it renews the lease every 15 s while the job runs. A job whose
lease ran out (its worker died) is claimable again and resumes from its checkpoint: the job types
below keep their progress in their own tables (photos `jobs`, `summary_jobs`, `org_runs`, the
embedding tables), so a re-run skips what is done. At most one gpu job runs at a time on a host.

Types are registered with @job_type; feature modules enqueue with enqueue().
"""
import json
import os
import socket
import sqlite3
import threading
import time
import traceback
import uuid

from . import config

LEASE_S = 60
HEARTBEAT_S = 15
TYPES = {}
_local = threading.local()
_wake = threading.Event()
OWNER = f'{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:6]}'

SCHEMA = """
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  spec TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | running | paused | cancelled | done | error
  priority INTEGER NOT NULL DEFAULT 0,
  resource TEXT NOT NULL,          -- io | cpu | gpu
  progress TEXT, checkpoint TEXT, result TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT, lease_until INTEGER,
  dedupe TEXT,
  thread_id INTEGER, created_by TEXT NOT NULL DEFAULT 'system', user_id TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_claim ON jobs(status, resource, priority, id);
CREATE INDEX IF NOT EXISTS jobs_dedupe ON jobs(dedupe, status);
-- Singletons: work only one worker on the host may do (the nightly sweep, integration health, the
-- primary that serves the UI). Held by a renewed lease, like a job.
CREATE TABLE IF NOT EXISTS singletons (name TEXT PRIMARY KEY, owner TEXT NOT NULL, until INTEGER NOT NULL);
"""


def path():
    return os.environ.get('AFS_JOBS_DB') or os.path.join(config.DATA_DIR, 'jobs.db')


def conn():
    c = getattr(_local, 'c', None)
    if c is None or getattr(_local, 'path', None) != path():
        c = sqlite3.connect(path(), timeout=30, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute('PRAGMA busy_timeout = 30000')
        _local.c, _local.path = c, path()
    return c


def init():
    os.makedirs(os.path.dirname(path()), exist_ok=True)
    conn().executescript(SCHEMA)


def now_ms():
    return int(time.time() * 1000)


class JobType:
    def __init__(self, name, fn, resource):
        self.name, self.fn, self.resource = name, fn, resource


def job_type(name, resource='cpu'):
    """Register a job body: fn(ctx, spec) -> result (JSON-able) or None. `resource` may be a callable(spec)."""
    def deco(fn):
        TYPES[name] = JobType(name, fn, resource)
        return fn
    return deco


def _row(r):
    if not r:
        return None
    d = dict(r)
    for k in ('spec', 'progress', 'checkpoint', 'result'):
        d[k] = json.loads(d[k]) if d.get(k) else None
    return d


def get(jid):
    return _row(conn().execute('SELECT * FROM jobs WHERE id = ?', (jid,)).fetchone())


def list_jobs(limit=50, types=None):
    q = 'SELECT * FROM jobs'
    args = []
    if types:
        q += f' WHERE type IN ({",".join("?" * len(types))})'
        args = list(types)
    q += ' ORDER BY id DESC LIMIT ?'
    return [_row(r) for r in conn().execute(q, args + [limit])]


def enqueue(type_, spec, *, resource=None, priority=0, dedupe=None, created_by='system', thread_id=None, user_id='admin'):
    """Add a job (or return the live one with the same dedupe key). Returns its id."""
    jt = TYPES.get(type_)
    if resource is None:
        resource = (jt.resource(spec) if callable(jt.resource) else jt.resource) if jt else 'cpu'
    c = conn()
    c.execute('BEGIN IMMEDIATE')
    try:
        if dedupe:
            r = c.execute("SELECT id FROM jobs WHERE dedupe = ? AND status IN ('queued', 'running')", (dedupe,)).fetchone()
            if r:
                c.execute('COMMIT')
                _wake.set()
                return r[0]
        t = now_ms()
        cur = c.execute('INSERT INTO jobs (type, spec, status, priority, resource, dedupe, thread_id, created_by, user_id, created_at, updated_at) '
                        "VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
                        (type_, json.dumps(spec), priority, resource, dedupe, thread_id, created_by, user_id, t, t))
        c.execute('COMMIT')
    except Exception:
        c.execute('ROLLBACK')
        raise
    _wake.set()
    return cur.lastrowid


def claim(owner, resources, types=None):
    """Atomically take the next runnable job for these resource classes (or None)."""
    c = conn()
    t = now_ms()
    c.execute('BEGIN IMMEDIATE')
    try:
        # A gpu job runs only while no other gpu job holds a live lease (one at a time per host).
        gpu_busy = c.execute("SELECT 1 FROM jobs WHERE status = 'running' AND resource = 'gpu' AND lease_until > ?", (t,)).fetchone()
        res = [r for r in resources if not (r == 'gpu' and gpu_busy)]
        if not res:
            c.execute('COMMIT')
            return None
        q = (f"SELECT id FROM jobs WHERE resource IN ({','.join('?' * len(res))}) AND "
             "(status = 'queued' OR (status = 'running' AND lease_until < ?))")
        args = [*res, t]
        known = list(types if types is not None else TYPES)
        if known:
            q += f" AND type IN ({','.join('?' * len(known))})"
            args += known
        q += ' ORDER BY priority DESC, id LIMIT 1'
        r = c.execute(q, args).fetchone()
        if not r:
            c.execute('COMMIT')
            return None
        c.execute("UPDATE jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?, "
                  "error = NULL WHERE id = ?", (owner, t + LEASE_S * 1000, t, r[0]))
        c.execute('COMMIT')
    except Exception:
        c.execute('ROLLBACK')
        raise
    return get(r[0])


def renew(jid, owner):
    """Extend a lease; False when another worker took the job (fenced)."""
    cur = conn().execute("UPDATE jobs SET lease_until = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'",
                         (now_ms() + LEASE_S * 1000, now_ms(), jid, owner))
    return cur.rowcount == 1


def finish(jid, owner, status, result=None, error=None):
    conn().execute('UPDATE jobs SET status = ?, result = ?, error = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? '
                   'WHERE id = ? AND lease_owner = ?', (status, json.dumps(result) if result is not None else None,
                                                        error, now_ms(), jid, owner))


def set_status(jid, status):
    """pause / cancel (the running body sees it through ctx.should_stop) or re-queue."""
    conn().execute('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?', (status, now_ms(), jid))
    _wake.set()


class Context:
    def __init__(self, job, owner):
        self.job = job
        self.id = job['id']
        self.owner = owner
        self.lost = False
        self.checkpoint_data = job.get('checkpoint') or {}

    def progress(self, data):
        conn().execute('UPDATE jobs SET progress = ?, updated_at = ? WHERE id = ?', (json.dumps(data), now_ms(), self.id))

    def checkpoint(self, data):
        self.checkpoint_data = data
        conn().execute('UPDATE jobs SET checkpoint = ?, updated_at = ? WHERE id = ?', (json.dumps(data), now_ms(), self.id))

    def should_stop(self):
        if self.lost:
            return True
        r = conn().execute('SELECT status, lease_owner FROM jobs WHERE id = ?', (self.id,)).fetchone()
        return (not r) or r['status'] in ('paused', 'cancelled') or r['lease_owner'] != self.owner


def run_one(job, owner):
    jt = TYPES.get(job['type'])
    ctx = Context(job, owner)
    stop = threading.Event()

    def beat():
        while not stop.wait(HEARTBEAT_S):
            if not renew(job['id'], owner):
                ctx.lost = True
                return
    hb = threading.Thread(target=beat, daemon=True, name=f'lease-{job["id"]}')
    hb.start()
    try:
        if not jt:
            finish(job['id'], owner, 'error', error=f'unknown job type {job["type"]}')
            return
        result = jt.fn(ctx, job['spec'] or {})
        st = conn().execute('SELECT status FROM jobs WHERE id = ?', (job['id'],)).fetchone()
        final = st[0] if st and st[0] in ('paused', 'cancelled') else 'done'
        if isinstance(result, dict) and result.get('_status') in ('paused', 'cancelled', 'error'):
            final = result.pop('_status')
        finish(job['id'], owner, final, result=result)
    except Exception as e:
        traceback.print_exc()
        finish(job['id'], owner, 'error', error=f'{type(e).__name__}: {e}'[:500])
    finally:
        stop.set()


def _slot(resource_set, owner):
    init()
    while True:
        try:
            job = claim(owner, resource_set)
        except sqlite3.OperationalError:
            job = None
        if not job:
            _wake.wait(3)
            _wake.clear()
            continue
        run_one(job, owner)


def hold(name, owner=None, ttl_s=45):
    """Take or renew the singleton `name`; True while this worker holds it. Another worker takes it over
    once the lease runs out (its holder died)."""
    owner = owner or OWNER
    t = now_ms()
    c = conn()
    try:
        c.execute('BEGIN IMMEDIATE')
        r = c.execute('SELECT owner, until FROM singletons WHERE name = ?', (name,)).fetchone()
        if r is None or r['owner'] == owner or r['until'] < t:
            c.execute('INSERT OR REPLACE INTO singletons (name, owner, until) VALUES (?, ?, ?)', (name, owner, t + ttl_s * 1000))
            c.execute('COMMIT')
            return True
        c.execute('COMMIT')
        return False
    except sqlite3.OperationalError:
        try:
            c.execute('ROLLBACK')
        except sqlite3.OperationalError:
            pass
        return False


def holder(name):
    r = conn().execute('SELECT owner, until FROM singletons WHERE name = ?', (name,)).fetchone()
    return dict(r) if r and r['until'] >= now_ms() else None


def start(resources=None, owner=None):
    """One scheduler thread per resource class this worker runs (AFS_WORKER_RESOURCES)."""
    init()
    owner = owner or OWNER
    resources = resources or list(config.WORKER_RESOURCES)
    for r in resources:
        threading.Thread(target=_slot, args=([r], owner), daemon=True, name=f'jobs-{r}').start()
    return owner
