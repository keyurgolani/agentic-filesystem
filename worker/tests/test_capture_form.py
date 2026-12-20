"""Capture form is a hint (Claude-first wave 1, WP-C2): its signals, the status-bar band, the 0.15 bound on what it
can move (S3), a phone-size PNG of a family photo filed by what it shows and never by the form alone (S1, S4).
Synthetic vectors and images only."""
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

TMP = tempfile.mkdtemp(prefix='afs-form-')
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


class CaptureFormIsAHint(unittest.TestCase):
    def test_signals(self):
        from afs_worker.attributes import Item, form
        f = lambda **kw: form.capture_form(Item(**kw))[0]
        self.assertEqual(f(name='IMG_0001.PNG', meta={'uc': 'screenshot'}, width=1170, height=2532), 'screenshot')
        self.assertEqual(f(name='Screenshot 2024-01-01 at 10.00.00.png', width=2880, height=1800), 'screenshot')
        self.assertEqual(f(name='IMG_0002.PNG', width=1170, height=2532), 'screenshot')
        self.assertEqual(f(name='IMG_0003.JPG', meta={'make': 'Apple', 'dto': '2024:01:01 10:00:00'}, width=4032, height=3024), 'camera')
        self.assertEqual(f(name='IMG-20240101-WA0007.jpg', width=1200, height=1600), 'chat_received')
        self.assertEqual(f(name='IMG_0004.JPG', meta={'make': 'Apple', 'sw': 'Adobe Lightroom'}, width=4032, height=3024), 'edited_export')
        weak = form.capture_form(Item(name='IMG_0002.PNG', width=1170, height=2532))[1]
        strong = form.capture_form(Item(name='IMG_0001.PNG', meta={'uc': 'screenshot'}, width=1170, height=2532))[1]
        self.assertLess(weak, strong)

    def test_ui_band(self):
        from PIL import Image
        from afs_worker.attributes import form
        im = Image.new('RGB', (118, 256), (250, 250, 250))
        for x in range(4, 30, 6):
            im.putpixel((x, 4), (0, 0, 0))
        im.paste((40, 120, 200), (0, 10, 118, 256))
        fp = os.path.join(TMP, 'band.png')
        im.save(fp)
        self.assertGreaterEqual(form.ui_band(fp)['top'], 0.6)
        photo = Image.fromarray((np.random.default_rng(0).random((256, 118, 3)) * 255).astype('uint8'))
        photo.save(fp)
        self.assertLess(form.ui_band(fp)['top'], 0.3)

    def test_the_hint_moves_a_probability_by_at_most_0_15(self):
        """S3: the screenshot prior is a logit nudge; softmax keeps any probability change under nudge / 4."""
        from afs_worker import classify
        from afs_worker.attributes import form
        self.assertLessEqual(classify.SCREEN['prior'] / 4, form.FORM_HINT_MAX)
        rng = np.random.default_rng(1)
        worst = 0.0
        for _ in range(2000):
            z = rng.normal(0, 3, 6)
            p0 = classify.softmax(z)
            z2 = z.copy()
            z2[0] += classify.SCREEN['prior']
            worst = max(worst, float(np.abs(classify.softmax(z2) - p0).max()))
        self.assertLessEqual(worst, form.FORM_HINT_MAX)


class FormNeverPlaces(unittest.TestCase):
    """S1: a phone-size PNG of a family photo is filed by what it shows; without an image model the form rule only suggests."""

    def setUp(self):
        from afs_worker import classify
        from afs_worker.model import Model
        self.classify = classify
        self.m = Model()
        cats = [{'key': k, 'name': n, 'description': d, 'prompts': p} for k, n, d, p in classify.DEFAULT_CATEGORIES]
        self.m.categories, self.m.keys = cats, [c['key'] for c in cats]
        rng = np.random.default_rng(3)
        texts = [p for c in cats for p in c['prompts']] + classify.screen_texts() + ['a photo of x']
        D = 64
        base = {k: rng.normal(size=D) for k in self.m.keys}
        vecs = {}
        for c in cats:
            for p in c['prompts']:
                v = base[c['key']] + rng.normal(scale=0.05, size=D)
                vecs[p] = (v / np.linalg.norm(v)).astype(np.float32)
        for k, ps in classify.SCREEN_PROMPTS.items():
            for p in ps:
                v = base[k] + rng.normal(scale=0.05, size=D)
                vecs[p] = (v / np.linalg.norm(v)).astype(np.float32)
        vecs['a photo of x'] = np.ones(D, np.float32) / np.sqrt(D)
        self.base = base
        self.m.C = classify.class_matrix(cats, vecs)
        self.m.S_keys, self.m.S = classify.screen_matrix(cats, vecs, self.m.C)
        self.m.terms = ['x']
        self.m.T = np.stack([vecs['a photo of x']])
        self.m.version = 't'

    def family_vec(self):
        v = self.base['family'] / np.linalg.norm(self.base['family'])
        return v.astype(np.float32)

    def test_a_phone_size_png_of_a_family_photo_goes_with_the_photos(self):
        it = {'name': 'IMG_0007.PNG', 'meta': {}, 'width': 1170, 'height': 2532, 'faces': [[0.3, 0.2, 0.6, 0.5, 0.95]], 'label': None}
        out = self.m.classify(np.stack([self.family_vec()]), [it])[0]
        self.assertEqual(out['category'], 'family')
        self.assertEqual(out['source'], 'screen')

    def test_without_an_image_model_the_form_only_suggests(self):
        self.m.C = None
        self.m.S_keys, self.m.S = None, None
        it = {'name': 'IMG_0007.PNG', 'meta': {'uc': 'screenshot'}, 'width': 1170, 'height': 2532, 'faces': [], 'label': None}
        out = self.m.classify(np.zeros((1, 1), np.float32), [it])[0]
        self.assertEqual(out['category'], 'unsure', 'a form rule alone never chooses Screenshots')
        self.assertEqual(out['suggestion'], 'screenshots')

    def test_the_composer_reads_meaning_facets_only(self):
        from afs_worker import attributes
        self.assertNotIn('capture_form', attributes.MEANING_KEYS)
        self.assertIn('capture_form', attributes.HINT_KEYS)
        from afs_worker.attributes import subject
        self.assertEqual(subject.subject_of('family'), 'moment.people')
        self.assertEqual(subject.screen_shows_of('moment.people'), 'photo')
        # A screenshot whose content reading barely beats the screen reading is reviewed, not filed by the rule (S4).
        self.assertEqual(subject.band_of({'category': 'family', 'confidence': 0.5, 'margin': 0.1, 'source': 'screen',
                                          'probs': {'family': 0.5, 'screenshots': 0.4}}, 'screenshot'), 'review')
        self.assertEqual(subject.band_of({'category': 'family', 'confidence': 0.97, 'margin': 0.9, 'source': 'screen',
                                          'probs': {'family': 0.97, 'screenshots': 0.02}}, 'screenshot'), 'auto')
        self.assertEqual(subject.band_of({'category': 'family', 'confidence': 0.92, 'margin': 0.8, 'source': 'screen',
                                          'probs': {'family': 0.92, 'screenshots': 0.05}}, 'screenshot'), 'assume')


