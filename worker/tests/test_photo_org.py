"""The Photos lens of the organize workspace (redesign wave 2), end to end on a photos.db fixture: the proposal tree
(events first), the hierarchy preview and its speed, a Clarify answer changing the proposal, duplicates (one click,
the keeper invariant, "not a duplicate" across a re-analysis), event edits, and the plan the applier would get."""
import datetime as dt
import hashlib
import importlib
import json
import os
import shutil
import sys
import tempfile
import time
import unittest

TMP = tempfile.mkdtemp(prefix='afs-po-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
FOLDER = os.path.join(SHARE, 'Camera Uploads')
os.makedirs(FOLDER)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'AFS_WRITABLE_VOLUMES': SHARE, 'AFS_RECYCLE': 'volume', 'DATA_DIR': DATA,
       'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import board, classify, db, jobs, photo_dupes, photo_org, plan, questions  # noqa: E402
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
    """Other modules reload config from the environment: leave it as it was."""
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


def _model():
    """No photo model on the test host: the categories only (no vectors, rules and stored predictions)."""
    MODEL.categories = [{'key': k, 'name': n, 'description': d, 'prompts': p, 'color': classify.PALETTE[k], 'builtin': 1}
                        for k, n, d, p in classify.DEFAULT_CATEGORIES]
    MODEL.keys = [c['key'] for c in MODEL.categories]
    MODEL.space = None
    MODEL.ready = False
    MODEL.C = None


class Fixture:
    def __init__(self):
        self.n = 0
        self.job = None

    def photo(self, rel, t, cat='nature', gps=None, faces=0, sha1=None, make='Apple', model='iPhone 15 Pro', size=2_000_000, kind='image'):
        self.n += 1
        path = os.path.join(FOLDER, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(b'x' * 64)
        sha1 = sha1 or f'{self.n:040x}'
        meta = {'dto': t.strftime('%Y:%m:%d %H:%M:%S'), 'make': make, 'model': model}
        if gps:
            meta['gps'] = list(gps)
        c = db.conn()
        fid = c.execute('INSERT INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
                        (path, os.path.dirname(path), os.path.basename(path), kind, size, 1, sha1, json.dumps(meta))).lastrowid
        if not c.execute('SELECT 1 FROM analyses WHERE sha1 = ?', (sha1,)).fetchone():
            ph = hashlib.sha256(sha1.encode()).digest()   # unrelated pHashes: no near-identical pairs by accident
            c.execute('INSERT INTO analyses (sha1, model, prep, width, height, aspect, phash, dhash, sharp, clip_lo, clip_hi, faces, vec, thumb, created_at) '
                      "VALUES (?, 'none', ?, 4000, 3000, 1.333, ?, NULL, 100, 0, 0, ?, NULL, 1, 0)",
                      (sha1, config.PREP_VERSION, ph, json.dumps([[0.1, 0.1, 0.3, 0.3, 0.9]] * faces)))
            c.execute("INSERT INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, vlm, version) "
                      "VALUES (?, ?, ?, 0.9, 0.5, 'zero-shot', '{}', '[]', NULL, 'v')", (sha1, cat, cat))
        return fid

    def finish(self):
        c = db.conn()
        jid = c.execute("INSERT INTO jobs (folder, paths, status, created_at, updated_at, counts) VALUES (?, ?, 'done', 0, 0, '{}')",
                        (FOLDER, json.dumps([FOLDER]))).lastrowid
        c.execute('INSERT INTO job_files (job_id, file_id) SELECT ?, id FROM files', (jid,))
        self.job = jid
        return jid


def library(fx, scale=1):
    """A trip to Lake Tahoe (4 days, far from home), a birthday at home, everyday photos, screenshots, a copy."""
    t = dt.datetime(2024, 7, 18, 9, 0)
    for d in range(4):
        for i in range(20 * scale):
            fx.photo(f'DCIM/tahoe_{d}_{i}.jpg', t + dt.timedelta(days=d, minutes=12 * i // scale), 'nature', gps=(38.94, -119.98), faces=i % 3)
    t = dt.datetime(2024, 3, 9, 18, 0)
    for i in range(30 * scale):
        fx.photo(f'DCIM/party_{i}.jpg', t + dt.timedelta(minutes=8 * i // scale), 'family', gps=HOME, faces=4)
    day = dt.datetime(2024, 1, 2, 12)
    for i in range(120 * scale):
        fx.photo(f'DCIM/day_{i}.jpg', day + dt.timedelta(days=i // scale, hours=(i * 5) % 9), ['food', 'pets', 'family', 'things'][i % 4], gps=HOME)
    for i in range(25):
        fx.photo(f'Screenshots/Screenshot_2024-05-{1 + i % 28:02d}-10-00-{i:02d}.png', dt.datetime(2024, 5, 1 + i % 28, 10), 'screenshots', make=None, model=None)
    fx.photo('DCIM/copy_of_party.jpg', dt.datetime(2024, 3, 9, 18, 0), 'family', gps=HOME, faces=4, sha1=f'{31:040x}')   # an exact copy
    return fx.finish()


class PhotoOrgTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        use_own_env()
        shutil.rmtree(FOLDER, ignore_errors=True)
        os.makedirs(FOLDER)
        if os.path.exists(os.path.join(DATA, 'photos', 'photos.db')):
            os.unlink(os.path.join(DATA, 'photos', 'photos.db'))
        db.init()
        questions.init()
        _model()
        cls.fx = Fixture()
        cls.job = library(cls.fx)

    def setUp(self):
        use_own_env()
        _model()
        board.invalidate()
        photo_org.invalidate()

    def node(self, tree, *names):
        n = tree
        for name in names:
            n = next(c for c in n.get('children', []) if c['name'] == name)
        return n

    def test_events_first_tree(self):
        p = photo_org.proposal(self.job)
        top = [c['name'] for c in p['tree']['children']]
        self.assertEqual(top[:2], ['Events', 'Everyday'])
        self.assertIn('Screenshots', top)
        self.assertIn('Recycle Bin', top)
        years = self.node(p['tree'], 'Events', '2024')
        names = [c['name'] for c in years['children']]
        self.assertEqual(len(names), 2, names)
        tahoe = next(c for c in years['children'] if c['type'] == 'trip')
        self.assertEqual(tahoe['count'], 80)
        self.assertTrue(tahoe['new'])
        # Everyday is grouped by what's in the photos; Other collects the small groups.
        ev = self.node(p['tree'], 'Everyday')
        self.assertTrue({'Food', 'Pets & animals'} <= {c['name'] for c in ev['children']})
        self.assertEqual(p['totals']['recycle'], 1)
        self.assertGreater(p['totals']['moves'], 200)
        self.assertGreater(p['totals']['new_folders'], 5)
        self.assertEqual(p['scheme'], 'trip_occasion')   # decision 4: >= 40 % of the photos are in events
        self.assertTrue(any(a['key'] == 'dupes' for a in p['assumptions']))
        # Without the city list, the trip is named from its dates.
        self.assertFalse(p['places_installed'])
        self.assertRegex(tahoe['name'], r'^18–21 Jul · 80 photos$')

    def test_hierarchy_preview_counts_and_warning(self):
        levels = [{'facet': 'year', 'granularity': 'year_month'}, {'facet': 'event', 'otherwise': 'Everyday'}]
        out = photo_org.node_tree_only(self.job, levels, {})
        total = sum(c['count'] for c in out['tree']['children'] if c['kind'] not in ('recycle', 'stay'))
        p = photo_org.proposal(self.job)
        self.assertEqual(total + p['totals']['recycle'], p['photos'])
        self.assertEqual(out['warnings'], [])
        # A trip over a month end, under a Month level, is split: the builder says so.
        t = dt.datetime(2024, 8, 30, 10)
        for d in range(4):
            for i in range(10):
                self.fx.photo(f'DCIM/aug_{d}_{i}.jpg', t + dt.timedelta(days=d, minutes=20 * i), 'nature', gps=(34.05, -118.24))
        db.conn().execute('INSERT OR IGNORE INTO job_files (job_id, file_id) SELECT ?, id FROM files', (self.job,))
        board.invalidate()
        photo_org.invalidate()
        out = photo_org.node_tree_only(self.job, levels, {})
        self.assertEqual(len(out['warnings']), 1)
        self.assertIn('splits 1 trip across months', out['warnings'][0]['text'])

    def test_answer_changes_the_proposal_fast(self):
        photo_org.proposal(self.job)
        questions.photo_questions(self.job)
        qs = questions.stack('photos', job_id=self.job, limit=20, templates=questions.CLARIFY['photos'])['questions']
        p7 = next(q for q in qs if q['template'] == 'P7')
        self.assertEqual(p7['proposed'], 'folder')
        t0 = time.perf_counter()
        questions.answer(p7['id'], 'recycle_old')
        p = photo_org.proposal(self.job)
        ms = (time.perf_counter() - t0) * 1000
        self.assertLess(ms, 500)
        self.assertNotIn('Screenshots', [c['name'] for c in p['tree']['children']])
        self.assertEqual(p['totals']['recycle'], 26)
        questions.undo(p7['id'])
        p = photo_org.proposal(self.job)
        self.assertIn('Screenshots', [c['name'] for c in p['tree']['children']])

    def test_clarify_asks_claudes_photo_questions_not_conversation_ones(self):
        mine = questions.ask({'type': 'yesno', 'prompt': 'Keep the blurry ones?', 'organizer': 'photos'})
        chat = questions.ask({'type': 'text', 'prompt': 'What should the trip be called?', 'thread_id': 7})
        try:
            qs = questions.stack('photos', job_id=self.job, limit=50, templates=questions.CLARIFY['photos'], include_agent=False)['questions']
            ids = [q['id'] for q in qs]
            self.assertIn(mine['id'], ids)
            self.assertNotIn(chat['id'], ids)
            self.assertEqual(ids[0], mine['id'])   # Claude's own question comes first
            convo = [q['id'] for q in questions.stack('claude', limit=20)['questions'] if q['thread_id'] == 7]
            self.assertEqual(convo, [chat['id']])
        finally:
            questions.answer(mine['id'], skip=True)
            questions.answer(chat['id'], skip=True)

    def test_low_confidence_names_become_questions(self):
        questions.photo_questions(self.job)
        qs = questions.stack('photos', job_id=self.job, limit=20, templates=questions.CLARIFY['photos'])['questions']
        p2 = [q for q in qs if q['template'] == 'P2']
        events = photo_org.proposal(self.job)['events']
        self.assertEqual(len(p2), len(events))   # every event is named from dates only: each gets a naming question
        self.assertTrue(all(e['confidence'] < 0.6 for e in events))
        q = p2[0]
        questions.answer(q['id'], 'Lake Tahoe')
        p = photo_org.proposal(self.job)
        names = [c['name'] for c in self.node(p['tree'], 'Events', '2024')['children']]
        self.assertIn('Lake Tahoe', names)
        questions.undo(q['id'])

    def test_event_edits(self):
        p = photo_org.proposal(self.job)
        trip = next(e for e in p['events'] if e['type'] == 'trip')
        party = next(e for e in p['events'] if e['type'] == 'occasion')
        p = photo_org.edit_event(self.job, trip['id'], 'rename', {'name': 'Tahoe with friends'})
        self.assertIn('Tahoe with friends', [e['name'] for e in p['events']])
        p = photo_org.edit_event(self.job, next(e['id'] for e in p['events'] if e['type'] == 'trip'), 'split', {'by': 'day'})
        self.assertEqual(sum(1 for e in p['events'] if e['type'] in ('trip', 'outing')), 4)
        p = photo_org.edit_event(self.job, party['id'], 'not', {})
        self.assertFalse(any(e['type'] == 'occasion' for e in p['events']))
        for r in questions.list_rules('photos'):
            if r['key'] in ('event', 'event_edit'):
                questions.forget(r['id'], replan=False)

    def test_duplicates_one_click_invariant_and_not_a_duplicate(self):
        v = photo_org.dupes_view(self.job)
        self.assertEqual(len(v['groups']), 1)
        g = v['groups'][0]
        self.assertEqual(g['kind'], 'exact')
        keep = g['keep'][0]
        other = next(m for m in g['members'] if m['id'] != keep)
        kept = next(m for m in g['members'] if m['id'] == keep)
        # Recycling the only kept copy is refused (the keeper invariant)...
        with self.assertRaises(ValueError):
            photo_org.dupes_change(self.job, {'action': 'item', 'sha1': kept['sha1'], 'decision': 'recycle'})
        # ... "Keep this" on both keeps both, and Keep the best of all puts the rule back.
        out = photo_org.dupes_change(self.job, {'action': 'item', 'sha1': other['sha1'], 'decision': 'keep'})
        self.assertEqual(out['totals']['recycle'], 0)
        out = photo_org.dupes_change(self.job, {'action': 'best_all'})
        self.assertEqual(out['totals']['recycle'], 1)
        self.assertEqual(out['dupes']['summary']['by_you'], 1)

    def test_not_a_duplicate_survives_a_reanalysis(self):
        db.conn().execute("UPDATE analyses SET phash = (SELECT phash FROM analyses WHERE sha1 = ?) WHERE sha1 = ?", (f'{1:040x}', f'{2:040x}'))
        board.invalidate()
        v = photo_org.dupes_view(self.job)
        near = [g for g in v['groups'] if g['kind'] == 'near']
        self.assertEqual(len(near), 1)
        photo_org.dupes_change(self.job, {'action': 'not', 'sha1': near[0]['members'][1]['sha1']})
        board.invalidate()   # a re-analysis rebuilds everything from photos.db
        v = photo_org.dupes_view(self.job)
        self.assertEqual([g for g in v['groups'] if g['kind'] == 'near'], [])
        self.assertEqual(len(v['not_dupes']), 1)
        photo_org.dupes_change(self.job, {'action': 'undo_not', 'sha1': near[0]['members'][1]['sha1']})
        db.conn().execute("UPDATE analyses SET phash = ? WHERE sha1 = ?", (hashlib.sha256(f'{2:040x}'.encode()).digest(), f'{2:040x}'))

    def test_the_plan_follows_the_proposal_and_validates(self):
        d = board.data(self.job)
        pv = d.plan({}, commit=False, proposal=True)
        draft = d.plan({}, commit=True, proposal=True)['_draft']
        ops = draft['ops']
        self.assertTrue(any(o['op'] == 'recycle' for o in ops))
        self.assertTrue(all(o['dst'].startswith(FOLDER) or o['op'] == 'recycle' for o in ops))
        self.assertTrue(any('/Events/2024/' in o['dst'] for o in ops))
        self.assertTrue(draft['keep_groups'])
        plan.validate_draft(draft)
        self.assertEqual(pv['summary']['duplicates']['to'], 'recycle')
        prop = photo_org.proposal(self.job)
        self.assertEqual(len([o for o in ops if o['op'] == 'move']), prop['totals']['moves'])

    def test_facets_and_schemes(self):
        f = {x['key']: x for x in photo_org.facets(self.job)['facets']}
        self.assertEqual(f['event']['total'], 2)
        self.assertGreater(f['place']['total'], 100)
        self.assertEqual(f['place']['note'], 'Place names need the offline city list')
        s = photo_org.schemes(self.job)
        self.assertEqual(s['default'], 'trip_occasion')
        self.assertTrue(2 <= len(s['schemes']) <= 4)
        self.assertTrue(all(x['why'] for x in s['schemes']))


class ShootsDefaultTest(unittest.TestCase):
    def test_camera_shoots_apart_only_while_they_are_the_minority(self):
        self.assertEqual(photo_org.default_shoots(0.05), 'together')
        self.assertEqual(photo_org.default_shoots(0.3), 'apart')
        self.assertEqual(photo_org.default_shoots(0.9), 'together')   # a camera library: events, not one shoots folder


class SpeedTest(unittest.TestCase):
    """The hierarchy preview for 10k photos answers within 300 ms (WP-P2), once the analysed data is cached."""

    def test_preview_10k(self):
        from afs_worker import events as E, photo_structure as S
        recs = []
        base = dt.datetime(2019, 1, 1)
        for i in range(10_000):
            t = base + dt.timedelta(hours=7 * i)
            ev = {'id': f'e{i // 200:012x}', 'folder': f'Event {i // 200}', 'type': 'trip', 'start': base + dt.timedelta(hours=7 * (i // 200) * 200)} if i % 3 == 0 else None
            recs.append({'id': i, 'sha1': f'{i:040x}', 'size': 1000, 'taken': t, 'category': ['food', 'pets', 'nature'][i % 3],
                         'cat_name': ['Food', 'Pets', 'Nature'][i % 3], 'event': ev, 'make': 'Apple', 'model': 'iPhone', 'place': None})
        levels = S.scheme_catalog()['year_event']['levels']
        t0 = time.perf_counter()
        paths = S.compile(recs, levels, {})
        tree = S.tree(paths, {r['id']: r for r in recs})
        ms = (time.perf_counter() - t0) * 1000
        self.assertEqual(tree['count'], 10_000)
        self.assertLess(ms, 300)
        del E


if __name__ == '__main__':
    unittest.main()
