"""Heads trained on labels (Claude-first wave 3, WP-C8; CLAUDE-ENGINE.md §2e, §7): the agent labels a stratified sample at
Samples consent (labels.v1), the owner's own labels always win, and the local heads learn the library from both.

- the screen head   what a screen capture shows (Screenshots, Forwards & memes, Receipts & docs, Family & friends ...),
                    on the screen check's own reading (its probabilities on the whole capture and on the inner crop) plus
                    the OCR reading's numbers. classify.train_head: multinomial logistic regression, temperature-scaled,
                    with per-folder thresholds for 95 % precision on held-out (out-of-fold) predictions.
- the doc-type head document types from their text: hashed word and word-pair counts (TF-IDF weighted) for the
                    types the rules don't recognise. Same trainer.

Labels: facet_labels (source owner or agent) and the photo labels table (the owner's reviews; 'claude' rows are the agent's).
Per item the owner's label wins over the agent's. A head retrains once there are RETRAIN_EVERY new labels since the last
one (and at least MIN_LABELS), and on demand. 20 % of the agent's labels are held out of training to report each head's
precision on items it never saw (report.holdout); the owner's labels are always trained on.

Heads are stored in facet_heads (photos.db migration 5) by facet and feature space; a head trained in one space is never
applied in another.
"""
import hashlib
import json
import math
import re
import threading

import numpy as np

from .. import db

MIN_LABELS = 30
RETRAIN_EVERY = 500
HOLDOUT = 0.2
TEXT_DIM = 2048
OCR_KEYS = ('lines', 'ratio', 'conf', 'low_conf_share', 'max_h', 'med_h', 'wide_share')
CUE_KEYS = ('chat', 'ui', 'doc', 'money', 'web', 'news')
_lock = threading.Lock()
_cache = {}


# ------------------------------------------------------------------ features

def screen_features(probs_full, probs_crop, ocr, keys, big_face=False):
    """The screen head's input for one capture: log-probabilities of the screen check (whole and crop), OCR numbers."""
    eps = 1e-4
    pf = np.log(np.asarray([probs_full.get(k, 0.0) for k in keys], np.float64) + eps)
    pc = np.log(np.asarray([(probs_crop or {}).get(k, 0.0) for k in keys], np.float64) + eps) if probs_crop else np.full(len(keys), math.log(eps))
    o = ocr or {}
    cues = o.get('cues') or {}
    of = [min(1.0, o.get('lines', 0) / 150.0)] + [float(o.get(k, 0.0)) for k in OCR_KEYS[1:]] + [math.log1p(cues.get(k, 0)) / 4.0 for k in CUE_KEYS]
    return np.concatenate([pf / 5.0, pc / 5.0, [1.0 if probs_crop else 0.0, 1.0 if ocr else 0.0, 1.0 if big_face else 0.0], of]).astype(np.float32)


_WORD = re.compile(r"[a-z][a-z0-9'&-]{1,24}")


def text_features(text):
    """Hashed word and word-pair counts of a document's first 6 KB, log-scaled and L2-normalised (TEXT_DIM values)."""
    v = np.zeros(TEXT_DIM, np.float32)
    words = _WORD.findall((text or '')[:6000].lower())
    for i, w in enumerate(words):
        v[int(hashlib.md5(w.encode()).hexdigest()[:8], 16) % TEXT_DIM] += 1.0
        if i:
            v[int(hashlib.md5((words[i - 1] + ' ' + w).encode()).hexdigest()[:8], 16) % TEXT_DIM] += 0.5
    v = np.log1p(v)
    n = float(np.linalg.norm(v))
    return v / n if n else v


# ------------------------------------------------------------------ labels

def labels(facet):
    """{sha1: (value, source)} for a facet, the owner's label winning over the agent's."""
    out = {}
    c = db.conn()
    for r in c.execute('SELECT sha1, value, source FROM facet_labels WHERE facet = ? ORDER BY source = \'owner\'', (facet,)):
        out[r['sha1']] = (r['value'], r['source'])
    if facet == 'category':
        for r in c.execute('SELECT sha1, category, source FROM labels'):
            src = 'agent' if r['source'] == 'claude' else 'owner'
            if src == 'owner' or r['sha1'] not in out or out[r['sha1']][1] != 'owner':
                out[r['sha1']] = (r['category'], src)
    return out


