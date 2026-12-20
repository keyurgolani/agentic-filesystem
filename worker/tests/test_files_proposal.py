"""One proposal for a folder (WP-F2): every change from one analysis, the parts' treatments (units never split, a photo
dump left to the photos lens, a backup copy kept as-is untouched), versions renamed to the original name with the
older ones dated in _versions/ (the order that frees the name first), decisions that survive a new analysis, edits as
in a revision (refused ones keep nothing), the before/after trees and totals; then the plan applied with the applier
and undone. Stdlib only (runs on the host)."""
import collections
import hashlib
import importlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-prop-')
SHARE = os.path.join(TMP, 'nas', 'media')
DATA = os.path.join(TMP, 'data')
STATE = os.path.join(TMP, 'state')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'}
os.environ.update(ENV)
HERE = os.path.dirname(os.path.abspath(__file__))
STACK = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(HERE, '..'))
sys.path.insert(0, os.path.join(STACK, 'applier'))

from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, files_org, files_proposal as FP, understand  # noqa: E402

ROOT = os.path.join(SHARE, 'Downloads')
FEB = 1707000000   # 2024-02-03


def use_own_env():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None


def w(rel, content=b'x', mtime=None):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


def snapshot():
    out = {}
    for root, _, files in os.walk(SHARE):
        for n in files:
            p = os.path.join(root, n)
            with open(p, 'rb') as f:
                out[os.path.relpath(p, SHARE)] = hashlib.sha1(f.read()).hexdigest()
    return out


def contents():
    c = collections.Counter()
    for root, _, files in os.walk(os.path.join(TMP, 'nas')):
        for n in files:
            with open(os.path.join(root, n), 'rb') as f:
                c[hashlib.sha1(f.read()).hexdigest()] += 1
    return c


def build():
    # A code project with a rebuildable cache, and a duplicate inside it (never touched).
    w('CloudProject/package.json', '{"name": "cloud"}')
    w('CloudProject/package-lock.json', '{}')
    w('CloudProject/src/index.js', 'console.log(1);\n' * 400)
    w('CloudProject/src/index copy.js', 'console.log(1);\n' * 400)
    w('CloudProject/node_modules/dep/index.js', 'module.exports = 2;\n' * 500)
    w('CloudProject/.git/HEAD', 'ref: refs/heads/main\n')
    # A photo dump (organized as photos: the files proposal leaves it alone, even its duplicates).
    pic = os.urandom(6000)
    for i in range(14):
        w(f'Trip photos 2019/IMG_{i:04d}.jpg', os.urandom(5000))
    w('Trip photos 2019/IMG_0001 copy.jpg', pic)
    w('Trip photos 2019/IMG_0099.jpg', pic)
    # Documents, and a backup copy of them (asked; kept as-is until answered).
    docs = [os.urandom(7000) for _ in range(6)]
    for i, d in enumerate(docs):
        w(f'Documents/doc-{i}.pdf', d)
        w(f'Backup/doc-{i}.pdf', d)
    w('Documents/new-since.pdf', os.urandom(7000))
    w('Backup/.DS_Store', b'\x00' * 5000)
    # A Drive export holding one folder.
    w('drive-download-20240301T1010Z-001/Holiday Recipes/pie.txt', 'pie' * 800)
    # Loose files: invoices, a resume twice, three versions of a report, junk.
    for i in range(9):
        w(f'invoice-{i:04d}.pdf', f'invoice {i} ' * 600, mtime=FEB + i * 86400 * 30)
    w('Resume.docx', 'resume ' * 900, mtime=FEB)
    w('resume (1).docx', 'resume ' * 900, mtime=FEB + 100)
    w('Report.docx', 'report one ' * 600, mtime=FEB + 8 * 86400)
    w('Report final.docx', 'report two ' * 600, mtime=FEB + 23 * 86400)
    w('Report final (2).docx', 'report three ' * 600, mtime=FEB + 28 * 86400)
    w('Thumbs.db', b'\x00' * 100)


def run_for(folder):
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')",
                            (folder,)).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid


def walk(n):
    yield n
    for c in n.get('children') or []:
        yield from walk(c)


class ProposalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build()
        use_own_env()
        db.init()
        files_org.init()
        cls.rid = run_for(ROOT)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        FP.restore(ROOT, {})
        FP._CACHE.clear()

    def prop(self, rid=None):
        return FP.for_run(rid or self.rid)

    def srcs(self, ops):
        return {os.path.relpath(o['src'], ROOT) for o in ops if o['op'] != 'mkdir'}

    def test_one_proposal_from_one_analysis(self):
        prop, ops = self.prop()
        keys = {g['key'] for g in prop['groups']}
        self.assertTrue({'versions', 'structure', 'duplicates', 'unwrap', 'junk'} <= keys, keys)
        self.assertNotIn('caches', {g['key'] for g in prop['groups'] if g['ops']}, 'caches are off by default')
        t = prop['totals']
        self.assertEqual(t['changes'], len(ops))
        self.assertGreater(t['moves'], 0)
        self.assertGreater(t['recycle'], 0)
        for g in prop['groups']:
            for it in g['items']:
                self.assertTrue(it['why'], it)

    def test_units_are_never_split_and_photo_dumps_are_left_alone(self):
        _, ops = self.prop()
        for o in ops:
            p = o.get('src') or o['path']
            for part in ('CloudProject', 'Trip photos 2019'):
                top = os.path.join(ROOT, part)
                self.assertFalse(p != top and p.startswith(top + '/'), f'{o} is inside {part}')
        # The caches offer is the only thing that reaches inside a project, and only when switched on.
        FP.decide(ROOT, 'offer:caches', True)
        prop, ops = self.prop()
        inside = [o for o in ops if o.get('src', '').startswith(os.path.join(ROOT, 'CloudProject') + '/')]
        self.assertEqual([os.path.basename(o['src']) for o in inside], ['node_modules'])
        self.assertTrue(prop['caches']['on'])
        self.assertGreater(prop['caches']['bytes'], 0)

    def test_a_backup_copy_is_untouched_until_answered_and_never_the_keeper(self):
        _, ops = self.prop()
        inside = [o for o in ops if o.get('src', '').startswith(os.path.join(ROOT, 'Backup') + '/')]
        # Kept as-is (the default answer): only exact copies of files kept elsewhere, and junk; nothing moves in it.
        self.assertEqual({o['op'] for o in inside}, {'recycle'})
        self.assertIn('.DS_Store', {os.path.basename(o['src']) for o in inside})
        # The copies in Documents (the folder in use) are never recycled in favour of the backup's.
        self.assertFalse([o for o in ops if o['op'] == 'recycle' and o['src'].startswith(os.path.join(ROOT, 'Documents') + '/')])
        # The owner says it is left alone entirely: nothing inside it at all.
        files_org.ORGANIZER.correct(self.rid, os.path.join(ROOT, 'Backup'), treatment='whole')
        FP._CACHE.clear()
        _, ops = self.prop()
        self.assertFalse([o for o in ops if o.get('src', '').startswith(os.path.join(ROOT, 'Backup') + '/')])
        files_org.ORGANIZER.correct(self.rid, os.path.join(ROOT, 'Backup'), forget=True)

    def test_versions_keep_the_newest_under_the_original_name(self):
        prop, ops = self.prop()
        ver = next(g for g in prop['groups'] if g['key'] == 'versions')['items'][0]
        mine = [o for o in ops if o.get('src', '').endswith('.docx') and 'Report' in o['src']]
        dst = {os.path.basename(o['src']): os.path.relpath(o['dst'], ROOT) for o in mine}
        base = os.path.dirname(dst['Report final (2).docx'])
        self.assertEqual(os.path.basename(dst['Report final (2).docx']), 'Report.docx')
        self.assertEqual(dst['Report.docx'], os.path.join(base, '_versions', 'Report (11 Feb 2024).docx'))
        self.assertEqual(dst['Report final.docx'], os.path.join(base, '_versions', 'Report (26 Feb 2024).docx'))
        self.assertEqual(ver['keeper'], os.path.join(ROOT, 'Report final (2).docx'))
        # The renamed node in the After tree says what it was.
        node = next(n for n in walk(prop['tree']) if n['name'] == 'Report.docx' and n.get('tag'))
        self.assertIn('Report final (2).docx', node.get('was', '') + node.get('why', ''))
        # ... and where it is on disk now (moved and renamed: a direct edit names this path).
        self.assertEqual(node.get('src'), 'Report final (2).docx')
        # Keep a different one: that version takes the plain name instead.
        FP.decide(ROOT, 'ver:' + ver['id'], {'keep': os.path.join(ROOT, 'Report final.docx')})
        _, ops = self.prop()
        dst = {os.path.basename(o['src']): os.path.basename(o['dst']) for o in ops if 'Report' in o.get('src', '')}
        self.assertEqual(dst['Report final.docx'], 'Report.docx')
        self.assertEqual(dst['Report final (2).docx'], 'Report (2 Mar 2024).docx')

    def test_versions_in_place_free_the_name_first(self):
        """Loose files left where they are: the set stays in its folder, so Report.docx must move before its name is taken."""
        files_org.ORGANIZER.correct(self.rid, ROOT, treatment='keep')
        FP._CACHE.clear()
        try:
            _, ops = self.prop()
            rel = [(o['op'], os.path.relpath(o.get('src') or o['path'], ROOT), o.get('dst') and os.path.relpath(o['dst'], ROOT)) for o in ops]
            i_free = next(i for i, x in enumerate(rel) if x[1] == 'Report.docx')
            i_take = next(i for i, x in enumerate(rel) if x[2] == 'Report.docx')
            self.assertLess(i_free, i_take, rel)
            self.assertEqual(rel[i_take][0], 'rename')
        finally:
            files_org.ORGANIZER.correct(self.rid, ROOT, forget=True)

    def test_decisions_survive_a_new_analysis(self):
        prop, _ = self.prop()
        junk = next(g for g in prop['groups'] if g['key'] == 'junk')['items'][0]['id']
        FP.decide(ROOT, 'off:' + junk, True)
        FP.decide(ROOT, 'offer:caches', True)
        rid2 = run_for(ROOT)   # Look again
        prop2, ops2 = self.prop(rid2)
        self.assertFalse(next(i for g in prop2['groups'] for i in g['items'] if i['id'] == junk)['on'])
        self.assertTrue(prop2['caches']['on'])
        self.assertFalse([o for o in ops2 if os.path.basename(o.get('src', '')) in ('Thumbs.db',)])

    def test_edits_as_in_a_revision(self):
        prop, n = FP.revise(self.rid, [
            {'op': 'move', 'paths': ['invoice-0000.pdf', 'invoice-0001.pdf'], 'to': 'Documents/Invoices/2024'},
            {'op': 'leave', 'paths': ['resume (1).docx']},
            {'op': 'recycle', 'paths': ['Thumbs.db']},
        ])
        _, ops = FP.for_run(self.rid)
        dst = {os.path.relpath(o['src'], ROOT): os.path.relpath(o['dst'], ROOT) for o in ops if o['op'] != 'mkdir' and o['dst'].startswith(ROOT)}
        self.assertEqual(dst['invoice-0000.pdf'], 'Documents/Invoices/2024/invoice-0000.pdf')
        self.assertNotIn('resume (1).docx', self.srcs(ops))
        self.assertTrue(any(o['op'] == 'mkdir' and o['path'].endswith('Documents/Invoices/2024') for o in ops))
        before = FP.decisions(ROOT)
        # A refused revision keeps nothing: a path outside the folder, a path that isn't there.
        for bad in ([{'op': 'move', 'paths': ['/etc/passwd'], 'to': 'x'}], [{'op': 'leave', 'paths': ['nope.txt']}], [{'op': 'explode'}],
                    [{'op': 'move', 'paths': ['Documents'], 'to': 'Documents/inside'}]):
            with self.assertRaises(ValueError):
                FP.revise(self.rid, bad)
            self.assertEqual(FP.decisions(ROOT), before)
        # A proposed folder renamed by hand: everything inside follows.
        FP.revise(self.rid, [{'op': 'rename', 'folder': 'Documents/Invoices', 'to': 'Bills'}], by='you')
        _, ops = FP.for_run(self.rid)
        self.assertTrue(any(o.get('dst', '').endswith('Documents/Bills/2024/invoice-0000.pdf') for o in ops))

    def test_trees_and_totals(self):
        prop, ops = self.prop()
        after, before = prop['tree'], prop['before']
        self.assertEqual(after['id'], '#root')
        names = {c['name'] for c in after['children']}
        self.assertIn('To the Recycle Bin', names)
        self.assertNotIn('drive-download-20240301T1010Z-001', names)
        hr = next(n for n in walk(after) if n['name'] == 'Holiday Recipes')
        self.assertEqual(hr.get('tag'), 'unwrapped')
        cp = next(n for n in walk(after) if n['name'] == 'CloudProject')
        self.assertIn(cp.get('tag'), ('kept', 'moved'))
        self.assertTrue(any(n.get('out') for n in walk(before)), 'the Before tree marks what leaves')
        t = prop['totals']
        self.assertLess(t['loose_after'], t['loose_before'])
        self.assertEqual(t['recycle'], sum(1 for o in ops if o['op'] == 'recycle'))
        # A folded folder opens on demand.
        folded = next((n for n in walk(after) if n.get('folded')), None)
        if folded:
            self.assertIn('children', FP.node(self.rid, 'after', folded['id']))

    def test_the_plan_applies_and_undoes(self):
        FP.decide(ROOT, 'offer:caches', True)
        preview = FP.plan_for(self.rid, commit=True)
        draft = preview.pop('_draft')
        from afs_apply import engine, plan as P
        from afs_apply.config import Config
        cfg = Config({'AFS_HOME': TMP, 'AFS_WRITABLE_VOLUMES': SHARE, 'AFS_VOLUMES': SHARE, 'AFS_STATE_DIR': STATE, 'AFS_RECYCLE': config.RECYCLE or 'synology'})
        p = P.normalise(json.loads(json.dumps(draft)))
        before_paths, before_contents = snapshot(), contents()
        r = engine.apply(p, cfg)
        try:
            self.assertEqual(r.status, 'done', r.problems)
            self.assertEqual(contents(), before_contents, 'every file still exists somewhere, byte for byte')
            self.assertTrue(os.path.isfile(os.path.join(ROOT, 'Report.docx')) or any(
                os.path.isfile(os.path.join(d, 'Report.docx')) for d, _, _ in os.walk(ROOT)))
            self.assertTrue(any(os.path.isfile(os.path.join(d, 'CloudProject', 'src', 'index copy.js')) for d in (ROOT, os.path.join(ROOT, 'Code'))),
                            'nothing inside a project moved')
            self.assertFalse(any(os.path.isdir(os.path.join(d, 'CloudProject', 'node_modules')) for d in (ROOT, os.path.join(ROOT, 'Code'))),
                             'the rebuildable cache went to the Recycle Bin (switched on)')
        finally:
            u = engine.undo(p['id'], cfg)
        self.assertEqual(snapshot(), before_paths, f'undo restores every path: {u["problems"][:5]}')


class DeliberateCopies(unittest.TestCase):
    def test_a_copy_in_each_owner_folder_stays_unless_asked(self):
        class Ctx:
            root = '/v/docs'

            def rel(self, p):
                return p[len(self.root) + 1:] if p.startswith(self.root + '/') else ''
        c = Ctx()
        self.assertTrue(FP._deliberate_copies(c, ['/v/docs/Maya/Visa/form.pdf', '/v/docs/Sam/Visa/form.pdf']))
        self.assertFalse(FP._deliberate_copies(c, ['/v/docs/Maya/Visa/form.pdf', '/v/docs/Downloads/form.pdf']))   # a stray in a pile
        self.assertFalse(FP._deliberate_copies(c, ['/v/docs/Maya/a/form.pdf', '/v/docs/Maya/b/form.pdf']))         # same owner folder
        self.assertFalse(FP._deliberate_copies(c, ['/v/docs/form.pdf', '/v/docs/Maya/form.pdf']))                   # one at the root


if __name__ == '__main__':
    unittest.main()
