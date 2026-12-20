"""Live evaluation and drift (Claude-first wave 4, WP-C13b) on synthetic items: the owner correcting what a facet decided
is a correction against it (a label that differs from the reading); corrections per 100 items per organization; a facet
corrected in more than 5 % of the items of the last two organizations is demoted (auto becomes assume for photos, review
for documents) and lifted again when it holds; and the text's document vote sends a capture whose words read as a
document (document words and an amount) to review instead of a folder. Stdlib and numpy only."""
import importlib
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-drift-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
SAVED_ENV = {k: os.environ.get(k) for k in ('NAS_ROOTS', 'AFS_VOLUMES', 'DATA_DIR')}

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402


def setUpModule():
    os.environ.update({'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA})
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    import contextlib
    import io
    with contextlib.redirect_stdout(io.StringIO()):
        db.init()


def tearDownModule():
    for k, v in SAVED_ENV.items():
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


def add_items(folder, n, prefix):
    os.makedirs(os.path.join(SHARE, folder), exist_ok=True)
    shas = []
    for i in range(n):
        p = os.path.join(SHARE, folder, f'{prefix}-{i}.pdf')
        sha = f'{prefix}{i:04d}'.ljust(40, '0')[:40]
        db.conn().execute("INSERT OR REPLACE INTO files (path, dir, name, kind, size, mtime, sha1, seen_at) VALUES (?, ?, ?, 'other', 1, 0, ?, 0)",
                          (p, os.path.dirname(p), os.path.basename(p), sha))
        shas.append(sha)
    return shas


class Drift(unittest.TestCase):
    def test_corrections_and_demotion(self):
        from afs_worker import drift
        from afs_worker.attributes import put, set_label
        a = add_items('A', 20, 'aa')
        b = add_items('B', 20, 'bb')
        for s in a + b:
            put(s, 'doc_type', 'finance.receipt', extractor='docs', ver='1', source='head', privacy=1, conf=0.95)
        set_label(a[0], 'doc_type', 'finance.receipt', source='owner')          # agrees: no correction
        set_label(a[1], 'doc_type', 'finance.statement', source='owner')        # corrects the reading
        set_label(a[2], 'doc_type', 'finance.statement', source='agent')        # an agent's label: not the owner's correction
        sa = drift.org_stats([os.path.join(SHARE, 'A')], 'o0000000000a1')
        self.assertEqual((sa['items'], sa['corrections'], sa['per_100']), (20, 1, 5.0))
        self.assertEqual(sa['by_facet']['doc_type']['n'], 1)
        orgs = [{'id': 'o0000000000b1', 'folders': [os.path.join(SHARE, 'B')]}, {'id': 'o0000000000a1', 'folders': [os.path.join(SHARE, 'A')]}]
        st = drift.update(orgs)
        self.assertFalse(st['doc_type']['demoted'], '1 in 40: under 5 %')
        for s in b[:3]:
            set_label(s, 'doc_type', 'work.letter', source='owner')
        st = drift.update(orgs)
        self.assertEqual(st['doc_type']['rate'], 0.1)
        self.assertTrue(st['doc_type']['demoted'], '4 in 40 over the last two organizations: demoted')
        self.assertTrue(drift.demoted('doc_type'))
        self.assertFalse(drift.update(orgs[:1])['doc_type']['demoted'], 'one organization is not enough to judge')

    def test_bands_follow_drift_and_the_document_vote(self):
        from afs_worker import drift
        from afs_worker.attributes import subject
        pred = {'category': 'screenshots', 'confidence': 0.8, 'margin': 0.3, 'source': 'screen', 'probs': {'screenshots': 0.8, 'docs': 0.1}}
        doc_text = {'lines': 30, 'ratio': 0.2, 'conf': 0.85, 'low_conf_share': 0.1, 'cues': {'doc': 4, 'money': 2, 'ui': 0, 'chat': 0}}
        self.assertEqual(subject.band_of(pred, 'screenshot', doc_text), 'review', 'words of a document, read as a screen: review')
        self.assertNotEqual(subject.band_of({**pred, 'confidence': 0.95}, 'screenshot', doc_text), 'review', 'a confident screen reading stays')
        self.assertNotEqual(subject.band_of(pred, 'screenshot', {**doc_text, 'cues': {'doc': 4, 'money': 2, 'ui': 5}}), 'review', 'an app screen with prices stays')
        auto = {'category': 'family', 'confidence': 0.99, 'margin': 0.5, 'source': 'zero_shot', 'probs': {}}
        self.assertEqual(subject.band_of(auto), 'auto')
        db.conn().execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('drift:category', '{\"demoted\": true, \"rate\": 0.08}')")
        drift._cache['at'] = 0
        self.assertEqual(subject.band_of(auto), 'assume', 'a demoted facet places at assume')
        db.conn().execute("DELETE FROM meta WHERE key = 'drift:category'")
        drift._cache['at'] = 0


if __name__ == '__main__':
    unittest.main()