def _holdout(sha1):
    return int(hashlib.sha1(('holdout:' + sha1).encode()).hexdigest()[:4], 16) / 0xFFFF < HOLDOUT


def split(labelled):
    """(train, holdout): the owner's labels always train; 20 % of the agent's (by a stable hash) are held out."""
    tr, ho = {}, {}
    for s, (v, src) in labelled.items():
        (ho if src == 'agent' and _holdout(s) else tr)[s] = (v, src)
    return tr, ho


# ------------------------------------------------------------------ training and storage

def fit(X, y, keys, target=None):
    """classify.train_head with no zero-shot prior (W0 = 0); per-class thresholds for `target` precision (95 % default)."""
    from .. import classify
    X = np.asarray(X, np.float64)
    W0 = np.zeros((len(keys), X.shape[1]))
    return classify.train_head(X, np.asarray(y), W0, keys, lams=(0.0003, 0.001, 0.003, 0.01), target=target)


def predict(head, X):
    from .. import classify
    X = np.asarray(X, np.float32)
    P = classify.softmax((X @ head['W'].T + head['b']) / head['T'])
    return P


def decide(head, p):
    """(key, confidence, margin, auto) for one probability row: auto when above the class's 95 %-precision threshold."""
    keys = head['classes']
    o = np.argsort(-p)
    k = keys[int(o[0])]
    conf = float(p[o[0]])
    gap = float(p[o[0]] - p[o[1]]) if len(p) > 1 else conf
    th = (head.get('thresholds') or {}).get(k)
    auto = th is not None and th < 1.0 and conf >= th and gap >= 0.1
    return k, conf, gap, auto


def store(facet, space, head, report, n_labels):
    db.conn().execute('INSERT INTO facet_heads (facet, space, classes, weights, bias, temperature, thresholds, report, labels, created_at) '
                      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                      (facet, space, json.dumps(head['classes']), np.asarray(head['W'], np.float32).tobytes(), np.asarray(head['b'], np.float32).tobytes(),
                       float(head['T']), json.dumps(head['thresholds']), json.dumps(report), int(n_labels), db.now_ms()))
    with _lock:
        _cache.pop((facet, space), None)


def load(facet, space):
    with _lock:
        if (facet, space) in _cache:
            return _cache[(facet, space)]
    import sqlite3
    try:
        r = db.conn().execute('SELECT * FROM facet_heads WHERE facet = ? AND space = ? ORDER BY id DESC LIMIT 1', (facet, space)).fetchone()
    except sqlite3.Error:
        return None   # no worker database (a test of the classifier alone), or not migrated yet
    h = None
    if r:
        keys = json.loads(r['classes'])
        W = np.frombuffer(r['weights'], np.float32).reshape(len(keys), -1)
        h = {'id': r['id'], 'classes': keys, 'W': W, 'b': np.frombuffer(r['bias'], np.float32), 'T': r['temperature'],
             'thresholds': json.loads(r['thresholds']), 'report': json.loads(r['report']), 'labels': r['labels'], 'created_at': r['created_at']}
    with _lock:
        _cache[(facet, space)] = h
    return h


def holdout_report(head, X, y):
    """Precision of auto and coverage on held-out items (never trained on)."""
    if not len(y):
        return None
    P = predict(head, X)
    auto = correct = 0
    right = 0
    for p, t in zip(P, y):
        k, conf, gap, a = decide(head, p)
        right += int(k == head['classes'][t])
        if a:
            auto += 1
            correct += int(k == head['classes'][t])
    return {'n': int(len(y)), 'accuracy': round(right / len(y), 4), 'auto': auto, 'auto_precision': round(correct / auto, 4) if auto else None,
            'coverage': round(auto / len(y), 4)}


