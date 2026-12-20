"""Classifier thresholds, head training, calibration, rules, duplicates and stacks (numpy/scipy; run in the image).

    docker run --rm agentic-filesystem-worker:local python -m unittest discover -s tests
"""
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from afs_worker import classify, dupes  # noqa: E402
from afs_worker.classify import UNSURE  # noqa: E402

KEYS = ['food', 'travel', 'docs']


class DecideTests(unittest.TestCase):
    def test_confident_photo_gets_its_folder(self):
        self.assertEqual(classify.decide([0.8, 0.15, 0.05], KEYS, default_min=0.45, margin=0.1)[0], 'food')

    def test_below_threshold_is_unsure_but_keeps_a_suggestion(self):
        cat, sugg, conf, gap = classify.decide([0.40, 0.35, 0.25], KEYS, default_min=0.45, margin=0.1)
        self.assertEqual((cat, sugg), (UNSURE, 'food'))

    def test_small_margin_is_unsure(self):
        self.assertEqual(classify.decide([0.52, 0.46, 0.02], KEYS, default_min=0.45, margin=0.1)[0], UNSURE)

    def test_per_folder_thresholds(self):
        t = {'food': 0.9, 'travel': None, 'docs': 1.0}
        self.assertEqual(classify.decide([0.85, 0.1, 0.05], KEYS, t, default_min=0.45)[0], UNSURE)
        self.assertEqual(classify.decide([0.95, 0.03, 0.02], KEYS, t, default_min=0.45)[0], 'food')
        self.assertEqual(classify.decide([0.05, 0.85, 0.1], KEYS, t, default_min=0.45)[0], 'travel', 'None falls back to the default')
        self.assertEqual(classify.decide([0.0, 0.01, 0.99], KEYS, t, default_min=0.45)[0], UNSURE, '1.0 means never auto-file')


class ThresholdTests(unittest.TestCase):
    def test_threshold_reaches_target_precision_on_held_out(self):
        rng = np.random.default_rng(1)
        n = 400
        y = rng.integers(0, 3, n)
        probs = np.full((n, 3), 0.05)
        conf = rng.uniform(0.5, 0.99, n)
        wrong = rng.uniform(size=n) > conf  # the less confident, the more often wrong
        pred = np.where(wrong, (y + 1) % 3, y)
        probs[np.arange(n), pred] = conf
        probs /= probs.sum(axis=1, keepdims=True)
        t, report = classify.pick_thresholds(probs, y, KEYS, target=0.95, margin=0.0)
        for k, key in enumerate(KEYS):
            self.assertIsNotNone(t[key])
            sel = (probs.argmax(1) == k) & (probs.max(1) >= t[key])
            self.assertGreaterEqual((y[sel] == k).mean(), 0.95, key)
            self.assertGreaterEqual(report[key]['precision'], 0.95)

    def test_few_labels_keep_zero_shot_and_unreachable_is_one(self):
        y = np.array([0] * 20 + [1] * 3 + [2] * 10)
        probs = np.zeros((33, 3))
        probs[:20, 0] = 0.9
        probs[:20, 1:] = 0.05
        probs[20:23, 1] = 0.9
        probs[20:23, [0, 2]] = 0.05
        probs[23:, 0] = 0.8  # every docs photo looks like food
        probs[23:, 2] = 0.2
        t, report = classify.pick_thresholds(probs, y, KEYS, target=0.95, margin=0.0)
        self.assertIsNone(t['travel'], 'three labels are too few')
        self.assertEqual(t['docs'], 1.0, 'never predicted correctly')
        self.assertLess(t['food'], 1.0)

    def test_temperature_softens_overconfident_logits(self):
        rng = np.random.default_rng(0)
        n = 500
        y = rng.integers(0, 3, n)
        logits = rng.normal(size=(n, 3))
        logits[np.arange(n), y] += 1.0
        hot = logits * 8  # far too sure of itself
        self.assertGreater(classify.fit_temperature(hot, y), 3.0)
        self.assertAlmostEqual(classify.fit_temperature(logits, y), 1.0, delta=0.35)


