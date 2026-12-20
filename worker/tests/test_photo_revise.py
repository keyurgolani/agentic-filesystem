"""Claude's photos revision as simple edits (photo_revise): the listing and the numbered contact sheets it reads, every
edit (move to a folder or a category, a new folder, rename, merge, split, leave, recycle duplicates), the keeper
invariant, and a refused revision keeping nothing. A synthetic photos.db; no real photos."""
import base64
import datetime as dt
import hashlib
import importlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-pr-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
FOLDER = os.path.join(SHARE, 'Phone')
os.makedirs(FOLDER)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'AFS_WRITABLE_VOLUMES': SHARE, 'AFS_RECYCLE': 'volume', 'DATA_DIR': DATA,
       'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import board, classify, db, photo_org, photo_revise, plan, questions, read  # noqa: E402
from afs_worker.model import MODEL  # noqa: E402

HOME = (37.77, -122.42)


def use_own_env():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None


def tearDownModule():
    MODEL.__dict__.pop('_rules_only', None)
    for k, v in SAVED.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    shutil.rmtree(TMP, ignore_errors=True)


def _model():
    MODEL.categories = [{'key': k, 'name': n, 'description': d, 'prompts': p, 'color': classify.PALETTE[k], 'builtin': 1}
                        for k, n, d, p in classify.DEFAULT_CATEGORIES]
    MODEL.keys = [c['key'] for c in MODEL.categories]
    MODEL.space = None
    MODEL.ready = False
    MODEL.C = None
    # The fixture's readings stand for an image model's (version 'v'): a re-plan (labels removed, a category edit)
    # re-reads a screen capture as the screen check would, not as rules only would (there a screenshot rule alone
    # never files a photo: S1).
    MODEL.version = 'v'
    MODEL._rules_only = _stand_in


def _stand_in(it, keys, version):
    if it.get('label') and it['label'] in keys:
        return {'category': it['label'], 'suggestion': it['label'], 'confidence': 1.0, 'margin': 1.0, 'source': 'label', 'probs': {}, 'tags': [], 'version': version}
    if (it.get('meta') or {}).get('uc') == 'screenshot':
        return {'category': 'screenshots', 'suggestion': 'screenshots', 'confidence': 0.9, 'margin': 0.5, 'source': 'screen', 'probs': {}, 'tags': [], 'version': version}
    return {'category': 'unsure', 'suggestion': None, 'confidence': 0.0, 'margin': 0.0, 'source': 'no-model', 'probs': {}, 'tags': [], 'version': version}


