"""Folders, prompt and tag embeddings, the trained head, and classification of photo vectors."""
import hashlib
import json
import re
import threading

import numpy as np

from . import classify, config, db, paths, providers, read
from .classify import UNSURE


class Model:
    def __init__(self):
        self.lock = threading.RLock()
        self.ready = False
        self.error = None
        self.categories = []
        self.keys = []
        self.C = None
        self.S_keys = None         # the screen check's folders and vectors (classify.screen_matrix)
        self.S = None
        self.terms = []
        self.T = None
        self.head = None
        self.version = ''
        self.space = None          # the photo space the prompt vectors and head belong to
        self.degraded = None       # why there are no vectors (no image-text provider), or None

    # ---------------------------------------------------------------- setup

    def load(self):
        """Folders from the DB (defaults on first run), their prompt vectors and the tag vocabulary."""
        with self.lock:
            c = db.conn()
            if not c.execute('SELECT 1 FROM categories LIMIT 1').fetchone():
                with db.tx() as w:
                    for i, (key, name, desc, prompts) in enumerate(classify.DEFAULT_CATEGORIES):
                        w.execute(
                            'INSERT INTO categories (key, name, description, prompts, color, position, builtin, updated_at) '
                            'VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
                            (key, name, desc, json.dumps(prompts), classify.PALETTE[key], i, db.now_ms()),
                        )
            # Other is always last (decision 3), whatever was added after it.
            cats = [dict(r) for r in c.execute("SELECT * FROM categories ORDER BY key = 'other', position, key")]
            for cat in cats:
                cat['prompts'] = json.loads(cat['prompts'])
            terms = classify.load_vocab()
            sp = providers.space()
            self.categories = cats
            self.keys = [cat['key'] for cat in cats]
            self.terms = terms
            self.space = sp
            if sp is None:
                # No image-text provider (nothing installed, no optional service): rules only, and
                # every photo the rules don't place is Unsure. Search by meaning is unavailable.
                self.C = None
                self.S_keys, self.S = None, None
                self.T = None
                self.head = None
                self.degraded = 'no image-text model: install the built-in one in Settings -> Tools'
            else:
                texts = [p for cat in cats for p in cat['prompts']] + [classify.tag_prompt(t) for t in terms] + classify.screen_texts()
                vecs = providers.embed_text(list(dict.fromkeys(texts)), sp)
                self.C = classify.class_matrix(cats, vecs)
                self.S_keys, self.S = classify.screen_matrix(cats, vecs, self.C)
                self.T = np.stack([vecs[classify.tag_prompt(t)] for t in terms]).astype(np.float32)
                self.degraded = None
                self._load_head()
            self._bump()
            self.ready = True
            self.error = None

    def stale(self):
        """True when the active photo space changed since load (reload before classifying)."""
        try:
            return providers.space() != self.space
        except Exception:
            return False

    def _load_head(self):
        r = db.conn().execute('SELECT * FROM head WHERE model = ? ORDER BY id DESC LIMIT 1', (self.space,)).fetchone()
        if not r:
            self.head = None
            return
        keys = json.loads(r['classes'])
        k = len(keys)
        W = np.frombuffer(r['weights'], dtype=np.float32).reshape(k, -1)
        self.head = {
            'id': r['id'], 'created_at': r['created_at'], 'keys': keys, 'W': W,
            'b': np.frombuffer(r['bias'], dtype=np.float32), 'T': r['temperature'],
            'thresholds': json.loads(r['thresholds']), 'report': json.loads(r['report']),
        }

    def _bump(self):
        h = hashlib.sha1()
        for cat in self.categories:
            h.update(json.dumps([cat['key'], cat['prompts']]).encode())
        h.update(str(self.head['id'] if self.head_active() else 0).encode())
        h.update(str(self.space).encode())
        h.update(f'{config.LOGIT_SCALE}|{config.ZS_MIN_PROB}|{config.UNSURE_MARGIN}|{config.FACE_MIN_SCORE}|v4'.encode())
        h.update(json.dumps([classify.SCREEN, classify.SCREEN_PROMPTS, classify.CROP], sort_keys=True).encode())
        self.version = h.hexdigest()[:12]

    def head_active(self):
        return bool(self.head) and self.head['keys'] == self.keys

    # ---------------------------------------------------------------- folders

    def public_categories(self):
        counts = dict(db.conn().execute('SELECT category, count(*) FROM labels GROUP BY category').fetchall())
        out = []
        for i, cat in enumerate(self.categories):
            out.append({
                'key': cat['key'], 'name': cat['name'], 'description': cat['description'], 'color': cat['color'],
                'builtin': bool(cat['builtin']), 'hotkey': (i + 1) % 10 if i < 10 else None, 'labels': counts.get(cat['key'], 0),
            })
        return out

    def add_category(self, name, description):
        name = (name or '').strip()
        description = (description or '').strip()
        if not name or len(name) > 60:
            raise ValueError('a name of 1-60 characters is required')
        if len(description) < 3 or len(description) > 300:
            raise ValueError('a short description (3-300 characters) is required')
        with self.lock:
            if any(paths.fold(c['name']) == paths.fold(name) for c in self.categories):
                raise ValueError('a folder with that name exists')
            key = re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')[:30] or 'folder'
            base, n = key, 2
            while key in self.keys or key in (UNSURE, classify.DUPLICATES):
                key = f'{base}-{n}'
                n += 1
            color = classify.EXTRA_COLORS[(len(self.categories) - 10) % len(classify.EXTRA_COLORS)]
            prompts = classify.prompts_for(name, description)
            db.conn().execute(
                'INSERT INTO categories (key, name, description, prompts, color, position, builtin, updated_at) '
                'VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
                (key, name, description, json.dumps(prompts), color, len(self.categories), db.now_ms()),
            )
            self.load()
            return key

    def update_category(self, key, name=None, description=None):
        with self.lock:
            cat = next((c for c in self.categories if c['key'] == key), None)
            if not cat:
                raise KeyError(key)
            name = (name if name is not None else cat['name']).strip()
            if not name or len(name) > 60:
                raise ValueError('a name of 1-60 characters is required')
            if any(paths.fold(c['name']) == paths.fold(name) and c['key'] != key for c in self.categories):
                raise ValueError('a folder with that name exists')
            prompts = cat['prompts']
            if description is not None and description.strip() != cat['description']:
                description = description.strip()
                if len(description) < 3 or len(description) > 300:
                    raise ValueError('a short description (3-300 characters) is required')
                # Built-in folders keep their tuned prompts and add the new wording; custom ones regenerate.
                gen = classify.prompts_for(name, description)
                prompts = (gen[:3] + [p for p in prompts if p not in gen])[:12] if cat['builtin'] else gen
            else:
                description = cat['description']
            db.conn().execute(
                'UPDATE categories SET name = ?, description = ?, prompts = ?, updated_at = ? WHERE key = ?',
                (name, description, json.dumps(prompts), db.now_ms(), key),
            )
            self.load()

    def delete_category(self, key):
        with self.lock:
            cat = next((c for c in self.categories if c['key'] == key), None)
            if not cat:
                raise KeyError(key)
            if cat['builtin']:
                raise ValueError('built-in folders can be renamed but not removed')
            with db.tx() as w:
                w.execute('DELETE FROM categories WHERE key = ?', (key,))
                w.execute('DELETE FROM labels WHERE category = ?', (key,))
            self.load()

    # ---------------------------------------------------------------- classification

    def classify(self, V, items):
        """Rows for the preds table. `items`: dicts with name, meta, width, height, faces, label and sha1 (its thumbnail
        feeds the screen check), crop (the inner crop's vector of a screen capture, or None) and ocr (the numbers of its
        OCR reading, attributes/ocr.features, or None)."""
        with self.lock:
            keys = self.keys
            head = self.head if self.head_active() else None
            C = self.C
            screen_keys, screen_M = self.S_keys, self.S
            version = self.version
        out = []
        if len(items) == 0:
            return out
        if C is None:
            return [self._rules_only(it, keys, version) for it in items]
        V = np.asarray(V, dtype=np.float32)
        other = keys.index(classify.OTHER) if classify.OTHER in keys else None
        if head:
            logits = V @ head['W'].T + head['b']
            # Other is learnt only from labels: with too few of them the head never predicts it.
            if other is not None and ((head['report'] or {}).get('folders') or {}).get(classify.OTHER, {}).get('support', 0) < 10:
                logits[:, other] = -1e9
            P = classify.softmax(logits / head['T'])
            source = 'head'
        else:
            logits = config.LOGIT_SCALE * (V @ C.T)
            for i, it in enumerate(items):
                logits[i] += classify.cue_adjustments(keys, it.get('meta') or {}, it['name'], it.get('faces'))
            if other is not None:
                logits[:, other] = -1e9   # zero-shot has no prompt for "none of the others"
            P = classify.softmax(logits)
            source = 'zero-shot'
        S = V @ self.T.T
        screen_head = None
        if screen_M is not None:
            from .attributes import heads
            h = heads.screen_head(self.space)
            screen_head = h if h and (h.get('report') or {}).get('active') else None
        for i, it in enumerate(items):
            probs = {k: round(float(p), 4) for k, p in zip(keys, P[i])}
            cat, sugg, conf, gap = classify.decide(P[i], keys, head['thresholds'] if head else None)
            src = source
            rule = classify.rule_for(it['name'], it.get('meta') or {}, it.get('width'), it.get('height'))
            if screen_M is not None and (rule or sugg == 'screenshots'):
                # The screen check: a device screenshot, or a photo the folders read as one, keeps Screenshots only when
                # app or web UI is what it shows (classify.screen_check). Without the device evidence a kept screenshot
                # stays the zero-shot's (or the head's) own decision, Unsure included.
                cues = classify.pixel_cues(read.thumb_path(it['sha1'])) if it.get('sha1') else None
                o = {}
                k, c, g, sp = classify.screen_check(V[i], screen_keys, screen_M, bool(rule), cues, it.get('faces'), crop=it.get('crop'), ocr=it.get('ocr'), out=o)
                if rule or k != 'screenshots':
                    cat, sugg, conf, gap, src = k, k, c, g, 'screen'
                    probs = {key: round(sp.get(key, 0.0), 4) for key in keys}
                    # The screen head (WP-C8): trained on the library's labels (the owner's and the agent's), used once it
                    # read the labelled captures better than the screen check (attributes/heads.py).
                    if screen_head is not None:
                        from .attributes import heads
                        x = heads.screen_features(o['full'], o.get('crop'), it.get('ocr'), screen_keys, classify.big_face(it.get('faces')))
                        hp = heads.predict(screen_head, x[None])[0]
                        hk, hc, hg, _ = heads.decide(screen_head, hp)
                        if hk in keys:
                            cat, sugg, conf, gap, src = hk, hk, hc, hg, 'screen_head'
                            probs = {key: round(float(hp[screen_head['classes'].index(key)]) if key in screen_head['classes'] else 0.0, 4) for key in keys}
            elif rule and cat == UNSURE:
                # No screen check (no Screenshots folder): the form rule only suggests (S1).
                sugg, src = rule[0], 'rule'
            if it.get('label') and it['label'] in keys:
                cat, sugg, conf, gap, src = it['label'], it['label'], 1.0, 1.0, 'label'
            tags = classify.pick_tags(S[i], self.terms, self.T)
            out.append({'category': cat, 'suggestion': sugg, 'confidence': round(conf, 4), 'margin': round(gap, 4),
                        'source': src, 'probs': probs, 'tags': tags, 'version': version})
        return out

    def _rules_only(self, it, keys, version):
        rule = classify.rule_for(it['name'], it.get('meta') or {}, it.get('width'), it.get('height'))
        if it.get('label') and it['label'] in keys:
            return {'category': it['label'], 'suggestion': it['label'], 'confidence': 1.0, 'margin': 1.0, 'source': 'label',
                    'probs': {}, 'tags': [], 'version': version}
        if rule:
            # How it was made is a hint, never a destination (safeguard S1): without an image model nothing reads what the
            # capture shows, so it stays where it is (Unsure) with Screenshots as the suggestion.
            return {'category': UNSURE, 'suggestion': rule[0], 'confidence': round(min(rule[1], 0.5), 4), 'margin': 0.0, 'source': 'rule',
                    'probs': {}, 'tags': [], 'version': version}
        return {'category': UNSURE, 'suggestion': None, 'confidence': 0.0, 'margin': 0.0, 'source': 'no-model',
                'probs': {}, 'tags': [], 'version': version}

    def text_vector(self, text):
        if self.space is None:
            raise providers.NoProvider('search by meaning needs an image-text model (Settings -> Tools)')
        return providers.embed_text([text], self.space)[text]

    # ---------------------------------------------------------------- head

    def train(self):
        """Train the head on every label whose photo has a vector; store it; return its report."""
        with self.lock:
            if self.C is None:
                raise ValueError('training needs an image-text model (Settings -> Tools)')
            keys = list(self.keys)
            C = self.C.copy()
            sp = self.space
        rows = db.conn().execute(
            'SELECT l.category, a.vec FROM labels l JOIN analyses a ON a.sha1 = l.sha1 AND a.model = ? AND a.prep = ? '
            'WHERE a.vec IS NOT NULL', (self.space, config.PREP_VERSION)).fetchall()
        rows = [r for r in rows if r[0] in keys]
        if len(rows) < config.HEAD_MIN_LABELS:
            raise ValueError(f'need at least {config.HEAD_MIN_LABELS} labelled photos (have {len(rows)})')
        y = np.array([keys.index(r[0]) for r in rows])
        if len(set(y.tolist())) < 2:
            raise ValueError('label photos in at least two folders first')
        X = np.stack([np.frombuffer(r[1], dtype=np.float16).astype(np.float32) for r in rows])
        res = classify.train_head(X, y, config.LOGIT_SCALE * C, keys)
        report = {'folders': res['report'], 'accuracy': res['accuracy'], 'n': res['n'], 'lam': res['lam'],
                  'temperature': round(res['T'], 4)}
        db.conn().execute(
            'INSERT INTO head (created_at, model, classes, weights, bias, temperature, thresholds, report) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            (db.now_ms(), sp, json.dumps(keys), res['W'].tobytes(), res['b'].tobytes(), res['T'],
             json.dumps(res['thresholds']), json.dumps(report)),
        )
        with self.lock:
            self._load_head()
            self._bump()
        return self.head_status()

    def retrain_if_flagged(self):
        """After the category change (db.MIGRATIONS[1]) the old head no longer matches the folders: train a new one
        from the same labels, once, so a trained library keeps its accuracy. Returns the report or None."""
        if not db.get_meta('head.retrain'):
            return None
        db.set_meta('head.retrain', False)
        try:
            return self.train()
        except ValueError:
            return None   # too few labels, or no image model: zero-shot until the owner trains

    def head_status(self):
        labels = db.conn().execute('SELECT count(*) FROM labels').fetchone()[0]
        h = self.head
        return {
            'labels': labels,
            'min_labels': config.HEAD_MIN_LABELS,
            'active': self.head_active(),
            'stale': bool(h) and not self.head_active(),
            'trained_at': h['created_at'] if h else None,
            'report': h['report'] if h else None,
            'thresholds': h['thresholds'] if h else None,
            'target_precision': config.HEAD_TARGET_PRECISION,
            'space': self.space,
            'degraded': self.degraded,
        }


MODEL = Model()