class HeadTests(unittest.TestCase):
    def test_head_learns_and_reports(self):
        rng = np.random.default_rng(3)
        d = 64
        centers = rng.normal(size=(3, d))
        centers /= np.linalg.norm(centers, axis=1, keepdims=True)
        X, y = [], []
        for k in range(3):
            pts = centers[k] + 0.35 * rng.normal(size=(60, d)) / np.sqrt(d)
            X.append(pts / np.linalg.norm(pts, axis=1, keepdims=True))
            y += [k] * 60
        X = np.vstack(X)
        y = np.array(y)
        # A poor zero-shot start (folders 1 and 2 swapped) must be overcome by the labels.
        W0 = 20 * centers[[0, 2, 1]]
        res = classify.train_head(X, y, W0, KEYS, n_folds=4)
        self.assertGreater(res['accuracy'], 0.9)
        self.assertGreater(res['T'], 0)
        logits = X @ res['W'].T + res['b']
        self.assertGreater((logits.argmax(1) == y).mean(), 0.95)
        for key in KEYS:
            self.assertIn(key, res['report'])
            if res['thresholds'][key] not in (None, 1.0):
                self.assertGreaterEqual(res['report'][key]['precision'], 0.95)


class RuleTests(unittest.TestCase):
    def test_screenshot_rules(self):
        self.assertEqual(classify.rule_for('IMG_1.PNG', {'uc': 'screenshot'}, 1170, 2532)[0], 'screenshots')
        self.assertEqual(classify.rule_for('Screenshot_20190521-101010.png', {}, 1080, 2400)[0], 'screenshots')
        self.assertEqual(classify.rule_for('Screenshot 2025-08-20 at 9.23.25 PM.png', {}, 2880, 1800)[0], 'screenshots')
        self.assertEqual(classify.rule_for('x.png', {}, 2532, 1170)[0], 'screenshots')
        self.assertIsNone(classify.rule_for('x.png', {'make': 'Apple'}, 1170, 2532))
        self.assertIsNone(classify.rule_for('IMG_2.JPG', {}, 4032, 3024))

    def test_face_and_camera_cues(self):
        keys = ['selfies', 'family', 'screenshots', 'memes']
        a = classify.cue_adjustments(keys, {'lens': 'iPhone 12 front camera 2.71mm f/2.2', 'make': 'Apple'}, 'IMG_1.HEIC',
                                     [[0.2, 0.1, 0.7, 0.8, 0.95]])
        self.assertGreater(a[0], 2.5)
        self.assertLess(a[2], -2)
        b = classify.cue_adjustments(keys, {}, 'IMG-20200101-WA0001.jpg', [])
        self.assertLess(b[0], 0)
        self.assertGreater(b[3], 0)

    def test_custom_folder_prompts(self):
        p = classify.prompts_for('Cars', 'Cars, bikes and road trips in the countryside')
        self.assertTrue(any('cars' in x.lower() for x in p))
        self.assertLessEqual(len(p), 10)


def _space(seed=0, dim=32):
    """A synthetic embedding space: one direction per screen-check group and per default folder; each prompt is its
    group's direction plus a little noise (no model, no real photos)."""
    rng = np.random.default_rng(seed)
    cats = [{'key': k, 'name': n, 'description': d, 'prompts': list(ps)} for k, n, d, ps in classify.DEFAULT_CATEGORIES]
    groups = {f'cat:{c["key"]}': c['prompts'] for c in cats if c['prompts']}
    groups.update({f'screen:{k}': ps for k, ps in classify.SCREEN_PROMPTS.items()})
    basis = np.linalg.qr(rng.normal(size=(dim, dim)))[0][:len(groups)]
    axis, vecs = {}, {}
    for (g, ps), b in zip(groups.items(), basis):
        axis[g] = b
        for p in ps:
            v = b + 0.05 * rng.normal(size=dim)
            vecs[p] = (v / np.linalg.norm(v)).astype(np.float32)
    C = classify.class_matrix(cats, vecs)
    keys, M = classify.screen_matrix(cats, vecs, C)
    return cats, axis, keys, M


