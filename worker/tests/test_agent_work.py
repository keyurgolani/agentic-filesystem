"""The agent's placing tasks on the worker (Claude-first wave 3, WP-C7 to WP-C9): review batches from the review band,
hardest first, never sensitive items; blind audit batches that never show their labels; labels and verdicts resolved by
tile or id within the organization's batches (an owner's label is never overwritten); verdict outcomes (auto, label, ask,
sensitive); the audit score with its Wilson interval; measured difficulty; the structure stored for the proposals.
Synthetic files only."""
import importlib
import json
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-awork-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA, 'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402

ORG = 'o0123456789ab'
LIB = os.path.join(SHARE, 'lib')


def setUpModule():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    db.init()
    import hashlib
    c = db.conn()
    os.makedirs(os.path.join(LIB, 'Phone'))
    for i in range(30):
        p = os.path.join(LIB, 'Phone', f'IMG_{i:04d}.PNG')
        data = f'image {i}'.encode() * 50
        with open(p, 'wb') as f:
            f.write(data)
        sha = hashlib.sha1(data).hexdigest()
        c.execute('INSERT INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
                  (p, os.path.dirname(p), os.path.basename(p), 'image', len(data), 0, sha, '{}'))
        hard = i < 12
        c.execute('INSERT INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                  (sha, 'screenshots' if i % 2 else 'memes', 'screenshots', 0.55 if hard else 0.99, 0.02 + i / 1000 if hard else 0.9,
                   'zero-shot' if hard else 'head', json.dumps({'screenshots': 0.55, 'memes': 0.4} if hard else {'screenshots': 0.99}), '[]', 'v1'))
    # the owner already labelled one of the hard ones: it is never reviewed
    c.execute("INSERT INTO labels (sha1, category, source, created_at) SELECT sha1, 'family', 'review', 0 FROM files WHERE name = 'IMG_0000.PNG'")


def tearDownModule():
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


class Batches(unittest.TestCase):
    def test_review_audit_labels_verdicts(self):
        from afs_worker import agent_frame, agent_work
        rb = agent_work.review_batch(ORG, [LIB], (), 'image', 8)
        self.assertEqual(len(rb['items']), 8)
        self.assertGreater(rb['left'], 0)
        names = [x['name'] for x in rb['items']]
        self.assertNotIn('IMG_0000.PNG', names, 'the owner labelled it: not reviewed')
        self.assertTrue(all(x['label'] for x in rb['items']), 'a review shows the proposed label')
        self.assertIn('agreement', rb['difficulty'])
        # verdicts: by tile; a typed path is impossible (the schema), an item of another batch is refused
        model = {'provider': 'claude-code', 'model': 'sonnet'}
        v = agent_work.verdicts(ORG, {'batch': rb['id'], 'model': model, 'verdicts': [
            {'item': 1, 'verdict': 'ok'}, {'item': 2, 'verdict': 'change', 'value': 'moment.people', 'reason': 'a family photo'},
            {'item': 3, 'verdict': 'unsure'}, {'item': 4, 'verdict': 'sensitive'}, {'item': 99, 'verdict': 'ok'}]})
        self.assertEqual(v['effect'], {'auto': 1, 'label': 1, 'ask': 1, 'sensitive': 1, 'refused': 1})
        lab = db.conn().execute("SELECT f.name, l.value, l.source FROM facet_labels l JOIN files f ON f.sha1 = l.sha1 WHERE l.facet = 'category' ORDER BY f.name").fetchall()
        self.assertIn(('family',), [(r['value'],) for r in lab], 'the change is a training label (moment.people -> family)')
        self.assertTrue(all(r['source'] == 'agent' for r in lab))
        # the next review batch skips the reviewed ones
        rb2 = agent_work.review_batch(ORG, [LIB], (), 'image', 8)
        self.assertFalse(set(x['name'] for x in rb2['items']) & set(names[:4]))
        # a blind audit: no label shown, not even through the batch
        ab = agent_work.audit_batch(ORG, [LIB], (), n=10, seed=1)
        self.assertTrue(ab['blind'])
        self.assertTrue(all(x['label'] is None for x in ab['items']))
        self.assertNotIn('proposed', ab)
        props = json.loads(db.conn().execute('SELECT summary FROM agent_batches WHERE id = ?', (ab['id'],)).fetchone()['summary'])['proposed']
        vs = []
        for i in range(1, 11):
            right = props[str(i)]['value']
            vs.append({'item': i, 'verdict': 'change', 'value': right if i <= 9 else ('memes' if right != 'memes' else 'screenshots'), 'reason': 'what it shows'})
        a = agent_work.verdicts(ORG, {'batch': ab['id'], 'blind': True, 'model': model, 'verdicts': vs})
        self.assertEqual((a['audit']['checked'], a['audit']['right']), (10, 9))
        lo, hi = a['audit']['interval']
        self.assertTrue(lo < 0.9 < hi)
        res = agent_work.results(ORG)
        self.assertEqual(res['review']['reviewed'], 4)
        self.assertEqual(res['audit']['right'], 9)
        self.assertRegex(res['audit']['line'], r'^9 of 10 checked placements were right')
        # labels by tile on a sample batch
        s = agent_frame.sample(ORG, [LIB], 'label', family='image', n=6)
        out = agent_work.labels(ORG, {'batch': s['id'], 'facet': 'subject', 'model': model, 'labels': [
            {'item': 1, 'value': 'forward'}, {'item': 2, 'value': 'screen.ui'}, {'item': 3, 'value': 'moment.people', 'unsure': True},
            {'item': '#999999', 'value': 'forward'}]})
        self.assertEqual(out['accepted'], 2)
        self.assertEqual(len(out['rejected']), 2)
        # an owner's label is never overwritten by an agent's
        from afs_worker.attributes import heads
        owner = db.conn().execute("SELECT sha1 FROM files WHERE name = 'IMG_0000.PNG'").fetchone()['sha1']
        from afs_worker.attributes import set_label
        set_label(owner, 'category', 'memes', source='agent')
        self.assertEqual(heads.labels('category')[owner], ('family', 'owner'))

    def test_wilson(self):
        from afs_worker import agent_work
        lo, hi = agent_work.wilson(96, 100)
        self.assertAlmostEqual(lo, 0.902, places=2)
        self.assertAlmostEqual(hi, 0.984, places=2)
        self.assertIsNone(agent_work.wilson(0, 0))

    def test_structure_is_stored_for_the_folders(self):
        from afs_worker import agent_work, composer, files_org, files_proposal
        files_org.init()
        agent_work.set_structure(ORG, [LIB], composer.PERSON_FIRST, [composer.HOUSEHOLD])
        self.assertEqual(files_proposal.recipe_for(LIB)['recipe'], 'person-first-v1')
        g = agent_work.get_structure([LIB])
        self.assertTrue(g['chosen'])
        self.assertEqual(g['alternatives'][0]['recipe'], 'household-v1')


if __name__ == '__main__':
    unittest.main()
