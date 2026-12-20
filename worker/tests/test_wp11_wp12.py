"""WP11 and WP12: a tree with a git repo, a project with node_modules, a Lightroom catalog and `Backup (1)`
duplicates gets no op inside any unit; the keeper invariant holds for every combination of accepted cards; a
dismissed card is a negative rule (rule.v1 kind dismiss) and stays dismissed after a re-run with one file
changed; the suggestion and question generators are registries; scores order a fixed set of questions the
same way every time (golden); no question is asked for a decision a rule covers; F7 (same project), F9 (name a
cluster, with the suggested structure) and P2 (name an event). Stdlib only (numpy for F9's clustering)."""
import datetime as dt
import importlib
import itertools
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-wp11-')
SHARE = os.path.join(TMP, 'nas', 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
os.environ.update(ENV)
from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, files_org, integrations, questions, suggestions  # noqa: E402

ROOT = os.path.join(SHARE, 'inbox')


def w(rel, content=None, mtime=None):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if content is not None else os.urandom(5000))
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


def run(folder=ROOT, options='{}'):
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, ?)", (folder, options)).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid, files_org.ORGANIZER.get(rid, with_ops=True)


def fresh_env():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    integrations.set_state({'integrations': [], 'protections': {'owned': [], 'in_use': []}})


