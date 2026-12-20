"""afs-apply serve: the applier service. It waits on the server's applier stream and applies every
plan approved in the app (applier.mode=auto), one at a time, reporting each result. Plans left in
"applying" by a stop or a crash are resumed (the journal makes runs idempotent).

It also puts a plan back when the admin presses Undo in the app (the same as `afs-apply undo <plan>`,
from this host's journal), and, on a host with Docker, runs the installer container for a download the
admin approved in the app (afs_apply.installs).

    afs-apply serve [--once] [--poll SECONDS]

Runs as a systemd user unit or launchd agent on the host (scripts/install-applier-service.sh), or as
the `applier` container (compose profile applier). Logs one line per plan; never logs file contents.
"""
import argparse
import datetime as dt
import io
import json
import os
import signal
import sys
import threading
import time

from .client import Api, check_approved
from .config import Config
from .engine import apply as _apply, undo as _undo
from .plan import Refused

STOP = threading.Event()
WAKE = threading.Event()
PLAN_STOP = {}   # plan id -> Event: the admin pressed "Stop after this file" (stream event plan.stop, or a progress reply)
PROGRESS_EVERY = 0.5


class Reporter:
    """Progress from the journal, sent to the server at most every PROGRESS_EVERY seconds (and at the end): done of
    total, counts by op, done per destination folder, the latest changes and every skipped one with its reason. The
    server's reply may ask to stop after the current file."""

    def __init__(self, api, plan, stop_event):
        self.api, self.id, self.stop = api, plan['id'], stop_event
        self.total = len(plan.get('ops') or [])
        self.done = 0
        self.counts = {'created': 0, 'moved': 0, 'renamed': 0, 'recycled': 0, 'already': 0, 'skipped': 0, 'errors': 0}
        self.folders = {}
        self.recent = []
        self.skipped = []
        self.started = int(time.time() * 1000)
        self.last = 0.0
        self.broken = False

    def __call__(self, op, status, code=None, reason=None):
        kind = op.get('op', 'move')
        self.done += 1
        if status in ('done', 'already'):
            self.counts[{'mkdir': 'created', 'move': 'moved', 'rename': 'renamed', 'recycle': 'recycled'}.get(kind, 'moved')] += 1
            if status == 'already':
                self.counts['already'] += 1
            if kind != 'mkdir':   # a new folder counts under "Folders created", not as a folder filling up
                key = '#recycle' if kind == 'recycle' else os.path.dirname(op.get('dst') or '')
                self.folders[key] = self.folders.get(key, 0) + 1
        elif status == 'skipped':
            self.counts['skipped'] += 1
        else:
            self.counts['errors'] += 1
        if status in ('skipped', 'error') and len(self.skipped) < 200:
            self.skipped.append({'op': kind, 'src': op.get('src') or op.get('path'), 'code': code or 'error', 'reason': (reason or '')[:300]})
        self.recent.append({'op': kind, 'src': op.get('src') or op.get('path'), 'dst': op.get('dst'), 'status': status, **({'code': code} if code else {})})
        self.recent = self.recent[-8:]
        if time.monotonic() - self.last >= PROGRESS_EVERY:
            self.send()

    def send(self):
        self.last = time.monotonic()
        if self.broken:
            return
        try:
            r = self.api.progress(self.id, {'done': self.done, 'total': self.total, 'counts': self.counts, 'folders': self.folders,
                                            'recent': self.recent, 'skipped': self.skipped[-200:], 'started_at': self.started, 'via': 'service'})
            if (r or {}).get('stop'):
                self.stop.set()
        except Refused as e:
            # Progress is information: a failed report never stops the plan; try again on the next op.
            if e.code in ('no_token',):
                self.broken = True


def log(msg):
    print(f'{dt.datetime.now().isoformat(timespec="seconds")} afs-apply serve: {msg}', flush=True)


