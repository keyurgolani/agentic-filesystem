"""afs-apply (phase 1: bin/apply-plan) against a throwaway folder tree: apply, re-run, undo, resume, conflicts, refusals.

    python3 -m unittest discover -s bin/tests
Builds real plans with the worker's plan builder (stdlib only), then applies them.
"""
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
STACK = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(STACK, 'worker'))

from afs_worker import plan as planner  # noqa: E402


def load_apply(env):
    os.environ.update(env)
    loader = importlib.machinery.SourceFileLoader('apply_plan_mod', os.path.join(STACK, 'applier', 'bin', 'afs-apply'))
    spec = importlib.util.spec_from_loader('apply_plan_mod', loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def sha1(p):
    with open(p, 'rb') as f:
        return hashlib.sha1(f.read()).hexdigest()


class Env:
    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix='ao-apply-')
        self.nas = os.path.join(self.tmp, 'nas')
        self.media = os.path.join(self.nas, 'media')
        self.homes = os.path.join(self.nas, 'homes')
        self.data = os.path.join(self.tmp, 'data')
        self.ops = os.path.join(self.tmp, 'ops')
        for d in (self.media, self.homes, os.path.join(self.data, 'plans')):
            os.makedirs(d)
        self.folder = os.path.join(self.media, 'inbox')
        self.files = []
        from afs_worker import config
        config.SHARES = [self.media, self.homes]
        config.WRITE_ROOTS = [self.media, self.homes]
        config.RECYCLE = f'xdg,{self.media}=synology,{self.homes}=synology'
        # The policy comes from the applier's settings (phase 3), not from the plan: the two shares are
        # writable Synology shares.
        self.mod = load_apply({'AFS_DATA': self.data, 'AFS_WRITABLE_VOLUMES': f'{self.media},{self.homes}',
                               'AFS_RECYCLE': f'xdg,{self.media}=synology,{self.homes}=synology', 'AFS_OPS_DIR': self.ops})

    def write(self, rel, content=None):
        p = os.path.join(self.folder, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f:
            f.write(content if content is not None else os.urandom(64) + rel.encode())
        d, n = os.path.split(p)
        from afs_worker import paths
        f = {'id': len(self.files) + 1, 'path': p, 'dir': d, 'name': n, 'kind': paths.kind_of(n),
             'size': os.path.getsize(p), 'meta': {}}
        self.files.append(f)
        return f

    def plan(self, photos, options=None, plan_id='pa1b2c3'):
        def list_dir(d):
            try:
                return os.listdir(d)
            except OSError:
                return []
        p = planner.build_plan(plan_id=plan_id, stamp='2026-11-21', folder=self.folder, files=self.files, photos=photos,
                               categories=[{'key': 'food', 'name': 'Food'}, {'key': 'travel', 'name': 'Travel'}],
                               options=options or {}, list_dir=list_dir, roots=[self.media, self.homes])
        p['stamp'] = '2026-11-21'
        p['job_id'] = 1
        p['created_at'] = '2026-11-21T10:00:00'
        with open(os.path.join(self.data, 'plans', plan_id + '.json'), 'w') as f:
            json.dump(p, f)
        return p

    def snapshot(self):
        out = {}
        for root, _, files in os.walk(self.nas):
            for n in files:
                p = os.path.join(root, n)
                out[os.path.relpath(p, self.nas)] = sha1(p)
        return out

    def run(self, plan_id='pa1b2c3', dry=False):
        p = self.mod.load_plan(plan_id)
        return self.mod.apply(p, dry_run=dry, out=io.StringIO())

    def log_dir(self, plan_id='pa1b2c3'):
        return os.path.join(self.ops, f'2026-11-21-agentic-filesystem-photos-{plan_id}')

    def close(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


class ApplyTests(unittest.TestCase):
    def setUp(self):
        self.e = Env()
        e = self.e
        self.h = e.write('IMG_0145.HEIC')
        self.hm = e.write('IMG_0145.MOV')
        self.aae = e.write('IMG_0145.AAE')
        self.j = e.write('sub/DSC_7.jpg')
        self.x = e.write('sub/DSC_7.jpg.xmp')
        self.k = e.write('IMG_9.JPG')
        self.d = e.write('IMG_9 copy.JPG')
        self.photos = {self.h['id']: {'category': 'food'}, self.j['id']: {'category': 'travel'},
                       self.k['id']: {'category': 'travel'}, self.d['id']: {'category': 'travel', 'dup_extra': True}}
        self.before = e.snapshot()

    def tearDown(self):
        self.e.close()

    def moved_snapshot_ok(self, p):
        """Every file is at its planned place with the same content; nothing else changed."""
        after = self.e.snapshot()
        expect = dict(self.before)
        for op in p['ops']:
            rs, rd = os.path.relpath(op['src'], self.e.nas), os.path.relpath(op['dst'], self.e.nas)
            expect[rd] = expect.pop(rs)
        self.assertEqual(after, expect)

    def test_apply_rerun_and_undo(self):
        p = self.e.plan(self.photos)
        counts, problems, refresh, log_dir = self.e.run()
        self.assertEqual({k: counts[k] for k in ('done', 'already', 'skipped', 'errors')}, {'done': len(p['ops']), 'already': 0, 'skipped': 0, 'errors': 0}, problems)
        self.assertEqual(counts['moved'], len(p['ops']), 'photo plans are moves')
        self.moved_snapshot_ok(p)
        self.assertTrue(os.path.exists(os.path.join(self.e.folder, 'Food', 'IMG_0145.MOV')))
        self.assertTrue(os.path.exists(os.path.join(self.e.folder, 'Duplicates', 'IMG_9 copy.JPG')))
        with open(os.path.join(log_dir, 'log.jsonl')) as f:
            log = [json.loads(l) for l in f]
        self.assertEqual(sum(1 for l in log if l['op'] == 'move' and l['status'] == 'done'), len(p['ops']))
        applied = os.path.join(self.e.data, 'plans', 'pa1b2c3.applied.jsonl')
        with open(applied) as f:
            self.assertEqual(len(f.read().splitlines()), len(p['ops']))
        self.assertIn(self.e.folder, refresh)
        # Idempotent: a second run changes nothing.
        counts2, _, _, _ = self.e.run()
        self.assertEqual(counts2['moved'], 0)
        self.assertEqual(counts2['already'], len(p['ops']))
        self.moved_snapshot_ok(p)
        # Undo puts everything back and removes the folders it made.
        r = subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.e.snapshot(), self.before)
        for d in ('Food', 'Travel', 'Duplicates'):
            self.assertFalse(os.path.exists(os.path.join(self.e.folder, d)), d)
        # Undo is idempotent too.
        r = subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], capture_output=True, text=True)
        self.assertEqual(self.e.snapshot(), self.before)

    def test_resume_after_interruption(self):
        p = self.e.plan(self.photos)
        real = self.e.mod.rename_noreplace
        calls = {'n': 0}

        def flaky(s, d):
            calls['n'] += 1
            if calls['n'] == 3:
                raise KeyboardInterrupt
            return real(s, d)
        self.e.mod.rename_noreplace = flaky
        with self.assertRaises(KeyboardInterrupt):
            self.e.run()
        self.e.mod.rename_noreplace = real
        self.assertTrue(os.path.exists(os.path.join(self.e.log_dir(), 'undo.sh')), 'undo.sh is written even after a crash')
        counts, problems, _, _ = self.e.run()
        self.assertEqual(counts['errors'] + counts['skipped'], 0, problems)
        self.assertEqual(counts['done'] + counts['already'], len(p['ops']))
        self.moved_snapshot_ok(p)
        subprocess.run(['sh', os.path.join(self.e.log_dir(), 'undo.sh')], check=True, capture_output=True)
        self.assertEqual(self.e.snapshot(), self.before)

    def test_conflict_appearing_after_planning_skips_the_whole_bundle(self):
        p = self.e.plan(self.photos)
        os.makedirs(os.path.join(self.e.folder, 'Food'))
        with open(os.path.join(self.e.folder, 'Food', 'img_0145.mov'), 'wb') as f:
            f.write(b'someone else')  # case-folded clash with the planned IMG_0145.MOV
        counts, problems, _, _ = self.e.run()
        self.assertEqual(counts['skipped'], 3, problems)
        self.assertTrue(os.path.exists(self.h['path']) and os.path.exists(self.hm['path']) and os.path.exists(self.aae['path']))
        with open(os.path.join(self.e.folder, 'Food', 'img_0145.mov'), 'rb') as f:
            self.assertEqual(f.read(), b'someone else')
        self.assertEqual(counts['done'], len(p['ops']) - 3)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.e.mod.main(['pa1b2c3']), 2, 'skipped moves give exit status 2')

    def test_vanished_source_skips_bundle(self):
        self.e.plan(self.photos)
        os.remove(self.x['path'])
        counts, problems, _, _ = self.e.run()
        self.assertEqual(counts['skipped'], 2)
        self.assertTrue(os.path.exists(self.j['path']), 'the photo stays with its missing sidecar bundle')

    def test_dry_run_changes_nothing(self):
        p = self.e.plan(self.photos)
        counts, _, _, _ = self.e.run(dry=True)
        self.assertEqual(counts['done'], len(p['ops']))
        self.assertEqual(self.e.snapshot(), self.before)
        self.assertFalse(os.path.exists(self.e.ops))

    def test_recycle_layout(self):
        p = self.e.plan(self.photos, options={'duplicates': 'recycle'})
        counts, problems, _, _ = self.e.run()
        self.assertFalse(problems)
        want = os.path.join(self.e.media, '#recycle', 'agentic-filesystem-2026-11-21-pa1b2c3', 'inbox', 'IMG_9 copy.JPG')
        self.assertTrue(os.path.exists(want))
        self.moved_snapshot_ok(p)

    def refuse(self, ops, roots=None):
        p = self.e.plan(self.photos)
        p['ops'] = ops
        if roots:
            p['roots'] = roots
        with open(os.path.join(self.e.data, 'plans', 'pa1b2c3.json'), 'w') as f:
            json.dump(p, f)
        with self.assertRaises(self.e.mod.Refused):
            self.e.run()
        self.assertEqual(self.e.snapshot(), self.before)

    def test_refuses_cross_share(self):
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(self.e.homes, 'x', 'IMG_9.JPG'), 'bundle': 1, 'size': 1}])

    def test_refuses_outside_roots(self):
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(self.e.tmp, 'elsewhere', 'IMG_9.JPG'), 'bundle': 1}])
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(self.e.folder, 'Food', 'IMG_9.JPG'), 'bundle': 1}], roots=['/etc'])
        self.refuse([{'op': 'mkdir', 'path': os.path.join(self.e.tmp, 'elsewhere')}])

    def test_refuses_own_subtree_and_double_targets(self):
        sub = os.path.join(self.e.folder, 'sub')
        self.refuse([{'op': 'move', 'src': sub, 'dst': os.path.join(sub, 'Travel', 'sub'), 'bundle': 1}])
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(self.e.folder, 'Food', 'A.jpg'), 'bundle': 1},
                     {'op': 'move', 'src': self.d['path'], 'dst': os.path.join(self.e.folder, 'food', 'a.JPG'), 'bundle': 2}])

    def test_refuses_relative_segments(self):
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(self.e.folder, '..', 'IMG_9.JPG'), 'bundle': 1}])

    def test_refuses_bad_ops(self):
        rec = os.path.join(self.e.media, '#recycle')
        self.refuse([{'op': 'delete', 'src': self.k['path'], 'dst': self.k['path'] + '.x'}])
        self.refuse([{'op': 'rename', 'src': self.k['path'], 'dst': os.path.join(self.e.folder, 'sub', 'IMG_9.JPG')}])
        self.refuse([{'op': 'recycle', 'src': self.k['path'], 'dst': os.path.join(rec, 'someone-else', 'IMG_9.JPG')}])
        self.refuse([{'op': 'move', 'src': self.k['path'], 'dst': os.path.join(rec, 'agentic-filesystem-2026-11-21-pa1b2c3', 'IMG_9.JPG')}])
        sub = os.path.join(self.e.folder, 'sub')
        self.refuse([{'op': 'move', 'src': sub, 'dst': os.path.join(self.e.folder, 'sub2')},
                     {'op': 'move', 'src': os.path.join(sub, 'DSC_7.jpg'), 'dst': os.path.join(self.e.folder, 'DSC_7.jpg')}])
        self.refuse([{'op': 'move', 'src': self.e.media, 'dst': os.path.join(self.e.media, 'x')}])

    def test_keeper_invariant(self):
        rec = os.path.join(self.e.media, '#recycle', 'agentic-filesystem-2026-11-21-pa1b2c3', 'inbox')
        a, b = self.k['path'], self.d['path']   # two copies
        ops = [{'op': 'recycle', 'src': a, 'dst': os.path.join(rec, 'IMG_9.JPG'), 'group': 'g1'},
               {'op': 'recycle', 'src': b, 'dst': os.path.join(rec, 'IMG_9 copy.JPG'), 'group': 'g1'}]
        p = self.e.plan(self.photos)
        p['ops'], p['keep_groups'] = ops, [{'group': 'g1', 'members': [a, b]}]
        with open(os.path.join(self.e.data, 'plans', 'pa1b2c3.json'), 'w') as f:
            json.dump(p, f)
        with self.assertRaises(self.e.mod.Refused):
            self.e.run()
        # One recycle is fine, but not once the keeper has gone missing on disk.
        p['ops'] = ops[1:]
        with open(os.path.join(self.e.data, 'plans', 'pa1b2c3.json'), 'w') as f:
            json.dump(p, f)
        os.rename(a, a + '.gone')
        counts, problems, _, _ = self.e.run()
        self.assertEqual(counts['done'], 0)
        self.assertTrue(os.path.exists(b), 'the last copy stays')
        self.assertIn('no other copy', problems[0])
        os.rename(a + '.gone', a)
        counts, problems, _, _ = self.e.run()
        self.assertEqual(counts['done'], 1, problems)

    def test_refuses_moves_into_a_recycled_folder(self):
        rec = os.path.join(self.e.media, '#recycle', 'agentic-filesystem-2026-11-21-pa1b2c3', 'inbox')
        sub = os.path.join(self.e.folder, 'sub')
        self.refuse([{'op': 'recycle', 'src': sub, 'dst': os.path.join(rec, 'sub')},
                     {'op': 'move', 'src': self.k['path'], 'dst': os.path.join(sub, 'IMG_9.JPG')}])

    def test_generic_ops_flatten_a_wrapper_and_undo(self):
        # inbox/Backup (1)/Backup/{a,b} -> inbox/Backup/{a,b}; the emptied wrapper goes to #recycle.
        w = os.path.join(self.e.folder, 'Backup (1)')
        os.makedirs(os.path.join(w, 'Backup', 'deep'))
        for n in ('a.txt', 'deep/b.txt'):
            with open(os.path.join(w, 'Backup', n), 'w') as f:
                f.write(n)
        before = self.e.snapshot()
        p = self.e.plan(self.photos)
        rec = os.path.join(self.e.media, '#recycle', 'agentic-filesystem-2026-11-21-pa1b2c3', 'inbox')
        p['organizer'] = 'files'
        p['ops'] = [
            {'op': 'mkdir', 'path': os.path.join(self.e.folder, 'Empty', 'Inside')},
            {'op': 'move', 'src': os.path.join(w, 'Backup'), 'dst': os.path.join(self.e.folder, 'Backup')},
            {'op': 'rename', 'src': self.k['path'], 'dst': os.path.join(self.e.folder, 'IMG_9 renamed.JPG')},
            {'op': 'recycle', 'src': w, 'dst': os.path.join(rec, 'Backup (1)')},
        ]
        with open(os.path.join(self.e.data, 'plans', 'pa1b2c3.json'), 'w') as f:
            json.dump(p, f)
        counts, problems, _, log_dir = self.e.run()
        self.assertEqual(counts, {'done': 4, 'created': 1, 'moved': 1, 'renamed': 1, 'recycled': 1, 'already': 0, 'skipped': 0, 'errors': 0}, problems)
        self.assertTrue(os.path.isfile(os.path.join(self.e.folder, 'Backup', 'deep', 'b.txt')))
        self.assertTrue(os.path.isdir(os.path.join(rec, 'Backup (1)')))
        self.assertFalse(os.path.exists(w))
        counts2, _, _, _ = self.e.run()
        self.assertEqual(counts2['moved'], 0)
        subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], check=True, capture_output=True)
        self.assertEqual(self.e.snapshot(), before)
        self.assertFalse(os.path.exists(os.path.join(self.e.folder, 'Empty')))

    def test_cli_exit_codes(self):
        self.e.plan(self.photos)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.e.mod.main(['pa1b2c3', '--dry-run']), 0)
            self.assertEqual(self.e.mod.main(['pzzzzzz']), 1)
            self.assertEqual(self.e.mod.main(['pa1b2c3']), 0)
            self.assertEqual(self.e.mod.main(['pa1b2c3']), 0)


