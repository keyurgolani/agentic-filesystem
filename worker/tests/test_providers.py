"""The provider registry (WP6): no provider at all degrades to rules only (the phase 2 bug: the model
failed to load with IMMICH_ML_URL empty), the Immich adapter returns exactly what the phase 1 client
returned, the active photo space moves only when it holds no analyses (else it waits for a
re-embed), text vectors are cached per space, and Ollama cloud models are excluded. Stdlib + numpy."""
import importlib
import json
import os
import sys
import tempfile
import unittest

import numpy as np

TMP = tempfile.mkdtemp(prefix='afs-prov-')
DATA = os.path.join(TMP, 'data')
MODELS = os.path.join(TMP, 'models')
os.makedirs(DATA)
os.makedirs(MODELS)
ENV = {'DATA_DIR': DATA, 'AFS_MODELS_DIR': MODELS}
os.environ.update(ENV)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402


def use_own_env():
    os.environ.update(ENV)
    importlib.reload(config)
    from afs_worker import db
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    db.init()


def unit(i, d=8):
    v = np.zeros(d, np.float32)
    v[i % d] = 1
    return v


class NoProviders(unittest.TestCase):
    def setUp(self):
        use_own_env()
        from afs_worker import db, providers
        db.conn().execute("DELETE FROM meta WHERE key = 'photos.space'")
        providers.REGISTRY.invalidate()
        self.p = providers

    def test_nothing_configured_degrades(self):
        """With AFS_IMMICH_ML_URL empty and no model installed, the classifier still loads (rules only)."""
        self.assertIsNone(self.p.REGISTRY.resolve('embed.image'))
        self.assertIsNone(self.p.space())
        from afs_worker.model import Model
        m = Model()
        m.load()
        self.assertTrue(m.ready)
        self.assertIsNone(m.C)
        self.assertIn('Settings -> Tools', m.degraded)
        out = m.classify(np.zeros((2, 1), np.float32), [
            {'name': 'Screenshot_20240101-101010.png', 'meta': {}, 'width': 1080, 'height': 2400},
            {'name': 'IMG_0001.JPG', 'meta': {'make': 'Apple'}, 'width': 4032, 'height': 3024}])
        self.assertEqual(out[0]['category'], 'unsure', 'a form rule alone never places a photo (S1)')
        self.assertEqual((out[0]['suggestion'], out[0]['source']), ('screenshots', 'rule'))
        self.assertEqual(out[1]['category'], 'unsure')
        self.assertEqual(out[1]['source'], 'no-model')
        with self.assertRaises(self.p.NoProvider):
            m.text_vector('dog at the beach')
        st = self.p.capabilities()
        self.assertTrue(st['capabilities']['embed.image']['missing'])
        self.assertIn('siglip2-so400m-384', st['capabilities']['embed.image']['recommendations'])
        self.assertNotIn('sface-2021dec', st['capabilities']['face.embed'].get('recommendations') or [])