class Library:
    def __init__(self):
        self.n = 0
        self.ids = {}

    def photo(self, rel, t, cat, faces=0, sha1=None, make='Apple', gps=HOME, png=False):
        self.n += 1
        path = os.path.join(FOLDER, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(b'x' * 64)
        sha1 = sha1 or f'{self.n:040x}'
        meta = {'make': make, 'model': 'iPhone'} if make else {'uc': 'screenshot'}
        if t and make:
            meta['dto'] = t.strftime('%Y:%m:%d %H:%M:%S')
        if gps and make:
            meta['gps'] = list(gps)
        c = db.conn()
        fid = c.execute('INSERT INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
                        (path, os.path.dirname(path), os.path.basename(path), 'image', 1_000_000, int(t.timestamp() * 1000), sha1, json.dumps(meta))).lastrowid
        if not c.execute('SELECT 1 FROM analyses WHERE sha1 = ?', (sha1,)).fetchone():
            ph = hashlib.sha256(sha1.encode()).digest()
            c.execute('INSERT INTO analyses (sha1, model, prep, width, height, aspect, phash, dhash, sharp, clip_lo, clip_hi, faces, vec, thumb, created_at) '
                      "VALUES (?, 'none', ?, 1536, 2048, 0.75, ?, NULL, 100, 0, 0, ?, NULL, 1, 0)",
                      (sha1, config.PREP_VERSION, ph, json.dumps([[0.3, 0.2, 0.6, 0.5, 0.95]] * faces)))
            c.execute("INSERT INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, vlm, version) "
                      "VALUES (?, ?, ?, 0.9, 0.5, ?, '{}', '[]', NULL, 'v')", (sha1, cat, cat, 'screen' if not make else 'zero-shot'))
        self.ids[rel] = fid
        # A tiny thumbnail for the contact sheets (a colour per category).
        from PIL import Image
        tp = read.thumb_path(sha1)
        os.makedirs(os.path.dirname(tp), exist_ok=True)
        if not os.path.exists(tp):
            colour = {'screenshots': (240, 240, 240), 'family': (200, 120, 90), 'memes': (90, 160, 60)}.get(cat, (60, 90, 200))
            Image.new('RGB', (90, 120), colour).save(tp, 'WEBP')
        return fid


def build(lib):
    """A trip (3 days, 45 photos), everyday photos, 20 screenshots of which 6 are photos of people, and an exact copy."""
    t = dt.datetime(2024, 7, 18, 9, 0)
    for d in range(3):
        for i in range(15):
            lib.photo(f'DCIM/trip_{d}_{i}.jpg', t + dt.timedelta(days=d, minutes=15 * i), 'nature', gps=(38.94, -119.98))
    day = dt.datetime(2024, 1, 2, 12)
    for i in range(40):
        lib.photo(f'DCIM/day_{i}.jpg', day + dt.timedelta(days=i, hours=i % 7), ['food', 'pets', 'things', 'family'][i % 4])
    for i in range(20):
        lib.photo(f'IMG_{100 + i}.PNG', dt.datetime(2024, 5, 1 + i, 10), 'screenshots', make=None, faces=1 if i < 6 else 0)
    lib.photo('DCIM/copy_of_day_0.jpg', day, 'food', sha1=f'{46:040x}')   # an exact copy of day_0
    c = db.conn()
    jid = c.execute("INSERT INTO jobs (folder, paths, status, created_at, updated_at, counts) VALUES (?, ?, 'done', 0, 0, '{}')",
                    (FOLDER, json.dumps([FOLDER]))).lastrowid
    c.execute('INSERT INTO job_files (job_id, file_id) SELECT ?, id FROM files', (jid,))
    return jid


class PhotoReviseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        use_own_env()
        db.init()
        questions.init()
        _model()
        cls.lib = Library()
        cls.job = build(cls.lib)

    def setUp(self):
        use_own_env()
        _model()
        board.invalidate()
        photo_org.invalidate()

    def tearDown(self):
        # Every test starts from the analysis: no destinations, labels or event edits left behind.
        c = db.conn()
        c.execute("DELETE FROM rules WHERE organizer = 'photos'")
        c.execute('DELETE FROM labels')
        board._relabel([r[0] for r in c.execute('SELECT sha1 FROM files')])
        board.invalidate()
        photo_org.invalidate()

    def ids(self, *rels):
        return [self.lib.ids[r] for r in rels]

    def folder_of(self, fid):
        _, rt, _ = photo_revise.current(self.job)
        return photo_revise.key_of(rt[fid])

    def state(self):
        c = db.conn()
        return (c.execute("SELECT count(*) FROM rules WHERE organizer = 'photos'").fetchone()[0],
                c.execute('SELECT count(*) FROM labels').fetchone()[0])

    def test_listing_lists_every_folder_with_its_photos(self):
        out = photo_revise.listing(self.job)
        names = [f['path'] for f in out['folders']]
        self.assertIn('Screenshots', names)
        self.assertEqual(names[-1], '#recycle')
        shots = next(f for f in out['folders'] if f['path'] == 'Screenshots')
        self.assertEqual(shots['count'], 20)
        row = shots['photos'][0]
        self.assertEqual(set(row) >= {'id', 'name', 'path', 'category', 'confidence', 'source', 'label_by'}, True)
        self.assertFalse(row['path'].startswith('/'))
        self.assertEqual(sum(f['count'] for f in out['folders']), out['photos'])
        self.assertTrue(out['events'])
        only = photo_revise.listing(self.job, folder='Screenshots', per=5)
        self.assertEqual([f['path'] for f in only['folders']], ['Screenshots'])
        self.assertEqual(len(only['folders'][0]['photos']), 5)

    def test_contact_sheets_are_numbered_jpegs_with_a_map(self):
        from PIL import Image
        out = photo_revise.sheets(self.job, folder='Screenshots', per=8, cols=4)
        self.assertEqual(out['total'], 20)
        self.assertEqual([(s['first'], s['last']) for s in out['sheets']], [(1, 8), (9, 16), (17, 20)])
        self.assertEqual([i['n'] for i in out['items']], list(range(1, 21)))
        self.assertTrue(all(i['folder'] == 'Screenshots' for i in out['items']))
        im = Image.open(io.BytesIO(base64.b64decode(out['sheets'][0]['jpeg'])))
        self.assertEqual(im.format, 'JPEG')
        self.assertEqual(im.size, (4 * 120, 2 * 170))
        later = photo_revise.sheets(self.job, folder='Screenshots', per=8, start=16)
        self.assertEqual([i['n'] for i in later['items']], [17, 18, 19, 20])
        with self.assertRaises(ValueError):
            photo_revise.sheets(self.job, folder='Nowhere')

    def test_move_to_a_new_folder_named_like_a_category_labels_them_too(self):
        people = self.ids(*[f'IMG_{100 + i}.PNG' for i in range(6)])
        r = photo_revise.revise(self.job, [{'op': 'new_folder', 'name': 'Family & friends'},
                                           {'op': 'move', 'photos': people, 'to': 'Family & friends'}])
        self.assertEqual(r['applied'], 1)
        self.assertEqual({self.folder_of(i) for i in people}, {'Family & friends'})
        src = dict(db.conn().execute('SELECT category, source FROM labels').fetchall())
        self.assertEqual(src, {'family': 'claude'})
        tree = r['proposal']['tree']
        node = next(c for c in tree['children'] if c['name'] == 'Family & friends')
        self.assertEqual((node['count'], node['new']), (6, True))
        self.assertEqual(next(c for c in tree['children'] if c['name'] == 'Screenshots')['count'], 14)
        # The plan the owner would approve moves them there, through the shared validator.
        draft = board.data(self.job).plan({}, commit=True, proposal=True)['_draft']
        dsts = {o['dst'] for o in draft['ops'] if o['op'] == 'move' and o['src'].endswith('IMG_100.PNG')}
        self.assertEqual(dsts, {os.path.join(FOLDER, 'Family & friends', 'IMG_100.PNG')})
        plan.validate_draft(draft)
        # Paths (relative or absolute) name photos as well as ids do.
        r = photo_revise.revise(self.job, [{'op': 'move', 'paths': ['IMG_106.PNG', os.path.join(FOLDER, 'IMG_107.PNG')], 'to': 'Family & friends'}])
        self.assertEqual(self.folder_of(self.lib.ids['IMG_107.PNG']), 'Family & friends')

    def test_move_to_a_category_and_the_category_edit(self):
        a, b = self.ids('IMG_110.PNG', 'IMG_111.PNG')
        photo_revise.revise(self.job, [{'op': 'move', 'photos': [a], 'to': 'Forwards & memes'},
                                       {'op': 'category', 'photos': [str(b)], 'category': 'docs'}])
        self.assertEqual(self.folder_of(a), 'Forwards & memes')
        self.assertEqual(self.folder_of(b), 'Receipts & documents')
        self.assertEqual(board.data(self.job).by_id[b]['category'], 'docs')
        self.assertEqual(board.data(self.job).by_id[b]['source'], 'label')

    def test_a_refused_revision_keeps_nothing(self):
        before = self.state()
        people = self.ids('IMG_100.PNG', 'IMG_101.PNG')
        for bad in ([{'op': 'move', 'photos': people, 'to': 'Nowhere at all'}],
                    [{'op': 'move', 'photos': people + [999999, 'no/such.jpg'], 'to': 'family'}],
                    [{'op': 'category', 'photos': people, 'category': 'Cars'}],
                    [{'op': 'recycle', 'photos': people}],
                    [{'op': 'split', 'folder': 'Screenshots'}],
                    [{'op': 'teleport', 'photos': people}],
                    [{'op': 'new_folder', 'name': '../up'}, {'op': 'move', 'photos': people, 'to': '../up'}]):
            with self.assertRaises(ValueError, msg=json.dumps(bad)):
                photo_revise.revise(self.job, bad)
            self.assertEqual(self.state(), before, bad)
        # A refusal after the edits were applied (the keeper invariant) also rolls everything back.
        keep, copy = self.ids('DCIM/day_0.jpg', 'DCIM/copy_of_day_0.jpg')
        with self.assertRaisesRegex(ValueError, 'every copy'):
            photo_revise.revise(self.job, [{'op': 'category', 'photos': people, 'category': 'family'},
                                           {'op': 'recycle', 'photos': [keep, copy]}])
        self.assertEqual(self.state(), before)
        self.assertEqual(board.data(self.job).by_id[people[0]]['category'], 'screenshots')

    def test_recycle_duplicates_and_leave(self):
        keep, copy = self.ids('DCIM/day_0.jpg', 'DCIM/copy_of_day_0.jpg')
        g = board.data(self.job).by_id[keep]['dup_group']
        kept, extra = g['keep'], g['extras'][0]
        self.assertEqual(self.folder_of(extra), '#recycle')
        # Recycle the kept copy and keep the other one where it is: still one copy outside the Recycle Bin.
        photo_revise.revise(self.job, [{'op': 'recycle', 'photos': [kept]}, {'op': 'leave', 'photos': [extra]}])
        self.assertEqual(self.folder_of(kept), '#recycle')
        self.assertEqual(self.folder_of(extra), '#stay')
        draft = board.data(self.job).plan({}, commit=True, proposal=True)['_draft']
        self.assertTrue(draft['keep_groups'])

    def test_rename_merge_and_split(self):
        p = photo_org.proposal(self.job)
        trip = next(e for e in p['events'] if e['count'] == 45)
        r = photo_revise.revise(self.job, [{'op': 'rename', 'folder': trip['id'], 'to': 'Lake trip'},
                                           {'op': 'rename', 'folder': 'Screenshots', 'to': 'Phone screens'}])
        top = [c['name'] for c in r['proposal']['tree']['children']]
        self.assertIn('Phone screens', top)
        self.assertNotIn('Screenshots', top)
        self.assertIn('Lake trip', [e['name'] for e in r['proposal']['events']])
        lake = next(e for e in r['proposal']['events'] if e['name'] == 'Lake trip')
        r = photo_revise.revise(self.job, [{'op': 'split', 'folder': lake['id'], 'by': 'day'}])
        days = [e for e in r['proposal']['events'] if e['count'] == 15]
        self.assertEqual(len(days), 3)
        r = photo_revise.revise(self.job, [{'op': 'merge', 'folders': [days[0]['id'], days[1]['id'], days[2]['id']], 'to': 'Lake trip again'}])
        self.assertIn('Lake trip again', [e['name'] for e in r['proposal']['events']])
        self.assertEqual(next(e for e in r['proposal']['events'] if e['name'] == 'Lake trip again')['count'], 45)
        # Two plain folders: the second goes into the first, and the first can take a new name.
        photo_revise.revise(self.job, [{'op': 'new_folder', 'name': 'Albums/A'}, {'op': 'new_folder', 'name': 'Albums/B'},
                                       {'op': 'move', 'photos': self.ids('IMG_112.PNG', 'IMG_113.PNG'), 'to': 'Albums/A'},
                                       {'op': 'move', 'photos': self.ids('IMG_114.PNG'), 'to': 'Albums/B'}])
        photo_revise.revise(self.job, [{'op': 'merge', 'folders': ['Albums/A', 'B'], 'to': 'Both'}])
        after = {f['path']: f['count'] for f in photo_revise.listing(self.job)['folders']}
        self.assertNotIn('Albums/B', after)
        self.assertNotIn('Albums/A', after)
        self.assertEqual(after['Albums/Both'], 3)

    def test_screen_captures_of_photos_are_not_screenshots_by_name(self):
        # The Source facet: a capture the screen check calls a family photo is a saved picture, not a screenshot.
        p = {'name': 'Screenshot_20240501-101010.png', 'category': 'family', 'sw': None, 'make': None, 'has_exif': False}
        self.assertEqual(photo_org._source(p), 'download')
        self.assertEqual(photo_org._source(dict(p, category='screenshots')), 'screenshot')


if __name__ == '__main__':
    unittest.main()