def apply_one(cfg, api, plan_id):
    """Apply one approved plan and report it. Returns the status."""
    try:
        plan = api.plan(plan_id)
        check_approved(plan)
    except Refused as e:
        log(f'{plan_id}: not applied: {e}')
        if e.code == 'tampered':
            api.result(plan_id, {'status': 'refused', 'problems': [str(e)], 'counts': {}}, 'service')
        return 'refused'
    if plan.get('_approval', {}).get('via') != 'ui':
        log(f'{plan_id}: approved by {plan["_approval"].get("via")}, not in the app: left for Claude or the owner (afs-apply {plan_id})')
        return 'skipped'
    try:
        blocked = api.preflight(plan_id)
    except Refused as e:
        if e.code == 'http_404':
            blocked = {}   # a server from before the pre-flight existed
        else:
            log(f'{plan_id}: waiting: the pre-flight check failed ({e}); it stays approved and is tried again')
            return 'waiting'
    if blocked:
        log(f'{plan_id}: {len(blocked)} source(s) must not move now (in use or owned by another app); their bundles are skipped')
    api.set_state(plan_id, 'applying', 'service')
    # A stop pressed earlier (or for an earlier run of this plan) is cleared: the server repeats a live one in its first
    # progress reply, which comes with the first change.
    mine = PLAN_STOP.setdefault(plan_id, threading.Event())
    mine.clear()
    report = Reporter(api, plan, mine)
    rename = None
    delay = float(os.environ.get('AFS_TEST_RENAME_DELAY_MS') or 0) / 1000   # tests only: a slow volume
    if delay:
        from .ops import rename_noreplace

        def rename(s, d):
            time.sleep(delay)
            rename_noreplace(s, d)
    try:
        res = _apply(plan, cfg, out=io.StringIO(), stop=lambda: STOP.is_set() or mine.is_set(), rename=rename, blocked=blocked, progress=report)
    except Refused as e:
        log(f'{plan_id}: refused: {e}')
        api.result(plan_id, {'status': 'refused', 'problems': [str(e)] + [r.message for r in getattr(e, 'all', [])[1:20]], 'counts': {}}, 'service')
        return 'refused'
    finally:
        report.send()
        PLAN_STOP.pop(plan_id, None)
    if res.stopped and mine.is_set() and not STOP.is_set():
        # The admin's "Stop after this file": what is done stays (and can be undone); Resume carries on from the journal.
        api.result(plan_id, {**res.as_dict(), 'status': 'stopped', 'where': 'container' if cfg.host_root else 'host'}, 'service')
        c = res.counts
        log(f"{plan_id}: stopped by the admin after {c['done']} changes ({c['already']} already, {c['skipped']} skipped); resume or undo in the app")
        return 'stopped'
    if res.stopped:
        log(f'{plan_id}: stopped part way; it stays "applying" and resumes at the next start')
        return 'stopped'
    # Where it runs, so the thread's undo hint fits (the applier container sets AFS_HOST_ROOT=/host).
    api.result(plan_id, {**res.as_dict(), 'where': 'container' if cfg.host_root else 'host'}, 'service')
    c = res.counts
    log(f"{plan_id}: {res.status}: {c['done']} done (created {c['created']}, moved {c['moved']}, renamed {c['renamed']}, "
        f"recycled {c['recycled']}), {c['already']} already, {c['skipped']} skipped, {c['errors']} errors")
    return res.status


def undo_one(cfg, api, plan_id):
    """Undo a plan the admin asked to undo in the app (an undo request younger than an hour)."""
    try:
        plan = api.plan(plan_id)
    except Refused as e:
        log(f'{plan_id}: undo not done: {e}')
        return 'refused'
    if not (plan.get('_undo') or {}).get('via') == 'ui':
        log(f'{plan_id}: no undo request from the app; left alone')
        return 'skipped'
    if plan.get('_state') not in ('applied', 'partial', 'stopped'):
        log(f'{plan_id}: undo skipped: the plan is {plan.get("_state")}')
        return 'skipped'
    try:
        r = _undo(plan_id, cfg, out=io.StringIO())
    except Refused as e:
        log(f'{plan_id}: undo refused: {e}')
        api.undo_failed(plan_id, str(e))
        return 'refused'
    except OSError as e:
        log(f'{plan_id}: undo failed: {e}')
        api.undo_failed(plan_id, f'{type(e).__name__}: {e}')
        return 'failed'
    api.result(plan_id, {'status': 'undone', 'counts': r['counts'], 'problems': r['problems'], 'refresh': r['refresh'],
                         'moves': r['moves'], 'log_dir': r['log_dir'], 'where': 'container' if cfg.host_root else 'host'}, 'service')
    c = r['counts']
    log(f"{plan_id}: undone: moved back {c['moved_back']}, removed {c['removed_dirs']} empty folder(s), left {c['left']}, gone {c['gone']}")
    return 'undone'


def pending(api):
    r = api.approved()
    return r.get('mode'), [p['id'] for p in r.get('plans') or []], [u['id'] for u in r.get('undos') or []]


def scan_due(last, now, at='04:10'):
    """True when the daily host scan is due: never run yet, or today's time has passed since the last run."""
    try:
        h, m = (int(x) for x in at.split(':'))
    except ValueError:
        h, m = 4, 10
    today = now.replace(hour=h, minute=m, second=0, microsecond=0)
    mark = today if now >= today else today - dt.timedelta(days=1)
    return last is None or last < mark