class ForItem(unittest.TestCase):
    """afs attrs: every value with its source, the hint and the meaning facets apart."""

    def setUp(self):
        from afs_worker import attributes
        self.A = attributes

    def test_for_item_lists_every_value_with_its_source(self):
        s = sha(5)
        add_file(os.path.join(SHARE, 'Phone', 'IMG_0005.PNG'), s, meta={'uc': 'screenshot'}, w=1170, h=2532, category='family', source='screen',
                 probs={'family': 0.8, 'screenshots': 0.1})
        out = self.A.for_item(self.A.Item.lookup(sha1=s))
        keys = {r['key']: r for r in out['attrs']}
        self.assertEqual(keys['capture_form']['value'], 'screenshot')
        self.assertEqual(keys['capture_form']['role'], 'hint')
        self.assertEqual(keys['subject']['value'], 'moment.people')
        self.assertEqual(keys['screen_shows']['value'], 'photo')
        for r in out['attrs']:
            self.assertRegex(r['extractor'], r'^[a-z_]+@\d')
            self.assertIn(r['source'], self.A.SOURCES)


class InnerCrop(unittest.TestCase):
    """What a screen shows (ATTRIBUTES.md §3.3): the photographic rectangle of a capture, its reading, copy_of."""

    def phone(self, photo=True):
        from PIL import Image, ImageDraw
        rng = np.random.default_rng(7)
        im = Image.new('RGB', (590, 1024), (255, 255, 255))
        d = ImageDraw.Draw(im)
        d.rectangle((0, 0, 590, 50), fill=(245, 245, 245))          # status bar
        d.rectangle((0, 960, 590, 1024), fill=(240, 240, 240))      # input bar
        for y in range(80, 260, 26):                                 # chat text lines
            d.rectangle((30, y, 30 + int(rng.integers(150, 400)), y + 10), fill=(40, 40, 40))
        if photo:
            noise = (rng.random((380, 520, 3)) * 255).astype('uint8')
            im.paste(Image.fromarray(noise), (35, 320))
        return np.asarray(im)

    def test_a_photo_inside_a_chat_is_found_and_a_ui_screen_has_none(self):
        from afs_worker.attributes import screen
        box = screen.inner_crop(self.phone())
        self.assertIsNotNone(box)
        x0, y0, x1, y1 = box
        self.assertLess(abs(y0 - 320 / 1024), 0.05)
        self.assertLess(abs(y1 - 700 / 1024), 0.05)
        self.assertIsNone(screen.inner_crop(self.phone(photo=False)), 'text and bars only: no crop')

    def test_the_crop_names_what_a_screen_shows_only_when_it_clearly_does(self):
        from afs_worker import classify
        keys = ['screenshots', 'family', 'memes', 'docs']
        M = np.eye(4, 8, dtype=np.float32)
        whole = np.array([1, 0.2, 0, 0, 0, 0, 0, 0], np.float32)
        whole /= np.linalg.norm(whole)
        crop = np.array([0, 1, 0, 0, 0, 0, 0, 0], np.float32)
        self.assertEqual(classify.screen_check(whole, keys, M, True, None, [], scale=10)[0], 'screenshots')
        self.assertEqual(classify.screen_check(whole, keys, M, True, None, [], scale=10, crop=crop)[0], 'family')
        unclear = np.array([0.7, 0.7, 0, 0, 0, 0, 0, 0], np.float32) / np.sqrt(0.98)
        self.assertEqual(classify.screen_check(whole, keys, M, True, None, [], scale=10, crop=unclear)[0], 'screenshots')

    def test_copy_of(self):
        from afs_worker.attributes import screen
        lib = (['a' * 40, 'b' * 40], np.eye(2, 4, dtype=np.float32))
        v = np.array([0.99, 0.1, 0, 0], np.float32)
        v /= np.linalg.norm(v)
        self.assertEqual(screen.copy_of(v, lib)[0], 'a' * 40)
        self.assertIsNone(screen.copy_of(np.array([0.7, 0.7, 0, 0], np.float32), lib))


if __name__ == '__main__':
    unittest.main()
