"""WP4: the shared validator and the hardened applier. One test per refusal, pre-conditions (a file
changed after planning is skipped), the keeper invariant across cards and at run time, units, undo
after a partial run from the journal, version 3 plans, cross-filesystem moves on real tmpfs volumes,
and a fuzz test of random plans that must never recycle the last copy of a duplicate group."""
import hashlib
import io
import json
import os
import random
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
from afs_apply import engine, plan as P  # noqa: E402
from afs_apply.config import Config  # noqa: E402
from afs_apply.validate import validate  # noqa: E402
from afs_apply.volumes import VolumePolicy  # noqa: E402
from fsfixture import run_in_volumes  # noqa: E402

STAMP = '2026-11-21'
PID = 'p0123456789ab'


class Tree:
    """A throwaway tree with two writable volumes (media: .afs-recycle, nas: Synology) and a read-only one."""

    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix='afs-val-')
        self.media = os.path.join(self.tmp, 'media')
        self.nas = os.path.join(self.tmp, 'nas')
        self.ro = os.path.join(self.tmp, 'archive')
        self.state = os.path.join(self.tmp, 'state')
        for d in (self.media, self.nas, self.ro):
            os.makedirs(d)
        env = {'AFS_HOME': self.tmp, 'AFS_WRITABLE_VOLUMES': f'{self.media},{self.nas}', 'AFS_RECYCLE': f'volume,{self.nas}=synology',
               'AFS_VOLUMES': f'{self.media},{self.nas},{self.ro}', 'AFS_STATE_DIR': self.state}
        self.cfg = Config(env)

    def f(self, rel, data=None):
        p = os.path.join(self.tmp, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as fh:
            fh.write(data if data is not None else os.urandom(32) + rel.encode())
        return p

    def plan(self, ops, version=3, **kw):
        p = {'version': version, 'id': PID, 'organizer': 'files', 'title': 't', 'folder': self.media, 'stamp': STAMP, 'ops': ops, **kw}
        return P.normalise(json.loads(json.dumps(p)))

    def rec(self, src):
        return self.cfg.policy.recycle_path(src, STAMP, PID)

    def snapshot(self):
        out = {}
        for root, _, files in os.walk(self.tmp):
            if root.startswith(self.state):
                continue
            for n in files:
                p = os.path.join(root, n)
                with open(p, 'rb') as fh:
                    out[os.path.relpath(p, self.tmp)] = hashlib.sha1(fh.read()).hexdigest()
        return out

    def close(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


class Refusals(unittest.TestCase):
    def setUp(self):
        self.t = Tree()
        t = self.t
        self.a = t.f('media/in/a.txt')
        self.b = t.f('media/in/b.txt')
        self.n = t.f('nas/x/n.txt')
        self.r = t.f('archive/old.txt')

    def tearDown(self):
        self.t.close()

    def codes(self, ops, **kw):
        return {r.code for r in validate(self.t.plan(ops, **kw), self.t.cfg.policy)}

    def test_a_good_plan_passes(self):
        t = self.t
        ops = [{'op': 'mkdir', 'path': f'{t.media}/Docs'}, {'op': 'move', 'src': self.a, 'dst': f'{t.media}/Docs/a.txt'},
               {'op': 'rename', 'src': self.b, 'dst': f'{t.media}/in/b2.txt'}, {'op': 'recycle', 'src': self.n, 'dst': t.rec(self.n)}]
        self.assertEqual(self.codes(ops), set())
        self.assertTrue(t.rec(self.n).startswith(f'{t.nas}/#recycle/agentic-filesystem-{STAMP}-{PID}/'))

    def test_each_refusal(self):
        t, a, b = self.t, self.a, self.b
        cases = {
            'unknown_op': [{'op': 'delete', 'src': a, 'dst': a + '.x'}],
            'bad_path': [{'op': 'move', 'src': a, 'dst': f'{t.media}/in/../a.txt'}],
            'bad_pre': [{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt', 'pre': {'size': 'big'}}],
            'bundle_split': [{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt', 'bundle': 1},
                             {'op': 'move', 'src': b, 'dst': f'{t.media}/b.txt', 'bundle': 2},
                             {'op': 'move', 'src': self.n, 'dst': f'{t.nas}/n.txt', 'bundle': 1}],
            'not_writable': [{'op': 'move', 'src': self.r, 'dst': f'{t.ro}/new.txt'}],
            'into_bin': [{'op': 'move', 'src': a, 'dst': f'{t.media}/.afs-recycle/{STAMP}-{PID}/a.txt'}],
            'into_recycled': [{'op': 'recycle', 'src': f'{t.media}/in', 'dst': t.rec(f'{t.media}/in')},
                              {'op': 'mkdir', 'path': f'{t.media}/in/new'}],
            'volume_root': [{'op': 'move', 'src': t.media, 'dst': f'{t.nas}/media'}],
            'own_subtree': [{'op': 'move', 'src': f'{t.media}/in', 'dst': f'{t.media}/in/deeper/in'}],
            'rename_moves': [{'op': 'rename', 'src': a, 'dst': f'{t.media}/a.txt'}],
            'recycle_target': [{'op': 'recycle', 'src': a, 'dst': f'{t.media}/.afs-recycle/someone-else/a.txt'}],
            'cross_volume': [{'op': 'move', 'src': a, 'dst': f'{t.nas}/a.txt'}],
            'double_target': [{'op': 'move', 'src': a, 'dst': f'{t.media}/Z.txt'}, {'op': 'move', 'src': b, 'dst': f'{t.media}/z.TXT'}],
            'double_source': [{'op': 'move', 'src': a, 'dst': f'{t.media}/1.txt'}, {'op': 'move', 'src': a, 'dst': f'{t.media}/2.txt'}],
            'inside_moved': [{'op': 'move', 'src': f'{t.media}/in', 'dst': f'{t.media}/in2'}, {'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt'}],
            'unit': [{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt'}],
            'keeper': [{'op': 'recycle', 'src': a, 'dst': t.rec(a)}, {'op': 'recycle', 'src': b, 'dst': t.rec(b)}],
            'lost_extension': [{'op': 'move', 'src': a, 'dst': f'{t.media}/Receipts/Medical'}],
        }
        extra = {'unit': {'units': [{'root': f'{t.media}/in', 'type': 'git', 'policy': 'atomic'}]},
                 'keeper': {'invariants': [{'type': 'keeper', 'group': 'g', 'members': [a, b]}]}}
        for code, ops in cases.items():
            with self.subTest(code=code):
                self.assertIn(code, self.codes(ops, **extra.get(code, {})))
        # A version 2 plan's roots narrow the policy, never widen it.
        self.assertIn('roots', self.codes([{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt'}], version=2, roots=['/etc']))
        self.assertIn('outside_roots', self.codes([{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt'}], version=2, roots=[f'{t.media}/elsewhere']))
        self.assertEqual(self.codes([{'op': 'move', 'src': a, 'dst': f'{t.media}/a.txt'}], version=2, roots=[t.media]), set())

    def test_a_destination_is_the_files_full_name(self):
        t, a = self.t, self.a
        # a folder given as the destination would make a file named like the folder: refused; a new name, or only the
        # extension's case changing, is fine; a folder moves to a name without one
        self.assertIn('lost_extension', self.codes([{'op': 'rename', 'src': a, 'dst': f'{t.media}/in/a.pdf'}]))
        self.assertEqual(self.codes([{'op': 'move', 'src': a, 'dst': f'{t.media}/Docs/2024-03-31 Statement - Chase.TXT'}]), set())
        self.assertEqual(self.codes([{'op': 'move', 'src': f'{t.media}/in', 'dst': f'{t.media}/Inbox'}]), set())

    def test_a_unit_moves_only_as_a_whole(self):
        t = self.t
        unit = {'units': [{'root': f'{t.media}/in', 'type': 'git', 'policy': 'atomic'}]}
        self.assertEqual(self.codes([{'op': 'move', 'src': f'{t.media}/in', 'dst': f'{t.media}/Projects/in'}], **unit), set())
        self.assertIn('unit', self.codes([{'op': 'move', 'src': self.n, 'dst': f'{t.media}/in/n.txt'}], **unit) | {'cross_volume'})
        self.assertIn('unit', self.codes([{'op': 'rename', 'src': self.a, 'dst': f'{t.media}/in/A.txt'}], **unit))
        self.assertIn('unit', self.codes([{'op': 'mkdir', 'path': f'{t.media}/in/sub'}], **unit))

    def test_a_keeper_broken_by_two_cards_is_refused(self):
        # Card 1 recycles one copy, card 2 the other: merged, no copy would stay.
        t = self.t
        inv = {'invariants': [{'type': 'keeper', 'group': 'g1', 'members': [self.a, self.b]}]}
        card1 = [{'op': 'recycle', 'src': self.a, 'dst': t.rec(self.a), 'card': 'dups'}]
        card2 = [{'op': 'recycle', 'src': f'{t.media}/in', 'dst': t.rec(f'{t.media}/in'), 'card': 'junk'}]
        self.assertEqual(self.codes(card1, **inv), set())
        self.assertIn('keeper', self.codes(card1 + card2, **inv))
        with self.assertRaises(P.Refused):
            engine.apply(t.plan(card1 + card2, **inv), t.cfg)
        self.assertTrue(os.path.exists(self.a) and os.path.exists(self.b))

    def test_policy_comes_from_the_applier_not_the_plan(self):
        t = self.t
        p = t.plan([{'op': 'move', 'src': self.r, 'dst': f'{t.ro}/elsewhere.txt'}], writable=[t.ro], volumes=[t.ro])
        with self.assertRaises(P.Refused):
            engine.apply(p, t.cfg)
        self.assertTrue(os.path.exists(self.r))


class Runs(unittest.TestCase):
    def setUp(self):
        self.t = Tree()

    def tearDown(self):
        self.t.close()

    def test_a_file_changed_after_planning_is_skipped(self):
        t = self.t
        a, b = t.f('media/in/a.txt', b'one'), t.f('media/in/b.txt', b'two')
        st = os.stat(a)
        ops = [{'op': 'move', 'src': a, 'dst': f'{t.media}/A/a.txt', 'pre': {'size': st.st_size, 'mtime_ms': int(st.st_mtime * 1000)}},
               {'op': 'move', 'src': b, 'dst': f'{t.media}/A/b.txt', 'pre': {'size': 3, 'mtime_ms': int(os.stat(b).st_mtime * 1000)}}]
        with open(b, 'ab') as fh:
            fh.write(b' and more')          # changed after the plan was made
        r = engine.apply(t.plan(ops), t.cfg)
        self.assertEqual(r.counts['done'], 1)
        self.assertEqual(r.counts['skipped'], 1)
        self.assertIn('changed since it was planned', r.problems[0])
        self.assertTrue(os.path.exists(b) and os.path.exists(f'{t.media}/A/a.txt'))
        self.assertEqual(r.status, 'partial')

    def test_runtime_keeper_check(self):
        t = self.t
        a, b = t.f('media/in/a.txt', b'same'), t.f('media/in/b.txt', b'same')
        p = t.plan([{'op': 'recycle', 'src': b, 'dst': t.rec(b)}], invariants=[{'type': 'keeper', 'group': 'g', 'members': [a, b]}])
        os.rename(a, a + '.gone')            # the copy that was to stay disappeared after planning
        r = engine.apply(p, t.cfg)
        self.assertEqual(r.counts['done'], 0)
        self.assertTrue(os.path.exists(b), 'the last copy stays')

    def test_v3_apply_then_undo_from_the_journal(self):
        t = self.t
        a, n = t.f('media/in/a.txt'), t.f('nas/x/n.txt')
        before = t.snapshot()
        p = t.plan([{'op': 'mkdir', 'path': f'{t.media}/New/Deep'}, {'op': 'move', 'src': a, 'dst': f'{t.media}/Docs/a.txt'},
                    {'op': 'recycle', 'src': n, 'dst': t.rec(n)}])
        r = engine.apply(p, t.cfg)
        self.assertEqual(r.status, 'done', r.problems)
        self.assertTrue(os.path.exists(f'{t.nas}/#recycle/agentic-filesystem-{STAMP}-{PID}/x/n.txt'))
        self.assertFalse(os.path.exists(os.path.join(r.log_dir, 'undo.sh')), 'v3 plans undo with afs-apply undo, no shell script')
        self.assertTrue(r.log_dir.startswith(t.state), 'the journal is in AFS_STATE_DIR')
        self.assertEqual(len(r.moves), 2)
        u = engine.undo(PID, t.cfg)
        self.assertEqual(u['counts']['moved_back'], 2)
        self.assertEqual(t.snapshot(), before)
        self.assertFalse(os.path.exists(f'{t.media}/New') or os.path.exists(f'{t.media}/Docs'))
        self.assertEqual(engine.undo(PID, t.cfg)['counts']['moved_back'], 0, 'undo is idempotent')
        r2 = engine.apply(p, t.cfg)
        self.assertEqual(r2.counts['done'], 3, 'after an undo the plan can run again (a folder and two moves)')

    def test_mkdir_plan_counts_and_undo_logs_the_rmdir(self):
        """WAVE-NOTES 1-2: a mkdir counts as created (not moved), and undo logs and counts the folder it removes."""
        import json
        t = self.t
        p = t.plan([{'op': 'mkdir', 'path': f'{t.media}/Made'}])
        r = engine.apply(p, t.cfg)
        self.assertEqual({k: r.counts[k] for k in ('done', 'created', 'moved')}, {'done': 1, 'created': 1, 'moved': 0})
        u = engine.undo(PID, t.cfg)
        self.assertEqual(u['counts']['removed_dirs'], 1)
        self.assertEqual(u['counts']['moved_back'], 0)
        self.assertFalse(os.path.exists(f'{t.media}/Made'))
        with open(os.path.join(u['log_dir'], 'log.jsonl')) as f:
            log = [json.loads(line) for line in f]
        self.assertIn({'op': 'undo-rmdir', 'path': f'{t.media}/Made', 'status': 'done'}, [{k: e[k] for k in ('op', 'path', 'status') if k in e} for e in log])
        self.assertEqual(engine.undo(PID, t.cfg)['counts']['removed_dirs'], 0, 'a second undo removes nothing')
        # A folder that is no longer empty is kept, and said so.
        engine.apply(p, t.cfg)
        t.f('media/Made/new.txt')
        u = engine.undo(PID, t.cfg)
        self.assertEqual((u['counts']['removed_dirs'], u['counts']['dirs_kept']), (0, 1))
        self.assertTrue(os.path.isdir(f'{t.media}/Made'))

    def test_versions_rename_into_a_freed_name(self):
        """WP-F2: the old Report.docx goes to _versions/, then Report final (2).docx takes the name Report.docx. One
        source and one target per op, but the target is free only after the first op: the order matters, the validator
        refuses the other order, the plan applies (also as one bundle and on a resume) and undoes cleanly."""
        t = self.t
        old = t.f('media/in/Report.docx', b'v1' * 900)
        mid = t.f('media/in/Report final.docx', b'v2' * 900)
        new = t.f('media/in/Report final (2).docx', b'v3' * 900)
        v = f'{t.media}/in/_versions'
        good = [{'op': 'mkdir', 'path': v},
                {'op': 'move', 'src': old, 'dst': f'{v}/Report (11 Feb 2024).docx'},
                {'op': 'move', 'src': mid, 'dst': f'{v}/Report (26 Feb 2024).docx'},
                {'op': 'rename', 'src': new, 'dst': old}]
        self.assertEqual(validate(t.plan(good), t.cfg.policy), [])
        bad = [good[0], good[3], good[1], good[2]]
        codes = {r.code for r in validate(t.plan(bad), t.cfg.policy)}
        self.assertIn('freed_later', codes)
        before = t.snapshot()
        r = engine.apply(t.plan(good), t.cfg)
        self.assertEqual((r.status, r.counts['moved'], r.counts['renamed']), ('done', 2, 1), r.problems)
        with open(old, 'rb') as fh:
            self.assertEqual(fh.read(), b'v3' * 900, 'the newest now has the original name')
        self.assertFalse(os.path.exists(new))
        # A re-run (or a resume after a stop) finds everything done: the journal decides, although Report.docx exists again.
        r2 = engine.apply(t.plan(good), t.cfg)
        self.assertEqual((r2.counts['done'], r2.counts['skipped'], r2.counts['already']), (0, 0, 4), r2.problems)
        u = engine.undo(PID, t.cfg)
        self.assertEqual(u['counts']['moved_back'], 3, u['problems'])
        self.assertEqual(t.snapshot(), before, 'undo puts every version back under its own name')
        # The same ops in one bundle: the name freed by the bundle's first op is free for its last.
        bundled = [good[0]] + [dict(o, bundle='report') for o in good[1:]]
        shutil.rmtree(t.state, ignore_errors=True)
        r3 = engine.apply(t.plan(bundled), t.cfg)
        self.assertEqual((r3.status, r3.counts['done']), ('done', 4), r3.problems)
        engine.undo(PID, t.cfg)
        self.assertEqual(t.snapshot(), before)

    def test_worker_orders_ops_that_free_a_name(self):
        """The planner's order_ops puts the op that frees a name before the one that takes it, and its validate_ops
        refuses a plan in the other order."""
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(HERE)), 'worker'))
        from afs_worker import plan as wplan
        a, b, c = '/v/in/Report.docx', '/v/in/Report final.docx', '/v/in/Report final (2).docx'
        ops = [{'op': 'rename', 'src': c, 'dst': a}, {'op': 'move', 'src': a, 'dst': '/v/in/_versions/Report (1 Jan 2024).docx'},
               {'op': 'move', 'src': b, 'dst': '/v/in/_versions/Report (2 Jan 2024).docx'}]
        out = wplan.order_ops(ops)
        self.assertEqual([o['src'] for o in out], [a, c, b])
        with self.assertRaises(wplan.PlanError):
            wplan.validate_ops(ops, ['/v'])
        wplan.validate_ops(out, ['/v'])

    def test_undo_after_a_partial_run(self):
        t = self.t
        files = [t.f(f'media/in/f{i}.txt') for i in range(6)]
        before = t.snapshot()
        ops = [{'op': 'move', 'src': f, 'dst': f'{t.media}/Sorted/{os.path.basename(f)}'} for f in files]
        calls = {'n': 0}

        def flaky(s, d):
            calls['n'] += 1
            if calls['n'] == 4:
                raise KeyboardInterrupt
            os.rename(s, d)
        with self.assertRaises(KeyboardInterrupt):
            engine.apply(t.plan(ops), t.cfg, rename=flaky)
        self.assertEqual(sum(os.path.exists(f) for f in files), 3)
        u = engine.undo(PID, t.cfg)
        self.assertEqual(u['counts']['moved_back'], 3)
        self.assertEqual(t.snapshot(), before)
        # Resuming instead of undoing would also have finished the plan.
        r = engine.apply(t.plan(ops), t.cfg)
        self.assertEqual(r.counts['done'], 6)

    def test_cli_exit_codes_and_validate(self):
        from afs_apply import cli
        t = self.t
        a = t.f('media/in/a.txt')
        fp = os.path.join(t.tmp, 'plan.json')
        with open(fp, 'w') as fh:
            json.dump({'version': 3, 'id': PID, 'organizer': 'files', 'folder': t.media, 'stamp': STAMP,
                       'ops': [{'op': 'move', 'src': a, 'dst': f'{t.nas}/a.txt'}]}, fh)
        old = dict(os.environ)
        os.environ.update({k: v for k, v in t.cfg.env.items() if k.startswith('AFS_')})
        try:
            out = io.StringIO()
            sys_stdout, sys.stdout = sys.stdout, out
            try:
                self.assertEqual(cli.main(['validate', fp]), 1)
                self.assertEqual(cli.main([PID, '--file', fp]), 1, 'refused: across volumes')
            finally:
                sys.stdout = sys_stdout
            self.assertIn('cross_volume', out.getvalue())
        finally:
            os.environ.clear()
            os.environ.update(old)


class Volumes(unittest.TestCase):
    def test_cross_filesystem_moves_on_real_volumes(self):
        r = run_in_volumes(r'''
import io
from afs_apply import engine, plan as P
from afs_apply.config import Config
for p in (os.path.join(A, 'x'), os.path.join(B, 'y')):
    open(p, 'w').write('data')
state = os.path.join(tmp, 'state')
# Two writable volumes: a move between them is refused before anything runs.
cfg = Config({'AFS_HOME': tmp, 'AFS_WRITABLE_VOLUMES': A + ',' + B, 'AFS_RECYCLE': 'volume', 'AFS_STATE_DIR': state})
def plan(ops):
    return P.normalise({'version': 3, 'id': 'p0123456789ab', 'organizer': 'files', 'folder': A, 'stamp': 's'.join(['2026-11-21'][:1]), 'ops': ops})
out = {}
try:
    engine.apply(plan([{'op': 'move', 'src': os.path.join(A, 'x'), 'dst': os.path.join(B, 'x')}]), cfg)
    out['between'] = 'applied'
except P.Refused as e:
    out['between'] = e.code
# One writable volume that spans two filesystems: refused as cross_device, statically.
wide = Config({'AFS_HOME': tmp, 'AFS_WRITABLE_VOLUMES': tmp, 'AFS_RECYCLE': 'volume', 'AFS_STATE_DIR': state})
try:
    engine.apply(plan([{'op': 'move', 'src': os.path.join(A, 'x'), 'dst': os.path.join(B, 'x2')}]), wide)
    out['spanning'] = 'applied'
except P.Refused as e:
    out['spanning'] = e.code
# Recycling stays on the volume: .afs-recycle on A, inside A's filesystem.
r = engine.apply(plan([{'op': 'recycle', 'src': os.path.join(A, 'x'), 'dst': cfg.policy.recycle_path(os.path.join(A, 'x'), '2026-11-21', 'p0123456789ab')}]), cfg)
out['recycled'] = r.counts['done']
out['bin'] = os.path.exists(os.path.join(A, '.afs-recycle', '2026-11-21-p0123456789ab', 'x'))
out['B_untouched'] = os.path.exists(os.path.join(B, 'y'))
print(json.dumps(out))
''')
        self.assertEqual(r['between'], 'cross_volume')
        self.assertEqual(r['spanning'], 'cross_device')
        self.assertEqual(r['recycled'], 1)
        self.assertTrue(r['bin'] and r['B_untouched'])


class Fuzz(unittest.TestCase):
    """Random plans over a tree of duplicate groups: whatever is validated and applied, every group
    keeps at least one member outside the recycle bins (checked by content on disk)."""

    def test_random_plans_never_recycle_the_last_copy(self):
        rng = random.Random(20261121)
        for it in range(400):
            t = Tree()
            try:
                groups = {}
                for g in range(4):
                    data = os.urandom(16)
                    members = [t.f(f'media/{rng.choice(["a", "b", "c/d"])}/g{g}-{k}.bin', data) for k in range(rng.randint(2, 3))]
                    groups[f'g{g}'] = (members, hashlib.sha1(data).hexdigest())
                everything = [m for ms, _ in groups.values() for m in ms]
                folders = sorted({os.path.dirname(m) for m in everything})
                ops = []
                for _ in range(rng.randint(1, 8)):
                    kind = rng.choice(['recycle', 'recycle', 'move', 'rename', 'recycle-dir', 'mkdir'])
                    src = rng.choice(everything)
                    if kind == 'recycle':
                        ops.append({'op': 'recycle', 'src': src, 'dst': t.rec(src)})
                    elif kind == 'recycle-dir':
                        d = rng.choice(folders)
                        ops.append({'op': 'recycle', 'src': d, 'dst': t.rec(d)})
                    elif kind == 'move':
                        ops.append({'op': 'move', 'src': src, 'dst': f'{t.media}/{rng.choice(["x", "y"])}/{os.path.basename(src)}'})
                    elif kind == 'rename':
                        ops.append({'op': 'rename', 'src': src, 'dst': f'{os.path.dirname(src)}/r{rng.randint(0, 3)}.bin'})
                    else:
                        ops.append({'op': 'mkdir', 'path': f'{t.media}/{rng.choice(["x", "a/new"])}'})
                use_inv = rng.random() < 0.8
                inv = [{'type': 'keeper', 'group': g, 'members': ms} for g, (ms, _) in groups.items()] if use_inv else []
                p = t.plan(ops, invariants=inv)
                if rng.random() < 0.3:   # something changes between planning and applying
                    victim = rng.choice(everything)
                    if os.path.exists(victim):
                        os.remove(victim)
                try:
                    engine.apply(p, t.cfg)
                except P.Refused:
                    pass
                if not use_inv:
                    continue
                for g, (_, digest) in groups.items():
                    alive = 0
                    for root, _, files in os.walk(t.media):
                        if '.afs-recycle' in root.split(os.sep):
                            continue
                        for n in files:
                            with open(os.path.join(root, n), 'rb') as fh:
                                alive += hashlib.sha1(fh.read()).hexdigest() == digest
                    self.assertGreaterEqual(alive, 1, f'iteration {it}: group {g} lost every copy outside the bin (ops {ops})')
            finally:
                t.close()


if __name__ == '__main__':
    unittest.main()
