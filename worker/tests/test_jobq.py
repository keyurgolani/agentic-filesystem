"""The unified job queue (WP10): two worker processes never run the same job, only one gpu job runs
at a time, a job whose worker died (its lease ran out) is resumed by another from its checkpoint,
and the fenced old worker learns it lost the job. Stdlib only."""
import json
import multiprocessing as mp
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
TMP = tempfile.mkdtemp(prefix='afs-jobq-')


def _env(db):
    os.environ['AFS_JOBS_DB'] = db
    os.environ.setdefault('DATA_DIR', TMP)


def _claimer(db, owner, n, out, go=None):
    _env(db)
    from afs_worker import jobq
    jobq.TYPES.setdefault('t.io', jobq.JobType('t.io', lambda c, s: None, 'io'))
    got = []
    misses = 0
    if go is not None:
        go.wait(30)   # both processes start claiming together (one must not finish before the other started)
    while misses < 20:
        j = jobq.claim(owner, ['io'])
        if not j:
            misses += 1
            time.sleep(0.01)
            continue
        got.append(j['id'])
        jobq.finish(j['id'], owner, 'done')
        time.sleep(0.001)   # a job takes a moment: the other worker gets its turn
    out.put((owner, got))


def _slow_worker(db, items_file):
    """Processes items one by one with a checkpoint; is killed half way."""
    _env(db)
    from afs_worker import jobq

    def body(ctx, spec):
        start = (ctx.checkpoint_data or {}).get('next', 0)
        for i in range(start, spec['n']):
            with open(items_file, 'a') as f:
                f.write(f'{i}\n')
            ctx.checkpoint({'next': i + 1})
            time.sleep(0.05)
        return {'ok': True}
    jobq.TYPES['t.cp'] = jobq.JobType('t.cp', body, 'cpu')
    j = jobq.claim('dying', ['cpu'])
    jobq.run_one(j, 'dying')


class JobQueue(unittest.TestCase):
    def setUp(self):
        self.db = os.path.join(TMP, f'jobs-{time.time_ns()}.db')
        _env(self.db)
        from afs_worker import jobq
        self.q = jobq
        jobq.init()
        jobq.TYPES.setdefault('t.io', jobq.JobType('t.io', lambda c, s: None, 'io'))
        jobq.TYPES['t.gpu'] = jobq.JobType('t.gpu', lambda c, s: None, 'gpu')

    def test_two_workers_never_run_the_same_job(self):
        ids = [self.q.enqueue('t.io', {'i': i}) for i in range(200)]
        out = mp.Queue()
        go = mp.Event()
        ps = [mp.Process(target=_claimer, args=(self.db, f'w{k}', 200, out, go)) for k in range(2)]
        for p in ps:
            p.start()
        time.sleep(0.3)
        go.set()
        res = [out.get(timeout=60) for _ in ps]
        for p in ps:
            p.join()
        all_ids = [i for _, got in res for i in got]
        self.assertEqual(sorted(all_ids), sorted(ids), 'every job ran exactly once')
        self.assertEqual(len(all_ids), len(set(all_ids)))
        self.assertTrue(all(got for _, got in res), 'both workers took part')

    def test_one_gpu_job_at_a_time(self):
        a = self.q.enqueue('t.gpu', {})
        b = self.q.enqueue('t.gpu', {})
        j1 = self.q.claim('A', ['gpu'])
        self.assertEqual(j1['id'], a)
        self.assertIsNone(self.q.claim('B', ['gpu']), 'the gpu is taken while A holds a live lease')
        self.q.finish(a, 'A', 'done')
        self.assertEqual(self.q.claim('B', ['gpu'])['id'], b)

    def test_dedupe(self):
        x = self.q.enqueue('t.io', {}, dedupe='k')
        self.assertEqual(self.q.enqueue('t.io', {}, dedupe='k'), x)

    def test_dead_worker_resumes_from_checkpoint_and_is_fenced(self):
        items = os.path.join(TMP, f'items-{time.time_ns()}')
        jid = self.q.enqueue('t.cp', {'n': 30}, resource='cpu')
        p = mp.Process(target=_slow_worker, args=(self.db, items))
        p.start()
        time.sleep(0.6)
        p.kill()   # mid-job: no finish, no lease release
        p.join()
        with open(items) as f:
            first = [int(x) for x in f.read().split()]
        self.assertTrue(0 < len(first) < 30, first)
        row = self.q.get(jid)
        self.assertEqual(row['status'], 'running')
        self.assertIsNone(self.q.claim('B', ['cpu']), 'the lease is still live')
        self.q.conn().execute('UPDATE jobs SET lease_until = ? WHERE id = ?', (self.q.now_ms() - 1, jid))   # the lease ran out
        done = []

        def body(ctx, spec):
            for i in range((ctx.checkpoint_data or {}).get('next', 0), spec['n']):
                done.append(i)
                ctx.checkpoint({'next': i + 1})
            return {'ok': True}
        self.q.TYPES['t.cp'] = self.q.JobType('t.cp', body, 'cpu')
        j = self.q.claim('B', ['cpu'])
        self.assertEqual(j['id'], jid)
        self.assertEqual(j['attempts'], 2)
        self.assertFalse(self.q.renew(jid, 'dying'), 'the old owner is fenced')
        self.q.run_one(j, 'B')
        self.assertEqual(done[0], j['checkpoint']['next'], 'resumed from the checkpoint, not from the start')
        self.assertGreater(done[0], 0)
        self.assertEqual(sorted(set(first) | set(done)), list(range(30)), 'nothing lost')
        self.assertEqual(self.q.get(jid)['status'], 'done')


if __name__ == '__main__':
    unittest.main()
