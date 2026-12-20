"""Files organizer: every card type on a throwaway tree, the safety rules, then the combined plan
applied with applier/bin/afs-apply and undone. Stdlib only (runs on the host)."""
import collections
import hashlib
import importlib
import importlib.machinery
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

TMP = tempfile.mkdtemp(prefix='afs-org-')
NAS = os.path.join(TMP, 'nas')
SHARE = os.path.join(NAS, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
os.environ.update({'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'})
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))

from afs_worker import config  # noqa: E402

importlib.reload(config)  # another test module may have imported it with other settings
from afs_worker import db, files_org  # noqa: E402


def use_own_env():
    """unittest discover imports every module before running any: put this module's settings back."""
    os.environ.update({'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'})
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None

STACK = os.path.dirname(os.path.dirname(HERE))
F = 'inbox'


def w(rel, content, mtime=None):
    p = os.path.join(SHARE, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


def snapshot():
    out = collections.Counter()
    for root, _, files in os.walk(NAS):
        for n in files:
            with open(os.path.join(root, n), 'rb') as f:
                out[hashlib.sha1(f.read()).hexdigest()] += 1
    return out


def paths_now():
    out = {}
    for root, _, files in os.walk(NAS):
        for n in files:
            p = os.path.join(root, n)
            with open(p, 'rb') as f:
                out[os.path.relpath(p, NAS)] = hashlib.sha1(f.read()).hexdigest()
    return out


def run_for(folder, dev=False):
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, ?)",
                            (folder, '{"dev": %s}' % ('true' if dev else 'false'))).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid, files_org.ORGANIZER.get(rid, with_ops=True)


class FilesOrganizerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        big = os.urandom(20_000)
        same = [os.urandom(6000) for _ in range(5)]
        # A numbered copy mostly inside its original: 5 shared files, 1 extra, 1 clash.
        for i, c in enumerate(same):
            w(f'{F}/Backup/doc{i}.pdf', c)
            w(f'{F}/Backup (1)/doc{i}.pdf', c)
        w(f'{F}/Backup/notes.txt', b'old notes' * 600)
        w(f'{F}/Backup (1)/notes.txt', b'NEW notes!' * 600)
        w(f'{F}/Backup (1)/extra/x.txt', b'only here' * 600)
        # Wrappers: a Drive download, an X/X chain, __MACOSX.
        w(f'{F}/photos/big.bin', big)
        w(f'{F}/Drive Download Oct 1 2025/big copy.bin', big)
        w(f'{F}/Drive Download Oct 1 2025/new.txt', b'new' * 2000)
        w(f'{F}/Notes/Notes/today.md', b'hello\n' * 900)
        w(f'{F}/__MACOSX/._junk', b'\x00' * 10)
        # Junk and the keep-list.
        w(f'{F}/.DS_Store', b'\x00' * 6000)
        w(f'{F}/photos/._big.bin', b'apple double')
        w(f'{F}/~$report.docx', b'lock')
        os.makedirs(os.path.join(SHARE, F, 'empty', 'deeper'))
        os.makedirs(os.path.join(SHARE, F, 'New Folder'))  # empty: an empty folder, not a wrapper
        w(f'{F}/kept-empty/.gitkeep', b'')
        # Units: a project (with a rebuildable node_modules), a git repo, an album, a TV season.
        w(f'{F}/Old Backup/site/package.json', b'{"name": "site"}')
        w(f'{F}/Old Backup/site/package-lock.json', b'{}')
        w(f'{F}/Old Backup/site/node_modules/left-pad/index.js', b'module.exports = 1;\n' * 300)
        w(f'{F}/Old Backup/site/README copy.md', b'x' * 5000)
        w(f'{F}/Old Backup/site/README.md', b'x' * 5000)            # identical, but inside a unit
        w(f'{F}/repo/.git/HEAD', b'ref: refs/heads/main\n')
        w(f'{F}/repo/a.py', big)                                      # identical to photos/big.bin, but in a unit
        for i in range(3):
            w(f'{F}/Album/{i:02d} Track.mp3', os.urandom(5000))
        w(f'{F}/Show/Season 01/.DS_Store', b'\x00' * 10)
        # Versions: a base without a suffix plus versions, all different.
        w(f'{F}/report.docx', b'v3' * 3000, mtime=1600000200)
        w(f'{F}/report v1.docx', b'v1' * 3000, mtime=1600000000)
        w(f'{F}/report (1).docx', b'v0' * 3000, mtime=1590000000)
        # Loose files, one going to an existing folder.
        os.makedirs(os.path.join(SHARE, F, 'Screenshots'))
        w(f'{F}/Screenshot 2025-08-20 at 9.23.25 PM.png', b'png' * 3000, mtime=1500000000)
        for i in range(5):
            w(f'{F}/doc{i}.pdf', b'pdf %d' % i * 900, mtime=1500000000 + 86400 * 40 * i)
            w(f'{F}/img{i}.jpg', b'jpg %d' % i * 900, mtime=1600000000 + 86400 * 40 * i)
        # An archive next to its extracted folder.
        for n in ('a.txt', 'b/c.txt'):
            w(f'{F}/Archive2/{n}', f'content of {n}' * 50)
        with zipfile.ZipFile(os.path.join(SHARE, F, 'Archive2.zip'), 'w') as z:
            z.writestr('Archive2/a.txt', 'content of a.txt' * 50)
            z.writestr('Archive2/b/c.txt', 'content of b/c.txt' * 50)
        cls.root = os.path.join(SHARE, F)
        use_own_env()
        db.init()
        files_org.init()
        cls.rid, cls.res = run_for(cls.root)
        cls.cards = {c['type']: c for c in cls.res['result']['cards']}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TMP, ignore_errors=True)

    def srcs(self, t, op=None):
        return {os.path.relpath(o['src'], self.root) for o in self.cards[t]['ops'] if 'src' in o and (op is None or o['op'] == op)}

    def test_cards_found_and_none_preaccepted(self):
        self.assertEqual(set(self.cards), {'duplicates', 'contained', 'archive', 'wrappers', 'junk', 'empty', 'versions', 'loose'})
        self.assertFalse(any(c['state'] == 'accepted' for c in self.res['result']['cards']))

    def test_units_are_detected_and_never_entered(self):
        units = {os.path.relpath(u['path'], self.root): u['kind'] for u in self.res['result']['units']}
        self.assertEqual(units['Old Backup/site'], 'project')
        self.assertEqual(units['repo'], 'git repo')
        self.assertEqual(units['Album'], 'album')
        self.assertEqual(units['Show/Season 01'], 'TV season')
        touched = {o.get('src', o.get('path')) for c in self.res['result']['cards'] for o in c['ops']}
        for u in ('Old Backup/site', 'repo', 'Album', 'Show/Season 01'):
            self.assertFalse(any(x and files_org.paths.is_within(x, os.path.join(self.root, u)) for x in touched), u)

    def test_duplicates_staged_hashing_and_keeper(self):
        self.assertEqual(self.srcs('duplicates'), {'Drive Download Oct 1 2025/big copy.bin'})
        kg = self.cards['duplicates']['keep_groups'][0]
        self.assertEqual(os.path.relpath(kg['keep'], self.root), 'photos/big.bin')
        self.assertIn('Recycle Bin is emptied', self.cards['duplicates']['why'])

    def test_contained_numbered_copy(self):
        item = self.cards['contained']['items'][0]
        self.assertEqual(os.path.relpath(item['folder'], self.root), 'Backup (1)')
        self.assertEqual(item['pct'], round(5 / 7 * 100, 1))
        moves = {os.path.relpath(o['src'], self.root): os.path.relpath(o['dst'], self.root) for o in self.cards['contained']['ops'] if o['op'] == 'move'}
        self.assertEqual(moves['Backup (1)/extra/x.txt'], 'Backup/extra/x.txt')
        self.assertEqual(moves['Backup (1)/notes.txt'], 'Backup/notes (2).txt')
        self.assertIn('Backup (1)', self.srcs('contained', 'recycle'))

    def test_archive_and_its_extracted_folder(self):
        self.assertEqual(self.srcs('archive'), {'Archive2.zip'}, 'keeps the folder by default; compared without extracting')

    def test_wrappers(self):
        ops = {(o['op'], os.path.relpath(o['src'], self.root)): o for o in self.cards['wrappers']['ops']}
        self.assertEqual(os.path.relpath(ops[('move', 'Notes/Notes/today.md')]['dst'], self.root), 'Notes/today.md')
        self.assertIn(('recycle', '__MACOSX'), ops)
        self.assertIn(('move', 'Drive Download Oct 1 2025/new.txt'), ops)
        self.assertNotIn('Backup (1)', {f for _, f in ops}, 'the contained card handles it')
        self.assertNotIn(('recycle', 'New Folder'), ops, 'an empty New Folder is an empty folder, not a wrapper')

    def test_junk_keep_list_and_empties(self):
        self.assertEqual(self.srcs('junk'), {'.DS_Store', 'photos/._big.bin', '~$report.docx'})
        self.assertEqual(self.srcs('empty'), {'empty', 'New Folder'}, 'not kept-empty (.gitkeep), not units, outermost only')

    def test_versions_keep_everything(self):
        v = self.cards['versions']
        moved = {os.path.basename(o['src']): os.path.relpath(o['dst'], self.root) for o in v['ops'] if o['op'] == 'move'}
        self.assertEqual(moved, {'report v1.docx': '_versions/report v1.docx', 'report (1).docx': '_versions/report (1).docx'})
        self.assertFalse(any(o['op'] == 'recycle' for o in v['ops']), 'never recycles')

    def test_loose_existing_folder_first(self):
        moves = {os.path.basename(o['src']): os.path.relpath(o['dst'], self.root) for o in self.cards['loose']['ops'] if o['op'] == 'move'}
        self.assertEqual(moves['Screenshot 2025-08-20 at 9.23.25 PM.png'], 'Screenshots/Screenshot 2025-08-20 at 9.23.25 PM.png')
        self.assertEqual(moves['doc0.pdf'], 'Documents/doc0.pdf')
        self.assertTrue(self.cards['loose']['trustworthy_dates'])

    def test_copy_dates_disable_year_grouping(self):
        for i in range(10):   # mixed types, all copied on one day
            w(f'copied/f{i}.{"txt" if i % 2 else "jpg"}', b'x%d' % i * 100, mtime=1700000000 + i)
        _, res = run_for(os.path.join(SHARE, 'copied'))
        lc = next(c for c in res['result']['cards'] if c['type'] == 'loose')
        self.assertFalse(lc['trustworthy_dates'])
        self.assertEqual(lc['choices']['disabled'], ['year'])

    def test_devjunk_only_when_asked_and_with_a_lockfile(self):
        self.assertNotIn('devjunk', self.cards)
        _, res = run_for(self.root, dev=True)
        dj = next(c for c in res['result']['cards'] if c['type'] == 'devjunk')
        self.assertEqual({os.path.relpath(o['src'], self.root) for o in dj['ops']}, {'Old Backup/site/node_modules'})

    def test_syncthing_warning(self):
        w('synced/.stfolder/x', b'')
        for i in range(3):
            w(f'synced/sub/a{i}.txt', b'z' * 5000)
        _, res = run_for(os.path.join(SHARE, 'synced', 'sub'))
        self.assertEqual(res['result']['syncthing'], [os.path.join(SHARE, 'synced')])

    def test_dismissals_stick(self):
        rid, res = run_for(self.root)
        junk = next(c for c in res['result']['cards'] if c['type'] == 'junk')
        files_org.ORGANIZER.set_card(rid, junk['id'], state='dismissed')
        _, res2 = run_for(self.root)
        self.assertEqual(next(c for c in res2['result']['cards'] if c['type'] == 'junk')['state'], 'dismissed', 'the same card stays dismissed')
        w(f'{F}/more/.DS_Store', b'\x00' * 7000)   # 3 of 4 members overlap: Jaccard 0.75
        _, res3 = run_for(self.root)
        self.assertEqual(next(c for c in res3['result']['cards'] if c['type'] == 'junk')['state'], 'open')
        os.remove(os.path.join(SHARE, F, 'more', '.DS_Store'))
        os.rmdir(os.path.join(SHARE, F, 'more'))
        rid4, res4 = run_for(self.root)
        j4 = next(c for c in res4['result']['cards'] if c['type'] == 'junk')
        files_org.ORGANIZER.set_card(rid4, j4['id'], state='open')
        _, res5 = run_for(self.root)
        self.assertEqual(next(c for c in res5['result']['cards'] if c['type'] == 'junk')['state'], 'open', 'restoring forgets the dismissal')

    def test_keeper_invariant_when_cards_collide(self):
        ops = [{'op': 'recycle', 'src': '/s/a', 'dst': '/s/#recycle/x/a', 'group': 'g'},
               {'op': 'recycle', 'src': '/s/b', 'dst': '/s/#recycle/x/b', 'group': 'g'}]
        kept = files_org.enforce_keepers(ops, [{'group': 'g', 'keep': '/s/a', 'members': ['/s/a', '/s/b']}])
        self.assertEqual([o['src'] for o in kept], ['/s/b'])
        folder = [{'op': 'recycle', 'src': '/s/A', 'dst': '/s/#recycle/x/A', 'group': 'd'}]
        self.assertEqual(files_org.enforce_keepers(folder, [{'group': 'd', 'keep': '/s/A/f', 'members': ['/s/A/f']}]), [])

    @unittest.skipUnless(os.path.exists(os.path.join(STACK, 'applier', 'bin', 'afs-apply')), 'needs the repo (applier/bin/afs-apply); run on the host')
    def test_combined_plan_applies_and_undoes(self):
        rid, res = run_for(self.root)
        for c in res['result']['cards']:
            files_org.ORGANIZER.set_card(rid, c['id'], state='accepted')
        preview = files_org.ORGANIZER.build_plan(rid, commit=True)
        # The server stores the draft the worker returns (data/plans in this pre-split layout).
        os.makedirs(os.path.join(DATA, 'plans'), exist_ok=True)
        with open(os.path.join(DATA, 'plans', preview['id'] + '.json'), 'w') as f:
            import json
            json.dump(preview.pop('_draft'), f)
        os.environ.update({'AFS_DATA': DATA, 'AFS_OPS_DIR': os.path.join(TMP, 'ops')})
        loader = importlib.machinery.SourceFileLoader('applyplan', os.path.join(STACK, 'applier', 'bin', 'afs-apply'))
        spec = importlib.util.spec_from_loader('applyplan', loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        p = mod.load_plan(preview['id'])
        self.assertTrue(p['keep_groups'])
        before, before_paths = snapshot(), paths_now()
        counts, problems, _, log_dir = mod.apply(p, out=io.StringIO())
        undone = []
        # Later tests reuse the tree: undo even when an assertion below fails.
        self.addCleanup(lambda: undone or subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], capture_output=True))
        self.assertEqual(counts['errors'] + counts['skipped'], 0, problems)
        self.assertEqual(snapshot(), before, 'every file still exists somewhere, byte for byte')
        for rel in ('Backup/notes (2).txt', 'Backup/extra/x.txt', 'Notes/today.md', 'Archive2/a.txt', 'photos/big.bin',
                    'Old Backup/site/README copy.md', 'repo/a.py', '_versions/report v1.docx', 'Documents/report.docx'):
            self.assertTrue(os.path.isfile(os.path.join(self.root, rel)), rel)
        self.assertFalse(os.path.exists(os.path.join(self.root, 'Backup (1)')))
        r = subprocess.run(['sh', os.path.join(log_dir, 'undo.sh')], capture_output=True, text=True)
        undone.append(True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(paths_now(), before_paths, 'undo restores every path')


    def test_scan_matches_a_plain_walk(self):
        """The scandir walk sees the same files and folders as os.walk (links are never entered)."""
        os.symlink(os.path.join(self.root, 'photos'), os.path.join(self.root, 'link-to-photos'))
        os.symlink(os.path.join(self.root, 'photos', 'big.bin'), os.path.join(self.root, 'link-to-big'))
        self.addCleanup(lambda: [os.unlink(os.path.join(self.root, n)) for n in ('link-to-photos', 'link-to-big')])
        t = files_org.Tree(self.root, owned=files_org.units.IntegrationUnitSource({}))
        t.scan()
        inside = lambda p: any(files_org.paths.is_within(p, u) for u in t.units) or any(files_org.paths.is_within(p, x) for x in t.skipped)
        want = set()
        for root, dirs, names in os.walk(self.root):
            dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d)) and not inside(os.path.join(root, d))]
            want |= {os.path.join(root, n) for n in names if os.path.isfile(os.path.join(root, n)) and not os.path.islink(os.path.join(root, n))}
        self.assertEqual({f['path'] for f in t.files}, want)
        self.assertNotIn(os.path.join(self.root, 'link-to-photos'), t.dirs)
        self.assertIn('link-to-big', t.dirs[self.root]['names'], 'a link to a file is still a name in its folder')
        self.assertNotIn('link-to-photos', t.dirs[self.root]['names'])
        self.assertEqual(t.units[os.path.join(self.root, 'repo')], 'git repo')

    def test_a_rerun_reads_no_file_it_already_compared(self):
        """Block and full hashes are cached on path + size + mtime: unreadable files still group from the cache."""
        dup = [w(f'cache-test/a{i}.bin', b'same bytes ' * 1000) for i in range(3)]
        other = w('cache-test/b.bin', b'other byte ' * 1000)
        files = [{'path': p, 'dir': os.path.dirname(p), 'name': os.path.basename(p), 'size': os.path.getsize(p), 'mtime': os.path.getmtime(p)}
                 for p in dup + [other]]
        budget = {'left': 10 ** 9, 'used': 0}
        seen = []
        g1, _ = files_org.exact_groups([dict(f) for f in files], budget, progress=lambda d, t, b: seen.append((d, t)))
        self.assertEqual([sorted(f['path'] for f in g) for g in g1], [sorted(dup)])
        self.assertEqual(seen[-1], (4, 4), 'hashing reports done of total')
        for p in dup + [other]:
            os.chmod(p, 0)
        self.addCleanup(lambda: [os.chmod(p, 0o644) for p in dup + [other]])
        if os.geteuid() == 0:
            self.skipTest('root reads unreadable files')
        g2, unhashed = files_org.exact_groups([dict(f) for f in files], {'left': 10 ** 9, 'used': 0})
        self.assertEqual([sorted(f['path'] for f in g) for g in g2], [sorted(dup)])
        self.assertEqual(unhashed, 0)

    def test_progress_reports_each_stage(self):
        phases = []
        org = files_org.ORGANIZER
        real = org._progress

        def spy(rid, phase, **kw):
            phases.append((phase, kw))
            return real(rid, phase, **kw)
        org._progress = spy
        try:
            rid, res = run_for(self.root)
        finally:
            org._progress = real
        names = [p for p, _ in phases]
        for stage in ('scanning', 'hashing', 'suggestions'):
            self.assertIn(stage, names)
        self.assertLess(names.index('scanning'), names.index('hashing'))
        self.assertLess(names.index('hashing'), len(names) - 1 - names[::-1].index('suggestions'), 'suggestions are built after the comparing')
        last_scan = [kw for p, kw in phases if p == 'scanning'][-1]
        self.assertEqual(last_scan['files'], res['result']['stats']['files'])
        self.assertGreaterEqual(last_scan['units'], 4)
        hashing = [kw for p, kw in phases if p == 'hashing'][-1]
        self.assertEqual(hashing['done'], hashing['total'])
        self.assertEqual(res['status'], 'done')
        self.assertIsNone(res['progress'], 'a finished run has no progress left')

    def test_an_answer_requeues_the_run_as_a_job(self):
        """A re-queued run gets its unified job (it stayed "queued" for ever before)."""
        from afs_worker import jobq
        os.environ['AFS_JOBS_DB'] = os.path.join(TMP, 'jobs.db')
        jobq.init()
        rid, _ = run_for(self.root)
        db.conn().execute("UPDATE org_runs SET updated_at = ? WHERE id = ?", (db.now_ms(), rid))
        files_org._replan({'organizer': 'files', 'run_id': rid}, {'replan': True})
        self.assertEqual(db.conn().execute('SELECT status FROM org_runs WHERE id = ?', (rid,)).fetchone()[0], 'queued')
        jobs = [j for j in jobq.list_jobs(types=['files.analyze']) if j['spec'] == {'run_id': rid}]
        self.assertEqual([j['status'] for j in jobs], ['queued'])
        # A run left queued without a job (a worker that was not the primary at start) gets one, once.
        stuck = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at) VALUES (?, 'queued', 0, 0)", (self.root,)).lastrowid
        self.addCleanup(lambda: db.conn().execute('DELETE FROM org_runs WHERE id = ?', (stuck,)))
        self.assertIn(stuck, files_org.ORGANIZER.enqueue_waiting())
        files_org.ORGANIZER.enqueue_waiting()
        self.assertEqual(len([j for j in jobq.list_jobs(types=['files.analyze']) if j['spec'] == {'run_id': stuck}]), 1, 'deduplicated')


    def test_sidebar_lists_the_latest_run_per_folder_with_its_plan(self):
        from afs_worker import sidebar
        rid, res = run_for(self.root)
        mine = [o for o in sidebar.organizers() if o['kind'] == 'files' and o['folder'] == self.root]
        self.assertEqual(len(mine), 1, 'one row per folder: the latest run')
        o = mine[0]
        self.assertEqual((o['id'], o['state']), (rid, 'finished'))
        self.assertEqual(o['pending'], len(res['result']['cards']))
        self.assertIn('suggestion', o['detail'])
        db.conn().execute('INSERT INTO plans (id, job_id, created_at, summary) VALUES (?, ?, ?, ?)', ('pabc123abc123', -rid, db.now_ms(), '{}'))
        self.addCleanup(lambda: db.conn().execute("DELETE FROM plans WHERE id = 'pabc123abc123'"))
        o = next(x for x in sidebar.organizers() if x['kind'] == 'files' and x['folder'] == self.root)
        self.assertEqual(o['plan']['id'], 'pabc123abc123', 'the server adds its state')
        db.conn().execute("UPDATE org_runs SET status = 'running', progress = ? WHERE id = ?", ('{"phase": "hashing", "done": 3, "total": 9}', rid))
        self.addCleanup(lambda: db.conn().execute("UPDATE org_runs SET status = 'done', progress = NULL WHERE id = ?", (rid,)))
        o = next(x for x in sidebar.organizers() if x['kind'] == 'files' and x['folder'] == self.root)
        self.assertEqual((o['state'], o['detail']), ('running', 'Comparing 3 of 9 files'))
        # Progress and a heartbeat for the organization's status line; every run with all_runs (the web server's
        # organizations import and follow them).
        self.assertEqual((o['progress']['done'], o['progress']['total']), (3, 9))
        self.assertGreater(o['heartbeat'], 0)
        self.assertIn('created_at', o)
        self.assertTrue(any(x['id'] == rid for x in sidebar.organizers(all_runs=True) if x['kind'] == 'files'))


if __name__ == '__main__':
    unittest.main()
