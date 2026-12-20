"""The attribute store and the extractor registry (Claude-first wave 1, WP-C1): provenance, precedence (the owner
always wins), hints never writing meaning facets, a moved file keeping its attributes, lazy recompute on a version bump.
Synthetic rows only."""
import importlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile

import numpy as np

TMP = tempfile.mkdtemp(prefix='afs-attr-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA, 'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402


def setUpModule():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    db.init()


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


def sha(n):
    return f'{n:040x}'


def add_file(path, sha1, name=None, meta=None, w=None, h=None, faces=None, category=None, source='zero-shot', conf=0.9, probs=None):
    c = db.conn()
    name = name or os.path.basename(path)
    c.execute('INSERT OR REPLACE INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              (path, os.path.dirname(path), name, 'image', 100, 0, sha1, json.dumps(meta or {}), db.now_ms()))
    c.execute('INSERT OR REPLACE INTO analyses (sha1, model, prep, width, height, aspect, faces, thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
              (sha1, 'test', 'p', w, h, (w or 1) / (h or 1), json.dumps(faces or []), db.now_ms()))
    if category:
        c.execute('INSERT OR REPLACE INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                  (sha1, category, category, conf, 0.5, source, json.dumps(probs or {category: conf}), '[]', 'v1'))


class Store(unittest.TestCase):
    def setUp(self):
        from afs_worker import attributes
        self.A = attributes
        db.conn().execute('DELETE FROM attrs')
        db.conn().execute('DELETE FROM facet_labels')

    def test_tables_and_view_exist(self):
        names = {r[0] for r in db.conn().execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")}
        self.assertTrue({'attrs', 'mentions', 'ctx', 'facet_labels', 'attr_best'} <= names)
        self.assertGreaterEqual(db.conn().execute('PRAGMA user_version').fetchone()[0], 3)

    def test_best_follows_precedence_and_the_owner_always_wins(self):
        s = sha(1)
        self.A.put(s, 'doc_type', 'receipt', extractor='zs', ver='1', source='zero_shot', privacy=1, conf=0.99)
        self.A.put(s, 'doc_type', 'invoice', extractor='hd', ver='1', source='head', privacy=1, conf=0.6)
        self.assertEqual(self.A.best(s, 'doc_type')['value'], 'invoice')   # head over zero-shot, whatever the confidence
        self.A.put(s, 'doc_type', 'bill', extractor='cl', ver='1', source='agent_review', privacy=1, conf=0.5)
        self.assertEqual(self.A.best(s, 'doc_type')['value'], 'bill')
        self.A.set_label(s, 'doc_type', 'statement', source='owner')
        self.assertEqual(self.A.best(s, 'doc_type')['value'], 'statement')
        self.assertEqual(self.A.best(s, 'doc_type')['source'], 'owner')

    def test_a_hint_never_writes_a_meaning_facet(self):
        with self.assertRaises(ValueError):
            self.A.put(sha(2), 'subject', 'screen.ui', extractor='x', ver='1', source='heuristic', privacy=0, role='hint')
        with self.assertRaises(ValueError):
            self.A.Extractor('bad', 1, ('subject',), lambda it: {}, role='hint')

    def test_a_moved_file_keeps_its_attributes(self):
        s = sha(3)
        add_file(os.path.join(SHARE, 'a', 'IMG_1.PNG'), s, w=1170, h=2532)
        self.A.put(s, 'doc_type', 'receipt', extractor='zs', ver='1', source='zero_shot', privacy=1)
        db.conn().execute('UPDATE files SET path = ?, dir = ? WHERE sha1 = ?', (os.path.join(SHARE, 'b', 'IMG_1.PNG'), os.path.join(SHARE, 'b'), s))
        it = self.A.Item.lookup(path=os.path.join(SHARE, 'b', 'IMG_1.PNG'))
        out = self.A.for_item(it, compute=False)
        self.assertEqual([r['value'] for r in out['attrs'] if r['key'] == 'doc_type'], ['receipt'])

    def test_a_version_bump_recomputes_only_that_extractor_lazily(self):
        calls = []
        x1 = self.A.register(self.A.Extractor('t_one', 1, ('t_one',), lambda it: calls.append('one') or {'t_one': 1}, families=('image',)))
        self.A.register(self.A.Extractor('t_two', 1, ('t_two',), lambda it: calls.append('two') or {'t_two': 2}, families=('image',)))
        try:
            s = sha(4)
            add_file(os.path.join(SHARE, 'IMG_4.JPG'), s)
            it = self.A.Item.lookup(sha1=s)
            self.A.ensure(it, only=('t_one', 't_two'))
            self.assertEqual(sorted(calls), ['one', 'two'])
            calls.clear()
            self.A.ensure(it, only=('t_one', 't_two'))
            self.assertEqual(calls, [], 'nothing recomputes while the versions match')
            self.A.REGISTRY['t_one'] = self.A.Extractor('t_one', 2, ('t_one',), lambda it: calls.append('one') or {'t_one': 11}, families=('image',))
            self.assertTrue(any(r['stale'] for r in self.A.get(s, 't_one')), 'the old value is marked stale, not deleted')
            self.assertEqual(calls, [], 'a version bump alone computes nothing (lazy)')
            self.A.ensure(it, only=('t_one', 't_two'))
            self.assertEqual(calls, ['one'], 'only the bumped extractor ran')
            self.assertEqual(self.A.best(s, 't_one')['value'], 11)
            self.assertEqual(self.A.best(s, 't_two')['value'], 2)
        finally:
            self.A.REGISTRY.pop('t_one', None)
            self.A.REGISTRY.pop('t_two', None)
            del x1


if __name__ == '__main__':
    unittest.main()
