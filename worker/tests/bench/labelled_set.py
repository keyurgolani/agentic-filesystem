"""The owner-labelled image set evaluator (EVAL.md §2; the regression gate S6 for every change to the image classifiers).

It reads what the worker already knows about each labelled image by SHA-1 (its vector, EXIF, faces, its inner crop) from
a copy of the worker's photos.db, classifies them with this repository's code, and prints the per-class recall, the
precision of what stays in Screenshots, the confusion matrix, the bands and the gate. It copies nothing: no image is
read, written or sent (the image model is needed only for prompt texts the database copy has no vector for).

The labels stay outside the repository:
  --index  JSON [{"n": 0, "sha1": "…"}, …]           the images, by number
  --labels lines "<class> n n n …" (# comments)       classes P (people), F (forwards), D (documents); the rest S
  --skip   numbers not to score (an item the owner set aside)
  --crops  an .npz with sha and vecs (crop vectors made by the pipeline) when the copy has no crop_vecs yet
  --thumbs the worker's thumbnails folder (the pixel cues read them; without it the cues are off)
  --ocr    a JSON {sha1: OCR numbers} (attributes/ocr.features) when the copy has no `ocr` attributes yet; --no-ocr: off
  --split  even|odd: score one half (the other one is for tuning)

    python -m tests.bench.labelled_set --db photos.db --index index.json --labels decisions.txt [--thumbs DIR] [--json]
"""
import argparse
import json
import os
import sqlite3
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

MAP = {'screenshots': 'S', 'family': 'P', 'memes': 'F', 'docs': 'D'}
GATE = {'screenshots_precision': 0.95, 'P': 0.90, 'D': 0.90, 'F': 0.85, 'P_as_F_max': 0.02, 'wrong_at_auto_max': 0.01}


def read_labels(index, labels, skip=()):
    with open(index, encoding='utf-8') as f:
        idx = json.load(f)
    cls = {}
    with open(labels, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            k, *ns = line.split()
            for n in ns:
                cls[int(n)] = k
    return [{'n': e['n'], 'sha1': e['sha1'], 'gt': cls.get(e['n'], 'S')} for e in idx if e['n'] not in set(skip)]


def setup_model(c, embed=None):
    """The classifier as the worker builds it, from the copy's categories and text vectors (embed() for missing ones)."""
    from afs_worker import classify
    from afs_worker.model import MODEL
    sp = c.execute('SELECT model FROM analyses GROUP BY model ORDER BY count(*) DESC').fetchone()[0]
    cats = [dict(r) for r in c.execute("SELECT * FROM categories ORDER BY key = 'other', position, key")]
    for x in cats:
        x['prompts'] = json.loads(x['prompts'])
    terms = classify.load_vocab()
    texts = list(dict.fromkeys([p for x in cats for p in x['prompts']] + [classify.tag_prompt(t) for t in terms] + classify.screen_texts()))
    vecs = {}
    for t in texts:
        r = c.execute('SELECT vec FROM text_vecs WHERE text = ? AND model = ?', (t, sp)).fetchone()
        if r:
            vecs[t] = np.frombuffer(r[0], dtype=np.float16).astype(np.float32)
    missing = [t for t in texts if t not in vecs]
    if missing:
        if embed is None:
            from afs_worker import providers
            embed = lambda ts: providers.embed_text(ts, sp)  # noqa: E731 (inside the worker image)
        vecs.update(embed(missing))
    MODEL.categories, MODEL.keys, MODEL.terms, MODEL.space = cats, [x['key'] for x in cats], terms, sp
    MODEL.C = classify.class_matrix(cats, vecs)
    MODEL.S_keys, MODEL.S = classify.screen_matrix(cats, vecs, MODEL.C)
    MODEL.T = np.stack([vecs[classify.tag_prompt(t)] for t in terms]).astype(np.float32)
    MODEL.head = None
    MODEL._bump()
    MODEL.ready = True
    return MODEL, sp


def evaluate(db, index, labels, skip=(), crops=None, thumbs=None, split=None, embed=None, use_crops=True, ocr=None, use_ocr=True, review=None):
    from afs_worker import read
    from afs_worker.attributes import subject
    if thumbs:
        read.thumb_path = lambda sha1: os.path.join(thumbs, sha1[:2], sha1 + '.webp')
    else:
        read.thumb_path = lambda sha1: '/nonexistent'
    c = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
    c.row_factory = sqlite3.Row
    model, sp = setup_model(c, embed)
    L = read_labels(index, labels, skip)
    if split:
        L = [e for e in L if (e['n'] % 2 == 0) == (split == 'even')]
    feats = {}
    if ocr:
        with open(ocr, encoding='utf-8') as f:
            feats = {k: v for k, v in json.load(f).items() if isinstance(v, dict) and 'lines' in v}
    crop = {}
    if crops:
        z = np.load(crops, allow_pickle=True)
        crop = dict(zip(z['sha'].tolist(), z['vecs']))
    rows, y = [], []
    for e in L:
        r = c.execute('SELECT f.name, f.meta, a.width, a.height, a.faces, a.vec FROM files f JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? '
                      'WHERE f.sha1 = ? LIMIT 1', (sp, e['sha1'])).fetchone()
        if not r:
            continue
        cv = crop.get(e['sha1'])
        if cv is None:
            try:
                q = c.execute('SELECT vec FROM crop_vecs WHERE sha1 = ? AND model = ? AND vec IS NOT NULL', (e['sha1'], sp)).fetchone()
                cv = np.frombuffer(q[0], dtype=np.float16).astype(np.float32) if q else None
            except sqlite3.OperationalError:
                cv = None
        of = feats.get(e['sha1'])
        if of is None and use_ocr:
            try:
                q = c.execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'ocr' ORDER BY created_at DESC LIMIT 1", (e['sha1'],)).fetchone()
                of = json.loads(q[0]) if q else None
            except sqlite3.OperationalError:
                of = None
        rows.append({'name': r['name'], 'meta': json.loads(r['meta'] or '{}'), 'width': r['width'], 'height': r['height'],
                     'faces': json.loads(r['faces'] or '[]'), 'label': None, 'sha1': e['sha1'], 'crop': cv if use_crops else None,
                     'ocr': of if use_ocr else None,
                     'vec': np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32)})
        y.append(e['gt'])
    V = np.stack([r.pop('vec') for r in rows])
    out = model.classify(V, rows)
    pc = np.array([MAP.get(p['category'], 'X') for p in out])
    y = np.array(y)
    bands = np.array([subject.band_of(p, 'screenshot', r.get('ocr')) for p, r in zip(out, rows)])
    n = len(y)
    rec = {g: round(float(((pc == g) & (y == g)).sum() / max(1, (y == g).sum())), 3) for g in 'SPFD'}
    m = {
        'n': n, 'accuracy': round(float((pc == y).mean()), 4),
        'screenshots_precision': round(float(((pc == 'S') & (y == 'S')).sum() / max(1, (pc == 'S').sum())), 3),
        'recall': rec, 'P_as_F': round(float(((pc == 'F') & (y == 'P')).sum() / max(1, (y == 'P').sum())), 3),
        'confusion': {g: {l: int(((y == g) & (pc == l)).sum()) for l in 'SPFDX'} for g in 'SPFD'},
        'bands': {b: int((bands == b).sum()) for b in ('auto', 'assume', 'review', 'leave')},
        'wrong_at_auto': round(float(((bands == 'auto') & (pc != y)).sum() / max(1, n)), 4),
        'crops': int(sum(1 for r in rows if r['crop'] is not None)), 'ocr': int(sum(1 for r in rows if r.get('ocr'))), 'space': sp,
    }
    # The review band (CLAUDE-ENGINE.md §2f): what the local pipeline files on its own (auto and assume), and how many go to
    # Claude's review. What the review then decides needs the owner's Samples consent on the place (not measured here).
    keep = bands != 'review'
    in_s = (pc == 'S') & keep
    m['review'] = int((~keep).sum())
    m['unreviewed'] = {'n': int(keep.sum()), 'accuracy': round(float(((pc == y) & keep).sum() / max(1, keep.sum())), 4),
                       'screenshots_precision': round(float((in_s & (y == 'S')).sum() / max(1, in_s.sum())), 3),
                       'recall': {g: round(float(((pc == g) & (y == g) & keep).sum() / max(1, ((y == g) & keep).sum())), 3) for g in 'SPFD'}}
    m['gate'] = {'screenshots_precision': m['screenshots_precision'] >= GATE['screenshots_precision'], 'P': rec['P'] >= GATE['P'],
                 'D': rec['D'] >= GATE['D'], 'F': rec['F'] >= GATE['F'], 'P_as_F': m['P_as_F'] <= GATE['P_as_F_max'],
                 'wrong_at_auto': m['wrong_at_auto'] <= GATE['wrong_at_auto_max']}
    return m