def train(facet, space, rows, target=None, baseline=None):
    """rows: [(sha1, feature vector, value, source)]. Trains, stores and returns the report (or raises ValueError).
    baseline: {sha1: what the reading the head would replace says}; the head is active only when its held-out accuracy
    beats that reading's on the same labels by a point (a head on too few labels is worse than none)."""
    lab = {s: (v, src) for s, _, v, src in rows}
    tr, ho = split(lab)
    keys = sorted({v for v, _ in tr.values()})
    if len(tr) < MIN_LABELS or len(keys) < 2:
        raise ValueError(f'need at least {MIN_LABELS} labels in two values or more (have {len(tr)})')
    feats = {s: f for s, f, _, _ in rows}
    X = np.stack([feats[s] for s in tr])
    y = np.array([keys.index(v) for v, _ in tr.values()])
    res = fit(X, y, keys, target)
    head = {'classes': keys, 'W': res['W'], 'b': res['b'], 'T': res['T'], 'thresholds': res['thresholds']}
    hk = [s for s in ho if ho[s][0] in keys]
    hrep = holdout_report(head, np.stack([feats[s] for s in hk]), np.array([keys.index(ho[s][0]) for s in hk])) if hk else None
    base = None
    if baseline:
        got = [baseline.get(s) == v for s, (v, _) in tr.items() if s in baseline]
        base = round(sum(got) / len(got), 4) if got else None
    active = base is None or res['accuracy'] >= base + 0.01
    # The owner's labels are the evaluation set too (WP-C13b): on the held-out items the owner labelled, the new head must
    # be at least as right as the head it would replace, or the old one stays in use.
    owner_check = None
    prev = load(facet, space)
    ok_ = [s for s in hk if ho[s][1] == 'owner']
    if prev and len(ok_) >= 5 and prev['classes'] == keys:
        Xo = np.stack([feats[s] for s in ok_])
        yo = [ho[s][0] for s in ok_]
        acc = lambda h: sum(int(decide(h, p)[0] == v) for p, v in zip(predict(h, Xo), yo)) / len(yo)
        owner_check = {'n': len(ok_), 'new': round(acc(head), 4), 'old': round(acc(prev), 4)}
        if owner_check['new'] < owner_check['old']:
            active = False
    report = {'folders': res['report'], 'cv_accuracy': res['accuracy'], 'n': res['n'], 'lam': res['lam'], 'temperature': round(res['T'], 4),
              'owner': sum(1 for _, src in tr.values() if src == 'owner'), 'agent': sum(1 for _, src in tr.values() if src == 'agent'), 'holdout': hrep,
              'baseline_accuracy': base, 'owner_check': owner_check, 'active': bool(active), 'target_precision': target or 0.95}
    if not active and prev and (prev.get('report') or {}).get('active'):
        return {**report, 'kept': prev['id']}   # the old head stays in use: nothing stored
    store(facet, space, head, report, len(lab))
    db.set_meta(f'heads.{facet}.labels_at_train', len(lab))
    return report


def due(facet, n_now):
    """Whether a head should retrain: never trained with enough labels, or RETRAIN_EVERY new ones since."""
    last = db.get_meta(f'heads.{facet}.labels_at_train')
    if last is None:
        return n_now >= MIN_LABELS
    return n_now - int(last) >= RETRAIN_EVERY


# ------------------------------------------------------------------ the doc-type head

DOC_SPACE = 'text:hash2048:v1'


def doc_type_head():
    """A callable text -> (doc type, confidence) for the trained doc-type head, or None (no head yet)."""
    h = load('doc_type', DOC_SPACE)
    if not h:
        return None

    def f(text):
        p = predict(h, text_features(text)[None])[0]
        k, conf, gap, auto = decide(h, p)
        # above its 95 %-precision threshold the head's reading counts as sure (0.95); below, a guess at its own
        # probability (the composer's bands send it to review), and nothing under 0.5
        if auto:
            return k, max(0.95, round(conf, 4))
        return (k, round(min(conf, 0.9), 4)) if conf >= 0.5 and gap >= 0.1 else None
    return f