class OffTheNasTests(unittest.TestCase):
    """A writable place off the NAS (AFS_WRITE_ROOTS): recycle goes to the home's Trash with a .trashinfo."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='ao-vol-')
        self.home = os.path.join(self.tmp, 'home', 'me')
        self.data = os.path.join(self.tmp, 'data')
        os.makedirs(os.path.join(self.home, 'Downloads'))
        os.makedirs(os.path.join(self.data, 'plans'))
        with open(os.path.join(self.home, 'Downloads', 'old.zip'), 'wb') as f:
            f.write(b'zip')
        os.environ['AFS_HOME_ROOTS'] = os.path.join(self.tmp, 'home')
        self.tag = 'agentic-filesystem-2026-11-21-pv1'

    def tearDown(self):
        os.environ.pop('AFS_HOME_ROOTS', None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def load(self, writable):
        return load_apply({'AFS_DATA': self.data, 'AFS_WRITABLE_VOLUMES': ','.join(writable) or '/no-writable-volume',
                           'AFS_RECYCLE': 'xdg', 'AFS_OPS_DIR': os.path.join(self.tmp, 'ops')})

    def plan(self, dst):
        src = os.path.join(self.home, 'Downloads', 'old.zip')
        return {'version': 2, 'id': 'pv1', 'organizer': 'files', 'folder': self.home, 'roots': [self.home], 'stamp': '2026-11-21',
                'ops': [{'op': 'recycle', 'src': src, 'dst': dst}], 'keep_groups': []}

    def test_refused_unless_writable(self):
        mod = self.load([])
        with self.assertRaises(mod.Refused):
            mod.check_plan(self.plan(os.path.join(self.home, '.local/share/Trash/files', self.tag, 'Downloads/old.zip')))

    def test_recycle_to_home_trash_and_undo(self):
        mod = self.load([self.home])
        with self.assertRaises(mod.Refused):   # a recycle elsewhere is refused
            mod.check_plan(self.plan(os.path.join(self.home, 'junk', self.tag, 'old.zip')))
        dst = os.path.join(self.home, '.local/share/Trash/files', self.tag, 'Downloads/old.zip')
        counts, problems, _, log_dir = mod.apply(self.plan(dst), out=io.StringIO())
        self.assertEqual(counts['done'], 1, problems)
        self.assertTrue(os.path.isfile(dst))
        info = os.path.join(self.home, '.local/share/Trash/info', self.tag + '.trashinfo')
        with open(info) as f:
            text = f.read()
        self.assertIn('[Trash Info]', text)
        self.assertIn('Path=' + self.home, text)
        r = subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.isfile(os.path.join(self.home, 'Downloads', 'old.zip')))
        self.assertFalse(os.path.exists(info), 'undo removes the Trash entry')


if __name__ == '__main__':
    unittest.main()