class Units(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        same = [os.urandom(7000) for _ in range(4)]
        for i, c in enumerate(same):
            w(f'Backup/doc{i}.pdf', c)
            w(f'Backup (1)/doc{i}.pdf', c)
        w('Backup (1)/extra.txt')
        w('repo/.git/HEAD', b'ref: refs/heads/main\n')
        w('repo/copy-of-doc0.pdf', same[0])                      # identical to Backup/doc0.pdf, but inside a repo
        w('site/package.json', b'{}')
        w('site/package-lock.json', b'{}')
        w('site/node_modules/x/index.js', same[1])               # identical, inside a project
        w('Photos 2019/Catalog.lrcat', os.urandom(3000))
        w('Photos 2019/Catalog Previews.lrdata/x.lrprev', same[2])
        w('Photos 2019/img/IMG_1.jpg', same[3])
        for i in range(6):
            w(f'junk{i}/.DS_Store', b'\0' * 100)
        fresh_env()
        db.init()
        files_org.init()
        cls.rid, cls.res = run()

    def test_no_op_inside_a_unit(self):
        units = {os.path.relpath(u['path'], ROOT): u['kind'] for u in self.res['result']['units']}
        self.assertEqual(units.get('repo'), 'git repo')
        self.assertEqual(units.get('site'), 'project')
        self.assertEqual(units.get('Photos 2019'), 'Lightroom catalog')
        touched = [o.get('src') or o.get('path') for c in self.res['result']['cards'] for o in c['ops']]
        for u in ('repo', 'site', 'Photos 2019'):
            self.assertFalse([x for x in touched if x and x.startswith(os.path.join(ROOT, u) + '/')], u)
        self.assertIn('contained', {c['type'] for c in self.res['result']['cards']}, 'Backup (1) is mostly inside Backup')

    def test_keeper_invariant_holds_for_every_combination_of_cards(self):
        cards = [c for c in self.res['result']['cards'] if c['ops']]
        self.assertGreaterEqual(len(cards), 3)
        from afs_apply.validate import keepers_left
        from afs_apply.plan import derive
        for n in range(1, len(cards) + 1):
            for combo in itertools.combinations(cards, n):
                for c in cards:
                    files_org.ORGANIZER.set_card(self.rid, c['id'], state='accepted' if c in combo else 'open')
                try:
                    p = files_org.ORGANIZER.build_plan(self.rid, commit=True)['_draft']
                except ValueError as e:
                    self.assertNotIn('copy in duplicate group', str(e))
                    continue
                d = derive(dict(p))
                recycled = [o['src'] for o in p['ops'] if o['op'] == 'recycle']
                self.assertEqual(keepers_left(d, recycled), [], [c['type'] for c in combo])
        for c in cards:
            files_org.ORGANIZER.set_card(self.rid, c['id'], state='open')

    def test_dismissal_is_a_negative_rule_that_sticks_with_one_file_changed(self):
        junk = next(c for c in self.res['result']['cards'] if c['type'] == 'junk')
        files_org.ORGANIZER.set_card(self.rid, junk['id'], state='dismissed')
        r = [x for x in questions.list_rules('files') if x['key'] == 'dismiss:junk']
        self.assertEqual(len(r), 1)
        self.assertEqual(r[0]['v1']['kind'], 'dismiss')
        self.assertEqual(r[0]['v1']['locations'], [ROOT])
        os.remove(os.path.join(ROOT, 'junk5', '.DS_Store'))      # one member gone: Jaccard 5/6
        _, res = run()
        self.assertEqual(next(c for c in res['result']['cards'] if c['type'] == 'junk')['state'], 'dismissed')
        questions.forget(r[0]['id'])
        _, res = run()
        self.assertEqual(next(c for c in res['result']['cards'] if c['type'] == 'junk')['state'], 'open', 'Forget brings it back')

    def test_registries(self):
        ids = [g['id'] for g in suggestions.generators()]
        self.assertEqual(ids[:3], ['duplicates', 'archive', 'wrappers'])
        self.assertIn('structure', ids)
        self.assertTrue({'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'P1', 'P2', 'P3', 'P4', 'P5'} <= set(questions.GENERATORS))


class Scores(unittest.TestCase):
    def test_golden_order(self):
        fresh_env()
        db.init()
        questions.init()
        db.conn().execute("DELETE FROM questions")
        base = dict(source='files', organizer='files', type='single', options=[{'value': 'a', 'label': 'A'}, {'value': 'b', 'label': 'B'}], prompt='?')
        qs = [
            dict(base, key='g1', template='F1', n=400, uncertainty=1.0, risk=1.0, reach=4),    # scope: 34.6
            dict(base, key='g2', template='F5', n=40, uncertainty=0.9, risk=2.0, reach=1.5),   # keeper, unlocks recycling: 14.5
            dict(base, key='g3', template='F2', n=12, uncertainty=0.8, risk=1.0, reach=3),     # grouping: 8.9
            dict(base, key='g4', template='F9', n=14, uncertainty=0.8, risk=1.0, reach=2),     # name a cluster: 6.2
            dict(base, key='g5', template='F6', n=2, uncertainty=0.9, risk=1.0, reach=1),      # versions: 1.4
            dict(base, key='g6', template='F7', n=2, uncertainty=0.8, risk=1.0, reach=1.5),    # same project: 1.9
            dict(base, key='g7', template='F3', n=3, uncertainty=0.6, risk=2.0, reach=1, type='text'),  # typing costs 3: 0.8
            dict(base, key='g8', template='F8', n=1, uncertainty=0.5, risk=1.0, reach=1),      # below the floor: 0.5
        ]
        questions.upsert(qs)
        st = questions.stack(limit=50)
        self.assertEqual([q['key'] for q in st['questions']], ['g1', 'g2', 'g3', 'g4', 'g6', 'g5', 'g7'])
        self.assertEqual(len(questions.stack(limit=3)['questions']), 3, 'the session budget')
        db.conn().execute("DELETE FROM questions")


class Templates(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fresh_env()
        db.init()
        files_org.init()

    def test_f7_same_project_and_no_question_once_a_rule_decides(self):
        root = os.path.join(SHARE, 'code')
        for rel, t in (('ThrottlingLibrary/package.json', 1700000000), ('archive/throttling-old/package.json', 1500000000)):
            p = os.path.join(root, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            open(p, 'w').write('{}')
            os.utime(os.path.dirname(p), (t, t))
        rid, res = run(root)
        qs = [q for q in questions.stack(limit=50)['questions'] if q['template'] == 'F7']
        self.assertEqual(len(qs), 1)
        questions.answer(qs[0]['id'], 'same')
        rid, res = run(root)
        rel = next(c for c in res['result']['cards'] if c['type'] == 'related')
        mv = [o for o in rel['ops'] if o['op'] == 'move'][0]
        self.assertEqual(mv['src'], os.path.join(root, 'archive', 'throttling-old'))
        self.assertEqual(mv['dst'], os.path.join(root, '_versions', 'throttling-old'))
        self.assertFalse([q for q in questions.stack(limit=50)['questions'] if q['template'] == 'F7'], 'a rule decides it now')

    def test_f9_names_a_cluster_for_the_suggested_structure(self):
        import numpy as np
        root = os.path.join(SHARE, 'scans')
        for i in range(5):
            p = os.path.join(root, f'tax return 2023 part{i}.txt')
            os.makedirs(root, exist_ok=True)
            open(p, 'w').write('w2 1099 deduction')
        for i in range(5):
            open(os.path.join(root, f'holiday photo list {i}.txt'), 'w').write('beach sunset')

        def embed(texts):
            return [np.array([1.0, 0.0]) if 'tax' in t else np.array([0.0, 1.0]) for t in texts]
        from afs_worker import providers, structure
        saved = (providers.embed_doc, providers.REGISTRY.resolve)
        providers.embed_doc = embed
        providers.REGISTRY.resolve = lambda cap, prefer=None: {'provider': 'test', 'model': 'm'} if cap == 'embed.text.doc' else saved[1](cap, prefer)
        try:
            rid, res = run(root, '{"structure": true}')
            f9 = sorted((q for q in questions.stack(limit=50)['questions'] if q['template'] == 'F9'), key=lambda q: q['prompt'])
            self.assertEqual(len(f9), 2)
            tax = next(q for q in f9 if 'tax' in q['prompt'])
            self.assertEqual(tax['type'], 'name')
            questions.answer(tax['id'], 'Taxes 2023')
            other = next(q for q in f9 if q is not tax)
            questions.answer(other['id'], '__none')
            rid, res = run(root, '{"structure": true}')
            card = next(c for c in res['result']['cards'] if c['type'] == 'structure')
            self.assertEqual({o['dst'].split('/')[-2] for o in card['ops'] if o['op'] == 'move'}, {'Taxes 2023'})
            self.assertEqual(sum(1 for o in card['ops'] if o['op'] == 'move'), 5)
            self.assertFalse([q for q in questions.stack(limit=50)['questions'] if q['template'] == 'F9'], 'decided: not asked again')
            # Off by default: no structure card without the option.
            rid, res = run(root)
            self.assertNotIn('structure', {c['type'] for c in res['result']['cards']})
        finally:
            providers.embed_doc, providers.REGISTRY.resolve = saved

    def test_p2_events(self):
        t0 = dt.datetime(2019, 3, 12, 9)
        photos = [{'id': i, 'sha1': f'{i:040x}', 'path': f'/p/{i}.jpg', 'category': 'travel', 'taken': t0 + dt.timedelta(hours=2 * i)} for i in range(20)]
        photos += [{'id': 100 + i, 'sha1': f'{100 + i:040x}', 'path': f'/p/s{i}.png', 'category': 'screenshots', 'taken': t0 + dt.timedelta(hours=i)} for i in range(20)]
        photos += [{'id': 200, 'sha1': f'{200:040x}', 'path': '/p/late.jpg', 'category': 'family', 'taken': t0 + dt.timedelta(days=30)}]
        ev = questions.photo_events(photos)
        self.assertEqual(len(ev), 1)
        self.assertEqual(len(ev[0][0]), 20, 'screenshots and a lone later photo are not part of it')
        self.assertEqual(questions._span(ev[0][1], ev[0][2]), '12–13 Mar 2019')


if __name__ == '__main__':
    unittest.main()