def show(m, title='labelled set'):
    print(f"{title}: accuracy {m['accuracy'] * 100:.1f} % of {m['n']} (crops for {m['crops']}, OCR for {m.get('ocr', 0)}); precision of Screenshots {m['screenshots_precision']}; recall "
          + ' '.join(f'{k} {v}' for k, v in m['recall'].items()) + f"; people as forwards {m['P_as_F']}; wrong at auto {m['wrong_at_auto'] * 100:.1f} %")
    print('  gt \\ pred   S    P    F    D    other')
    for g, row in m['confusion'].items():
        print(f'  {g}        ' + ' '.join(f'{row[l]:4d}' for l in 'SPFDX'))
    print(f"  bands {m['bands']}; gate: " + ', '.join(f"{k} {'ok' if v else 'not yet'}" for k, v in m['gate'].items()))
    u = m.get('unreviewed')
    if u:
        print(f"  filed without review: {u['n']} (accuracy {u['accuracy'] * 100:.1f} %, precision of Screenshots {u['screenshots_precision']}, recall "
              + ' '.join(f'{k} {v}' for k, v in u['recall'].items()) + f"); to Claude's review: {m['review']}")


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', required=True)
    ap.add_argument('--index', required=True)
    ap.add_argument('--labels', required=True)
    ap.add_argument('--skip', type=int, nargs='*', default=[])
    ap.add_argument('--crops')
    ap.add_argument('--thumbs')
    ap.add_argument('--split', choices=['even', 'odd'])
    ap.add_argument('--no-crops', action='store_true')
    ap.add_argument('--ocr')
    ap.add_argument('--no-ocr', action='store_true')
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    m = evaluate(a.db, a.index, a.labels, a.skip, a.crops, a.thumbs, a.split, use_crops=not a.no_crops, ocr=a.ocr, use_ocr=not a.no_ocr)
    print(json.dumps(m, indent=1)) if a.json else show(m)