def doc_type_version():
    h = load('doc_type', DOC_SPACE)
    return f"h{h['id']}" if h else '-'


def train_doc_type(text_of):
    """Train the doc-type head from the labels; text_of(sha1) -> the document's text (or None)."""
    rows = []
    for s, (v, src) in labels('doc_type').items():
        t = text_of(s)
        if t:
            rows.append((s, text_features(t), v, src))
    return train('doc_type', DOC_SPACE, rows)


# ------------------------------------------------------------------ the screen head

def screen_space(image_space):
    return f'screen:{image_space}:v1'


def screen_head(image_space):
    return load('category', screen_space(image_space)) if image_space else None


SCREEN_TARGET = 0.99   # the screen head's auto band: 99 % precision on held-out labels (the 1 % wrong-at-auto gate)


def train_screen(model):
    """Train the screen head from the labelled screen captures of this space (the owner's and the agent's labels)."""
    from .. import classify, read
    from ..jobs import crops_for
    from ..paths import looks_like_screenshot_name
    if model.S is None or not model.space:
        raise ValueError('the screen head needs the image model (Settings -> AI & Tools)')
    lab = labels('category')
    keys = list(model.S_keys)
    c = db.conn()
    shas = list(lab)
    rows, base = [], {}
    crops = crops_for(shas, model.space)
    for i in range(0, len(shas), 500):
        chunk = shas[i:i + 500]
        q = ('SELECT f.sha1, f.name, f.meta, a.width, a.height, a.faces, a.vec FROM files f JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? '
             'WHERE a.vec IS NOT NULL AND f.sha1 IN (%s) GROUP BY f.sha1' % ','.join('?' * len(chunk)))
        for r in c.execute(q, [model.space, *chunk]):
            meta = json.loads(r['meta'] or '{}')
            rule = classify.rule_for(r['name'], meta, r['width'], r['height'])
            if not rule and not looks_like_screenshot_name(r['name']):
                continue
            v, src = lab[r['sha1']]
            if v not in keys:
                continue
            o = c.execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'ocr' ORDER BY created_at DESC LIMIT 1", (r['sha1'],)).fetchone()
            ocr = json.loads(o['value']) if o else None
            faces = json.loads(r['faces'] or '[]')
            out = {}
            k, _, _, _ = classify.screen_check(np.frombuffer(r['vec'], np.float16).astype(np.float32), keys, model.S, bool(rule),
                                               classify.pixel_cues(read.thumb_path(r['sha1'])), faces, crop=crops.get(r['sha1']), ocr=ocr, out=out)
            rows.append((r['sha1'], screen_features(out['full'], out.get('crop'), ocr, keys, classify.big_face(faces)), v, src))
            base[r['sha1']] = k
    return train('category', screen_space(model.space), rows, target=SCREEN_TARGET, baseline=base)


def retrain_due(model=None):
    """Retrain the heads whose labels grew by RETRAIN_EVERY (or that reached MIN_LABELS); returns {facet: report or error}."""
    out = {}
    n = len(labels('category'))
    if model is not None and due('category', n):
        try:
            out['category'] = train_screen(model)
        except ValueError as e:
            out['category'] = {'error': str(e)}
    n = len(labels('doc_type'))
    if due('doc_type', n):
        try:
            out['doc_type'] = train_doc_type(_doc_text)
        except ValueError as e:
            out['doc_type'] = {'error': str(e)}
    return out


def _doc_text(sha1):
    from .. import extractors
    r = db.conn().execute('SELECT path FROM files WHERE sha1 = ? ORDER BY seen_at DESC LIMIT 1', (sha1,)).fetchone()
    if not r:
        r = db.conn().execute('SELECT path FROM hash_cache WHERE sha1 = ? LIMIT 1', (sha1,)).fetchone()
    if not r:
        return None
    try:
        how, t = extractors.extract(r['path'])
    except Exception:
        return None
    return t if how != 'protected' else None