def _photo(axis, mix, seed=1):
    rng = np.random.default_rng(seed)
    v = sum(w * axis[g] for g, w in mix.items()) + 0.02 * rng.normal(size=len(next(iter(axis.values()))))
    return (v / np.linalg.norm(v)).astype(np.float32)


class ScreenCheckTests(unittest.TestCase):
    """The screenshot rules are a prior: a capture keeps Screenshots only when app or web UI is what it shows."""

    @classmethod
    def setUpClass(cls):
        cls.cats, cls.axis, cls.keys, cls.M = _space()

    def check(self, mix, prior=True, cues=None, faces=None):
        return classify.screen_check(_photo(self.axis, mix), self.keys, self.M, prior, cues, faces, scale=100.0)

    def test_matrix_has_its_groups_and_every_other_folder_but_selfies_and_other(self):
        self.assertEqual(self.keys[:4], ['screenshots', 'memes', 'docs', 'family'])
        self.assertIn('food', self.keys)
        self.assertNotIn('selfies', self.keys)
        self.assertNotIn('other', self.keys)
        self.assertEqual(len(self.keys), self.M.shape[0])
        self.assertEqual(classify.screen_matrix([{'key': 'food', 'prompts': ['x']}], {'x': np.ones(4, np.float32)}, np.ones((1, 4))), (None, None))

    def test_an_app_screen_stays_a_screenshot(self):
        k, conf, margin, probs = self.check({'screen:screenshots': 1.0, 'screen:docs': 0.3}, cues={'light': 0.7, 'texture': 0.3})
        self.assertEqual(k, 'screenshots')
        self.assertGreater(conf, 0.5)
        self.assertAlmostEqual(sum(probs.values()), 1.0, places=5)

    def test_a_family_photo_on_screen_is_a_family_photo(self):
        k, _, _, _ = self.check({'screen:family': 1.0, 'screen:screenshots': 0.25}, cues={'light': 0.05, 'texture': 0.45},
                                faces=[[0.3, 0.2, 0.5, 0.45, 0.95]])
        self.assertEqual(k, 'family')

    def test_a_forwarded_newspaper_page_is_a_forward_and_a_paper_document_is_a_document(self):
        self.assertEqual(self.check({'screen:memes': 1.0, 'screen:screenshots': 0.3}, cues={'light': 0.2, 'texture': 0.8})[0], 'memes')
        self.assertEqual(self.check({'screen:docs': 1.0, 'screen:screenshots': 0.3}, cues={'light': 0.1, 'texture': 0.4})[0], 'docs')
        self.assertEqual(self.check({'cat:food': 1.0, 'screen:screenshots': 0.2})[0], 'food')

    def test_a_close_call_keeps_the_screenshot(self):
        # Content only a little ahead of the UI reading: the device's screenshot evidence wins.
        mix = {'screen:memes': 0.52, 'screen:screenshots': 0.5}
        self.assertEqual(self.check(mix)[0], 'screenshots')
        v = _photo(self.axis, mix)
        z = 100.0 * (self.M @ v)
        self.assertGreater(z[self.keys.index('memes')], z[self.keys.index('screenshots')])   # content led before the prior

    def test_pixels_and_faces_move_the_ui_reading(self):
        mix = {'screen:screenshots': 0.5, 'screen:family': 0.5}
        light = self.check(mix, cues={'light': 0.9, 'texture': 0.2})[3]['screenshots']
        busy = self.check(mix, cues={'light': 0.0, 'texture': 0.9})[3]['screenshots']
        self.assertGreater(light, busy)
        dark = self.check(mix, cues={'light': 0.0, 'texture': 0.5})[3]['screenshots']
        neutral = self.check(mix, cues=None)[3]['screenshots']
        self.assertAlmostEqual(dark, neutral, places=6)   # a dark-mode screen is never held against UI
        face = self.check(mix, faces=[[0.3, 0.2, 0.5, 0.45, 0.95]])[3]
        tiny = self.check(mix, faces=[[0.3, 0.2, 0.31, 0.21, 0.95]])[3]
        self.assertLess(face['screenshots'], tiny['screenshots'])
        self.assertGreater(face['family'], tiny['family'])

    def test_pixel_cues_from_a_thumbnail(self):
        import tempfile
        from PIL import Image
        d = tempfile.mkdtemp(prefix='afs-px-')
        ui = np.full((360, 200, 3), 250, np.uint8)
        ui[40:60, 20:180] = 30   # a line of text on a white page
        Image.fromarray(ui).save(os.path.join(d, 'ui.webp'), quality=76)
        rng = np.random.default_rng(3)
        Image.fromarray(rng.integers(0, 255, (360, 200, 3), dtype=np.uint8)).save(os.path.join(d, 'busy.webp'), quality=76)
        a = classify.pixel_cues(os.path.join(d, 'ui.webp'))
        b = classify.pixel_cues(os.path.join(d, 'busy.webp'))
        self.assertGreater(a['light'], 0.8)
        self.assertLess(a['texture'], 0.2)
        self.assertLess(b['light'], 0.05)
        self.assertGreater(b['texture'], 0.8)
        self.assertIsNone(classify.pixel_cues(os.path.join(d, 'missing.webp')))