class ImmichAdapter(unittest.TestCase):
    def setUp(self):
        use_own_env()
        from afs_worker import db, ml, providers
        self.ml, self.p, self.db = ml, providers, db
        db.conn().execute("DELETE FROM meta WHERE key = 'photos.space'")
        db.conn().execute('DELETE FROM analyses')
        db.conn().execute('DELETE FROM text_vecs')
        config.IMMICH_ML_URL = 'http://immich-ml.example:3003'
        self.calls = []
        vec = list(np.linspace(-1, 1, 16))

        def fake_request(base, method, path, body=None, headers=None, retries=2):
            self.calls.append((base, method, path))
            if path == '/ping':
                return b'pong'
            if b'textual' in (body or b''):
                return json.dumps({'clip': json.dumps(list(np.linspace(1, 2, 16)))}).encode()
            return json.dumps({'clip': json.dumps(vec), 'imageWidth': 1000, 'imageHeight': 500,
                               'facial-recognition': [{'boundingBox': {'x1': 100, 'y1': 50, 'x2': 300, 'y2': 250}, 'score': 0.91}]}).encode()
        self.saved = ml._request
        ml._request = fake_request
        providers.REGISTRY.invalidate()

    def tearDown(self):
        self.ml._request = self.saved
        config.IMMICH_ML_URL = ''
        self.p.REGISTRY.invalidate()

    def test_same_output_as_phase1_client(self):
        sp = self.p.space()
        self.assertEqual(sp, f'immich:{config.CLIP_MODEL}:p1')
        v_new, f_new = self.p.embed_image(b'jpeg')
        v_old, f_old = self.ml.predict_image(b'jpeg', faces=True)   # the phase 1 client, unchanged
        np.testing.assert_array_equal(v_new, v_old)
        self.assertEqual(f_new, f_old)
        self.assertEqual(f_new, [[0.1, 0.1, 0.3, 0.5, 0.91]])
        off = self.p.REGISTRY.resolve('face.detect')
        self.assertEqual(off['provider'], 'immich-ml')
        self.assertIn('non-commercial', off['licence'])

    def test_text_cache_per_space(self):
        sp = self.p.space()
        a = self.p.embed_text(['a dog'], sp)['a dog']
        n = len(self.calls)
        b = self.p.embed_text(['a dog'], sp)['a dog']
        self.assertEqual(len(self.calls), n, 'second call is served from text_vecs')
        np.testing.assert_allclose(a, b, atol=1e-3)
        rows = self.db.conn().execute('SELECT model FROM text_vecs').fetchall()
        self.assertEqual({r[0] for r in rows}, {sp})

    def test_space_moves_only_when_empty(self):
        from afs_worker import providers as P
        sp = P.space()
        other = 'onnx:google/siglip2-x@abc:fp16:p1'
        orig = P.resolved_space
        try:
            P.resolved_space = lambda: other
            self.assertEqual(P.space(), other, 'nothing analysed yet: the new space is taken at once')
            P.set_space(sp)
            self.db.conn().execute("INSERT INTO analyses (sha1, model, prep, vec, created_at) VALUES ('a', ?, ?, x'00', 0)",
                                   (sp, config.PREP_VERSION))
            self.assertEqual(P.space(), sp, 'with analyses the space waits for a re-embed')
            self.assertEqual(P.pending_space(), other)
        finally:
            P.resolved_space = orig


class Migration(unittest.TestCase):
    def test_phase1_rows_move_to_the_immich_space(self):
        import sqlite3
        from afs_worker import db
        fp = os.path.join(TMP, 'old.db')
        c = sqlite3.connect(fp, isolation_level=None)
        c.executescript(db.SCHEMA)
        c.execute("INSERT INTO analyses (sha1, model, prep, vec, created_at) VALUES ('s', 'ViT-SO400M-16-SigLIP2-384__webli', 'v1', x'01', 0)")
        c.execute("INSERT INTO text_vecs (text, model, vec) VALUES ('t', 'ViT-SO400M-16-SigLIP2-384__webli', x'01')")
        c.execute('PRAGMA user_version = 0')
        db.migrate(c)
        db.migrate(c)   # idempotent
        self.assertEqual(c.execute('SELECT model FROM analyses').fetchone()[0], 'immich:ViT-SO400M-16-SigLIP2-384__webli:p1')
        self.assertEqual(c.execute('SELECT model FROM text_vecs').fetchone()[0], 'immich:ViT-SO400M-16-SigLIP2-384__webli:p1')
        self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0], len(db.MIGRATIONS))


class OllamaRemote(unittest.TestCase):
    def setUp(self):
        use_own_env()
        from afs_worker import providers
        self.p = providers
        self.saved = providers.OLLAMA.tags
        providers.OLLAMA.tags = lambda max_age=60: [
            {'name': 'gemma4:12b', 'capabilities': ['completion', 'vision']},
            {'name': 'kimi-k2.5:cloud', 'capabilities': ['completion'], 'remote_host': 'https://ollama.com:443'},
            {'name': 'bge-m3:567m', 'capabilities': ['embedding']}]
        providers.REGISTRY.invalidate()

    def tearDown(self):
        self.p.OLLAMA.tags = self.saved
        config.ALLOW_REMOTE = False
        self.p.REGISTRY.invalidate()

    def test_cloud_models_are_remote_and_excluded(self):
        ms = {m['name']: m for m in self.p.OLLAMA.models()}
        self.assertTrue(ms['kimi-k2.5:cloud']['remote'])
        self.assertTrue(ms['kimi-k2.5:cloud']['excluded'])
        llm = [o for o in self.p.REGISTRY.offers(max_age=0) if o['cap'] == 'llm.chat']
        cloud = next(o for o in llm if o['model'] == 'kimi-k2.5:cloud')
        self.assertFalse(cloud['local'])
        self.assertFalse(self.p.REGISTRY.usable(cloud))
        self.assertEqual(self.p.REGISTRY.resolve('llm.chat', prefer='kimi-k2.5:cloud'), None)
        self.assertEqual(self.p.REGISTRY.resolve('embed.text.doc')['model'], 'bge-m3:567m')


if __name__ == '__main__':
    unittest.main()
