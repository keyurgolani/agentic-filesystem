"""WP-A1: the applier's progress from its journal and "Stop after this file". Every op is reported once (done, already,
skipped with a reason code), the counts match the journal, a stop lands between two files and keeps what is done (the
plan resumes from the journal or undoes cleanly), and the service reports a stop by the admin as a "stopped" result."""
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from afs_apply import engine, plan as P, serve  # noqa: E402
from afs_apply.config import Config  # noqa: E402

STAMP = '2026-11-22'
PID = 'p00aa11bb22cc'


class T:
    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix='afs-prog-')
        self.media = os.path.join(self.tmp, 'media')
        self.state = os.path.join(self.tmp, 'state')
        os.makedirs(self.media)
        self.cfg = Config({'AFS_HOME': self.tmp, 'AFS_WRITABLE_VOLUMES': self.media, 'AFS_VOLUMES': self.media, 'AFS_STATE_DIR': self.state,
                           'AFS_RECYCLE': 'volume'})

    def f(self, rel, data=None):
        p = os.path.join(self.media, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as fh:
            fh.write(data if data is not None else os.urandom(64))
        return p

    def plan(self, ops):
        return P.normalise(json.loads(json.dumps({'version': 3, 'id': PID, 'organizer': 'files', 'title': 't', 'folder': self.media, 'stamp': STAMP, 'ops': ops})))

    def journal(self, log_dir):
        with open(os.path.join(log_dir, 'log.jsonl')) as fh:
            return [json.loads(x) for x in fh]


class ProgressTest(unittest.TestCase):
    def setUp(self):
        self.t = T()
        t = self.t
        self.files = [t.f(f'in/f{i}.txt') for i in range(8)]
        self.gone = t.f('in/gone.txt')
        self.ops = [{'op': 'mkdir', 'path': f'{t.media}/Docs'}] + \
            [{'op': 'move', 'src': f, 'dst': f'{t.media}/Docs/{os.path.basename(f)}'} for f in self.files[:6]] + \
            [{'op': 'recycle', 'src': f, 'dst': t.cfg.policy.recycle_path(f, STAMP, PID)} for f in self.files[6:]] + \
            [{'op': 'move', 'src': self.gone, 'dst': f'{t.media}/Docs/gone.txt'}]

    def tearDown(self):
        shutil.rmtree(self.t.tmp, ignore_errors=True)

    def test_every_op_is_reported_and_matches_the_journal(self):
        os.remove(self.gone)
        seen = []
        r = engine.apply(self.t.plan(self.ops), self.t.cfg, progress=lambda op, st, code=None, reason=None: seen.append((op.get('op'), st, code)))
        self.assertEqual(len(seen), len(self.ops), 'one report per op')
        self.assertEqual(sum(1 for _, st, _ in seen if st == 'done'), r.counts['done'])
        self.assertIn(('move', 'skipped', 'gone'), seen)
        done_in_journal = [e for e in self.t.journal(r.log_dir) if e.get('op') == 'move' and e.get('status') == 'done']
        self.assertEqual(len(done_in_journal), sum(1 for k, st, _ in seen if st == 'done' and k != 'mkdir'))

    def test_stop_after_this_file_then_resume_or_undo(self):
        n = {'done': 0}
        stop = threading.Event()

        def tell(op, st, code=None, reason=None):
            if st == 'done' and op.get('op') == 'move':
                n['done'] += 1
                if n['done'] == 3:
                    stop.set()   # pressed while the third file moves: it finishes, nothing after it starts
        p = self.t.plan(self.ops)
        r = engine.apply(p, self.t.cfg, stop=stop.is_set, progress=tell)
        self.assertTrue(r.stopped)
        self.assertEqual(r.counts['moved'], 3)
        self.assertEqual(sum(os.path.exists(f) for f in self.files[:6]), 3, 'what was done stays done')
        # Resume: the journal carries on; the three done ones count as already.
        seen = []
        r2 = engine.apply(p, self.t.cfg, progress=lambda op, st, code=None, reason=None: seen.append(st))
        self.assertFalse(r2.stopped)
        self.assertEqual((r2.counts['moved'], r2.counts['recycled']), (4, 2), 'the other three files, gone.txt and the two recycled')
        self.assertEqual(seen.count('already'), 4, 'the folder and the three files done before the stop')
        u = engine.undo(PID, self.t.cfg)
        self.assertEqual(u['counts']['moved_back'], 9)
        self.assertTrue(all(os.path.exists(f) for f in self.files))

    def test_undo_after_a_stop(self):
        stop = threading.Event()
        calls = {'n': 0}

        def tell(op, st, code=None, reason=None):
            calls['n'] += 1
            if calls['n'] == 3:
                stop.set()
        r = engine.apply(self.t.plan(self.ops), self.t.cfg, stop=stop.is_set, progress=tell)
        self.assertTrue(r.stopped)
        u = engine.undo(PID, self.t.cfg)
        self.assertEqual(u['counts']['moved_back'], r.counts['moved'] + r.counts['recycled'])
        self.assertTrue(all(os.path.exists(f) for f in self.files))
        self.assertFalse(os.path.exists(f'{self.t.media}/Docs'))


class FakeApi:
    def __init__(self, plan, stop_after=None):
        self.p = plan
        self.stop_after = stop_after
        self.posts, self.results, self.states = [], [], []

    def plan(self, pid):
        return dict(self.p, _approval={'sha256': 'x', 'via': 'ui'}, _sha256='x', _state='approved')

    def preflight(self, pid):
        return {}

    def set_state(self, pid, state, via):
        self.states.append(state)

    def progress(self, pid, body):
        self.posts.append(json.loads(json.dumps(body)))
        return {'stop': self.stop_after is not None and body['counts']['moved'] >= self.stop_after}

    def result(self, pid, result, via):
        self.results.append(result)


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.t = T()
        t = self.t
        self.files = [t.f(f'in/f{i}.txt') for i in range(10)]
        self.ops = [{'op': 'move', 'src': f, 'dst': f'{t.media}/Docs/{os.path.basename(f)}'} for f in self.files]
        self.every = serve.PROGRESS_EVERY
        serve.PROGRESS_EVERY = 0   # report every op in the test

    def tearDown(self):
        serve.PROGRESS_EVERY = self.every
        shutil.rmtree(self.t.tmp, ignore_errors=True)

    def test_progress_posts_and_a_stop_by_the_admin(self):
        api = FakeApi(self.t.plan(self.ops), stop_after=4)
        st = serve.apply_one(self.t.cfg, api, PID)
        self.assertEqual(st, 'stopped')
        self.assertEqual(api.results[-1]['status'], 'stopped')
        moved = api.results[-1]['counts']['moved']
        self.assertGreaterEqual(moved, 4)
        self.assertLess(moved, 10)
        last = api.posts[-1]
        self.assertEqual((last['total'], last['counts']['moved']), (10, moved))
        self.assertEqual(sum(last['folders'].values()), moved)
        self.assertTrue(last['recent'] and last['recent'][-1]['status'] == 'done')
        # Resume (the server sets it back to approved): it finishes from the journal.
        api2 = FakeApi(self.t.plan(self.ops))
        self.assertEqual(serve.apply_one(self.t.cfg, api2, PID), 'done')
        self.assertEqual(api2.results[-1]['counts']['already'], moved)
        self.assertEqual(api2.posts[-1]['done'], 10)

    def test_a_stop_event_from_the_stream(self):
        api = FakeApi(self.t.plan(self.ops))
        real = api.progress

        def progress(pid, body):
            if body['counts']['moved'] == 2:
                serve.PLAN_STOP[PID].set()   # what the listener does on a plan.stop line
            return real(pid, body)
        api.progress = progress
        self.assertEqual(serve.apply_one(self.t.cfg, api, PID), 'stopped')
        self.assertEqual(api.results[-1]['counts']['moved'], 2)
        self.assertNotIn(PID, serve.PLAN_STOP, 'the flag goes with the run')


if __name__ == '__main__':
    unittest.main()