class ModelScreenTests(unittest.TestCase):
    """Model.classify: the rule is the screen check's prior (source 'screen'); a label still wins; no model, rules decide."""

    def setUp(self):
        from afs_worker.model import Model
        cats, axis, keys, M = _space(seed=5)
        m = Model()
        m.categories = cats
        m.keys = [c['key'] for c in cats]
        vecs = {}
        rng = np.random.default_rng(9)
        for c in cats:
            for p in c['prompts']:
                vecs[p] = axis[f'cat:{c["key"]}']
        m.C = classify.class_matrix(cats, vecs)
        m.S_keys, m.S = keys, M
        m.terms = ['dog', 'cat']
        m.T = rng.normal(size=(2, M.shape[1])).astype(np.float32)
        m.head = None
        m.space = 'test'
        m.version = 'v'
        self.m, self.axis = m, axis

    def item(self, name='IMG_1.PNG', label=None):
        return {'name': name, 'meta': {'uc': 'screenshot'}, 'width': 1536, 'height': 2048, 'faces': [], 'label': label}

    def test_rule_is_a_prior(self):
        V = np.stack([_photo(self.axis, {'screen:family': 1.0, 'screen:screenshots': 0.2}),
                      _photo(self.axis, {'screen:screenshots': 1.0})])
        out = self.m.classify(V, [self.item(), self.item('Screenshot_20240101-101010.png')])
        self.assertEqual([o['category'] for o in out], ['family', 'screenshots'])
        self.assertEqual({o['source'] for o in out}, {'screen'})
        self.assertGreater(out[0]['probs']['family'], 0.5)

    def test_a_label_wins_and_no_model_means_rules(self):
        V = np.stack([_photo(self.axis, {'screen:family': 1.0})])
        self.assertEqual(self.m.classify(V, [self.item(label='screenshots')])[0]['category'], 'screenshots')
        self.m.C = None
        self.m.S_keys, self.m.S = None, None
        out = self.m.classify(V, [self.item()])[0]
        self.assertEqual((out['category'], out['suggestion'], out['source']), ('unsure', 'screenshots', 'rule'))

    def test_a_photo_without_screenshot_evidence_is_untouched(self):
        V = np.stack([_photo(self.axis, {'cat:food': 1.0})])
        out = self.m.classify(V, [{'name': 'IMG_2.JPG', 'meta': {'make': 'Apple'}, 'width': 4032, 'height': 3024, 'faces': [], 'label': None}])[0]
        self.assertEqual((out['category'], out['source']), ('food', 'zero-shot'))