def host_scan(api, cfg):
    """The read-only host scan (Q28): Docker mounts, native services, localhost ports. Found rows only."""
    from .hostscan import scan, summary
    try:
        rep = scan()
        r = api.report_scan(rep)
        log(f"{summary(rep).splitlines()[0]}; {len(r.get('found') or [])} integration rows found or refreshed (they stay found until the admin confirms them)")
        return True
    except Refused as e:
        log(f'host scan: not reported ({e})')
    except Exception as e:  # a scan problem never stops the applier
        log(f'host scan: failed ({type(e).__name__}: {e})')
    return False


def run(once=False, poll=30.0):
    cfg = Config(log_deprecated=True)
    api = Api(cfg)
    from .settings import values as _values
    sv = _values(log=False)
    scan_daily, scan_at = bool(sv.get('integrations.scan.daily', True)), sv.get('integrations.scan.time') or '04:10'
    last_scan = None
    from . import installs
    runner = installs.Runner(cfg, api, log) if installs.available(cfg) else None
    caps = ('undo',) + (('installs',) if runner else ())
    log(f'started; server {cfg.url}; journal {cfg.state_dir}; writable {", ".join(cfg.policy.writable) or "none"}; '
        f'installs from the app: {"on (docker compose in " + cfg.home + ")" if runner else "off"}')
    backoff = 2.0
    wake = WAKE
    queue = []
    undos = []
    lock = threading.Lock()

    def listen():
        nonlocal backoff
        while not STOP.is_set():
            try:
                with api.stream(caps) as s:
                    backoff = 2.0
                    log('connected to the applier stream')
                    wake.set()
                    for raw in s:
                        if STOP.is_set():
                            return
                        try:
                            ev = json.loads(raw)
                        except ValueError:
                            continue
                        if ev.get('type') == 'plan.approved' and ev.get('id'):
                            with lock:
                                queue.append(ev['id'])
                            wake.set()
                        elif ev.get('type') == 'plan.stop' and ev.get('id'):
                            # Stop after the current file: the running plan checks this between bundles.
                            PLAN_STOP.setdefault(ev['id'], threading.Event()).set()
                        elif ev.get('type') == 'plan.undo' and ev.get('id'):
                            with lock:
                                undos.append(ev['id'])
                            wake.set()
                        elif ev.get('type') in ('install.run', 'install.remove') and runner and isinstance(ev.get('id'), int):
                            # Only what an admin approved in the app: the runner asks the server again before it starts.
                            runner.submit(ev['id'], remove=ev['type'] == 'install.remove')
            except Exception as e:  # a restart of the web app, a timeout: reconnect
                if not STOP.is_set():
                    log(f'stream: {type(e).__name__}; reconnecting in {int(backoff)} s')
                    STOP.wait(backoff)
                    backoff = min(backoff * 2, 30.0)

    if not once:
        threading.Thread(target=listen, daemon=True).start()
    while not STOP.is_set():
        try:
            mode, ids, undo_ids = pending(api)
            with lock:
                ids = list(dict.fromkeys(queue + ids))
                undo_ids = list(dict.fromkeys(undos + undo_ids))
                queue.clear()
                undos.clear()
            if mode == 'agent':
                ids = []   # "Send every change through Claude": Claude runs afs-apply
            for pid in ids:
                if STOP.is_set():
                    break
                apply_one(cfg, api, pid)
            for pid in undo_ids:
                if STOP.is_set():
                    break
                undo_one(cfg, api, pid)
        except Refused as e:
            log(f'server: {e}')
        if scan_daily and not once and scan_due(last_scan, dt.datetime.now(), scan_at):
            last_scan = dt.datetime.now()
            threading.Thread(target=host_scan, args=(api, cfg), daemon=True, name='host-scan').start()
        if once:
            return 0
        wake.wait(poll)
        wake.clear()
    log('stopped')
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog='afs-apply serve', description='Apply plans approved in the app, as they are approved.')
    ap.add_argument('--once', action='store_true', help='apply what is waiting, then exit')
    ap.add_argument('--poll', type=float, default=30.0, help='seconds between checks besides the stream (default 30)')
    args = ap.parse_args(argv)

    def stop(*_):
        # A plan in progress stops after the bundle it is on; its journal resumes it next time.
        STOP.set()
        WAKE.set()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        return run(once=args.once, poll=args.poll)
    except Refused as e:
        log(f'cannot start: {e}')
        return 1