class DuplicateTests(unittest.TestCase):
    def ph(self, bits):
        return np.packbits(np.array(bits, dtype=np.uint8)).tobytes()

    def test_near_pairs_threshold_and_aspect(self):
        rng = np.random.default_rng(5)
        base = rng.integers(0, 2, 256)
        close = base.copy()
        close[rng.choice(256, 12, replace=False)] ^= 1
        far = base.copy()
        far[rng.choice(256, 13, replace=False)] ^= 1
        hashes = [self.ph(base), self.ph(close), self.ph(far), self.ph(base)]
        pairs = dupes.near_pairs([1, 2, 3, 4], hashes, [1.5, 1.52, 1.5, 1.6])
        got = {(a, b) for a, b, _ in pairs}
        self.assertIn((1, 2), got)
        self.assertNotIn((1, 3), got, '13 bits is too far')
        self.assertNotIn((1, 4), got, 'aspect differs by more than 0.04')

    def test_groups_keep_best_and_count_space(self):
        h = self.ph([1, 0] * 128)
        photos = [
            {'id': 1, 'path': '/a/IMG-20200101-WA0001.jpg', 'name': 'IMG-20200101-WA0001.jpg', 'size': 200, 'sha1': 'x',
             'width': 1600, 'height': 1200, 'aspect': 1.33, 'phash': h, 'gps': False, 'has_exif': False},
            {'id': 2, 'path': '/a/IMG_1.JPG', 'name': 'IMG_1.JPG', 'size': 3000, 'sha1': 'y', 'width': 4032, 'height': 3024,
             'aspect': 1.333, 'phash': h, 'gps': True, 'has_exif': True},
            {'id': 3, 'path': '/b/IMG_1.JPG', 'name': 'IMG_1.JPG', 'size': 3000, 'sha1': 'y', 'width': 4032, 'height': 3024,
             'aspect': 1.333, 'phash': h, 'gps': True, 'has_exif': True},
        ]
        g = dupes.duplicate_groups(photos)
        self.assertEqual(len(g), 1)
        self.assertEqual(g[0]['keep'], 2)
        self.assertEqual(sorted(g[0]['extras']), [1, 3])
        self.assertEqual(g[0]['bytes'], 3200)
        forced = dupes.duplicate_groups(photos, keep_overrides=frozenset({1}))
        self.assertEqual(forced[0]['keep'], 1)

    def test_similar_stacks_never_mix_cameras_or_times(self):
        v = np.ones(8, dtype=np.float32) / np.sqrt(8)
        w = v.copy()
        w[0] += 0.05
        w /= np.linalg.norm(w)
        other = np.eye(8, dtype=np.float32)[0]
        photos = [
            {'id': 1, 'vec': v, 'taken': 1000, 'camera': 'Apple iPhone 12', 'sharp': 10},
            {'id': 2, 'vec': w, 'taken': 1060, 'camera': 'Apple iPhone 12', 'sharp': 50},
            {'id': 3, 'vec': v, 'taken': 1100, 'camera': 'Canon EOS', 'sharp': 99},
            {'id': 4, 'vec': v, 'taken': 2000, 'camera': 'Apple iPhone 12', 'sharp': 99},
            {'id': 5, 'vec': other, 'taken': 1010, 'camera': 'Apple iPhone 12', 'sharp': 99},
        ]
        s = dupes.similar_stacks(photos, cosine=0.95, window_s=300)
        self.assertEqual(len(s), 1)
        self.assertEqual(sorted(s[0]['members']), [1, 2])
        self.assertEqual(s[0]['top'], 2, 'the sharper shot is the top pick')


class JunkTests(unittest.TestCase):
    def test_small_images_are_junk(self):
        try:
            import pyvips
        except ImportError:
            self.skipTest('pyvips not installed')
        from afs_worker import read
        small = pyvips.Image.black(150, 300, bands=3).jpegsave_buffer()
        with self.assertRaises(read.Junk):
            read.analyze('/x/a.jpg', small, 'image')
        ok = (pyvips.Image.black(400, 300, bands=3) + 128).jpegsave_buffer()
        a = read.analyze('/x/b.jpg', ok, 'image')
        self.assertEqual((a['width'], a['height']), (400, 300))
        self.assertEqual(len(a['phash']), 32)


if __name__ == '__main__':
    unittest.main()
