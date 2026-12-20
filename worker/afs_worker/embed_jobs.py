"""Embedding jobs: embeddings.shadow (compare two spaces on a fixed sample, touching no predictions)
and embeddings.reembed (fill a new space for every analysed photo, then make it the active one).

Shadow report (MIGRATION §2.2, WP7 thresholds from OPEN-QUESTIONS Q11):
- cosine between the two spaces' vectors of the same photo (mean, p5, min);
- agreement of zero-shot top-1 across the folders;
- held-out precision per folder on the owner's labels in both spaces (needs labels);
- search: overlap of the top 10 for fixed queries;
- faces: agreement of the face-count buckets the selfie and group cues use (0, 1, 2+);
- throughput: photos/s of each provider's embedding call (and of the CPU models on a smaller sample).
"""
import json
import os
import time

import numpy as np

from . import classify, config, db, jobq, paths, providers, read

QUERIES = ['dog at the beach', 'birthday cake with candles', 'a receipt from a shop', 'screenshot of a chat',
           'mountains at sunset']
SCHEMA = """
CREATE TABLE IF NOT EXISTS shadow_vecs (
  run INTEGER NOT NULL, sha1 TEXT NOT NULL, space TEXT NOT NULL, vec BLOB NOT NULL, faces TEXT,
  PRIMARY KEY (run, sha1, space));
"""


def init():
    db.conn().executescript(SCHEMA)


def _gpu_wait(ctx, need_mb):
    """Wait while the GPU is busy with a large Ollama model (the 16 GB budget), checking every 20 s."""
    for _ in range(90):
        why = providers.busy(None)
        if not why:
            return True
        if ctx:
            ctx.progress({'phase': 'waiting', 'note': f'GPU busy: {why}'})
            if ctx.should_stop():
                return False
        time.sleep(20)
    return True


def _sample(spec):
    if spec.get('paths'):
        return [paths.normalize(p) for p in spec['paths']]
    if spec.get('sample_file'):
        with open(spec['sample_file']) as f:
            d = json.load(f)
        return [paths.normalize(p) for p in (d.get('selection') if isinstance(d, dict) else d)]
    raise ValueError('give paths or a sample_file')


def _folder_matrix(sp):
    cats = [dict(r) for r in db.conn().execute('SELECT key, prompts FROM categories ORDER BY position, key')]
    for c in cats:
        c['prompts'] = json.loads(c['prompts'])
    texts = [p for c in cats for p in c['prompts']]
    vecs = providers.embed_text(texts, sp)
    return [c['key'] for c in cats], classify.class_matrix(cats, vecs)


def _bucket(faces, min_score):
    big = [f for f in faces or [] if f[4] >= min_score and (f[2] - f[0]) * (f[3] - f[1]) >= 0.004]
    return min(len(big), 2)


def _held_out(sp, sha_to_vec, keys, C):
    """Per-folder 5-fold held-out precision of the trained head on the owner's labels (or None)."""
    labels = dict(db.conn().execute('SELECT sha1, category FROM labels').fetchall())
    rows = [(sha, labels[sha]) for sha in sha_to_vec if sha in labels and labels[sha] in keys]
    if len(rows) < max(10, config.HEAD_MIN_LABELS) or len({c for _, c in rows}) < 2:
        return {'labels': len(rows), 'note': f'needs at least {max(10, config.HEAD_MIN_LABELS)} labelled photos in two folders'}
    X = np.stack([sha_to_vec[s] for s, _ in rows])
    y = np.array([keys.index(c) for _, c in rows])
    res = classify.train_head(X, y, config.LOGIT_SCALE * C, keys)
    return {'labels': len(rows), 'folders': {k: {'precision': v.get('precision'), 'support': v.get('support')}
                                             for k, v in res['report'].items()}, 'accuracy': res['accuracy']}


@jobq.job_type('embeddings.shadow', resource='gpu')
def shadow(ctx, spec):
    init()
    a = spec.get('a') or providers.immich_space()
    b = spec.get('b') or (providers.ONNX.space_of(providers.ONNX.available_models()[0][0]['id'])
                          if providers.ONNX.available_models() else None)
    if not b:
        raise ValueError('no built-in model installed to compare with')
    run = ctx.id if ctx else int(time.time())
    sample = _sample(spec)
    limit = int(spec.get('limit') or len(sample))
    sample = sample[:limit]
    t_read = t_a = t_b = 0.0
    n_a = n_b = 0
    vec_a, vec_b, faces_a, faces_b, shas = {}, {}, {}, {}, []
    have = {(r[0], r[1]) for r in db.conn().execute('SELECT sha1, space FROM shadow_vecs WHERE run = ?', (run,))}
    batch = int(spec.get('batch') or 16)
    pend = []

    def flush():
        nonlocal t_b, n_b
        if not pend:
            return
        t0 = time.perf_counter()
        V, F = providers.embed_images([j for _, j in pend], b, faces=True)
        t_b += time.perf_counter() - t0
        n_b += len(pend)
        with db.tx() as w:
            for (sha, _), v, f in zip(pend, V, F):
                vec_b[sha], faces_b[sha] = v, f
                w.execute('INSERT OR REPLACE INTO shadow_vecs (run, sha1, space, vec, faces) VALUES (?, ?, ?, ?, ?)',
                          (run, sha, b, v.astype(np.float16).tobytes(), json.dumps(f)))
        pend.clear()

    for i, p in enumerate(sample):
        if ctx and ctx.should_stop():
            return {'_status': 'paused', 'done': i}
        if i % 32 == 0:
            if not _gpu_wait(ctx, 2600):
                return {'_status': 'paused', 'done': i}
            if ctx:
                ctx.progress({'phase': 'embedding', 'done': i, 'total': len(sample)})
        t0 = time.perf_counter()
        try:
            data, sha = read.read_file(p, config.MAX_INPUT_BYTES)
            an = read.analyze(p, data, paths.kind_of(os.path.basename(p)))
        except Exception:
            continue
        t_read += time.perf_counter() - t0
        shas.append(sha)
        if (sha, a) not in have:
            t0 = time.perf_counter()
            if a.startswith('immich:'):
                v, f = providers.IMMICH.embed_image(an['jpeg'], faces=True)
            else:
                Va, Fa = providers.embed_images([an['jpeg']], a, faces=True)
                v, f = Va[0], Fa[0]
            t_a += time.perf_counter() - t0
            n_a += 1
            vec_a[sha], faces_a[sha] = v, f
            db.conn().execute('INSERT OR REPLACE INTO shadow_vecs (run, sha1, space, vec, faces) VALUES (?, ?, ?, ?, ?)',
                              (run, sha, a, np.asarray(v, np.float16).tobytes(), json.dumps(f)))
        pend.append((sha, an['jpeg']))
        if len(pend) >= batch:
            flush()
    flush()
    # Vectors stored by an earlier, interrupted attempt of this run.
    for sha, sp, vec, fj in db.conn().execute('SELECT sha1, space, vec, faces FROM shadow_vecs WHERE run = ?', (run,)):
        v = np.frombuffer(vec, np.float16).astype(np.float32)
        (vec_a if sp == a else vec_b).setdefault(sha, v)
        (faces_a if sp == a else faces_b).setdefault(sha, json.loads(fj or '[]'))
    both = [s for s in dict.fromkeys(shas) if s in vec_a and s in vec_b]
    rep = {'run': run, 'a': a, 'b': b, 'n': len(both), 'sample': len(sample), 'at': db.now_ms(),
           'device_b': providers.ONNX.device_in_use(b) if b.startswith('onnx:') else 'service'}
    if not both:
        rep['error'] = 'no photo was embedded in both spaces'
        return rep
    A = np.stack([vec_a[s] for s in both]).astype(np.float32)
    B = np.stack([vec_b[s] for s in both]).astype(np.float32)
    same_dim = A.shape[1] == B.shape[1]
    if same_dim:
        cos = np.sum(A * B, axis=1)
        rep['cosine'] = {'mean': round(float(cos.mean()), 4), 'p5': round(float(np.percentile(cos, 5)), 4),
                         'min': round(float(cos.min()), 4), 'median': round(float(np.median(cos)), 4)}
    else:
        rep['cosine'] = {'note': f'different dimensions ({A.shape[1]} vs {B.shape[1]}): not comparable'}
    keys, Ca = _folder_matrix(a)
    _, Cb = _folder_matrix(b)
    ta, tb = np.argmax(A @ Ca.T, axis=1), np.argmax(B @ Cb.T, axis=1)
    per = {}
    for k_i, k in enumerate(keys):
        m = ta == k_i
        per[k] = {'n': int(m.sum()), 'agree': int((tb[m] == k_i).sum())}
    rep['zero_shot'] = {'agreement': round(float((ta == tb).mean()), 4), 'folders': per}
    rep['precision'] = {'a': _held_out(a, dict(zip(both, A)), keys, Ca), 'b': _held_out(b, dict(zip(both, B)), keys, Cb)}
    qa = providers.embed_text(QUERIES, a)
    qb = providers.embed_text(QUERIES, b)
    srch = []
    for q in QUERIES:
        top_a = list(np.argsort(-(A @ qa[q]))[:10])
        top_b = list(np.argsort(-(B @ qb[q]))[:10])
        srch.append({'q': q, 'overlap': len(set(top_a) & set(top_b)), 'same_position': sum(1 for x, y in zip(top_a, top_b) if x == y)})
    rep['search'] = srch
    fa = [_bucket(faces_a.get(s), config.FACE_MIN_SCORE) for s in both]
    fb = [_bucket(faces_b.get(s), config.YUNET_MIN_SCORE) for s in both]
    rep['faces'] = {'bucket_agreement': round(float(np.mean([x == y for x, y in zip(fa, fb)])), 4),
                    'a': {str(k): fa.count(k) for k in (0, 1, 2)}, 'b': {str(k): fb.count(k) for k in (0, 1, 2)},
                    'a_provider': 'immich-ml' if a.startswith('immich:') else 'yunet',
                    'b_provider': (providers.REGISTRY.resolve('face.detect') or {}).get('provider')}
    rep['throughput'] = {'read_per_s': round(len(shas) / t_read, 2) if t_read else None,
                         'a_per_s': round(n_a / t_a, 2) if t_a else None, 'b_per_s': round(n_b / t_b, 2) if t_b else None}
    cpu_n = int(spec.get('cpu_sample') or 0)
    if cpu_n:
        rep['throughput']['cpu'] = _cpu_bench(sample[:cpu_n])
    rep['thresholds'] = thresholds(rep)
    db.set_meta('shadow:last', rep)
    return rep


def _cpu_bench(sample):
    """photos/s of each installed ONNX model on the CPU (a separate CPU-only session)."""
    from .providers.onnx_siglip2 import _Model
    jpegs = []
    for p in sample:
        try:
            data, _ = read.read_file(p, config.MAX_INPUT_BYTES)
            jpegs.append(read.analyze(p, data, paths.kind_of(os.path.basename(p)))['jpeg'])
        except Exception:
            continue
    out = {}
    for e, root, _ in providers.ONNX.available_models():
        m = _Model(e, root, 'cpu')
        m.images(jpegs[:2])  # warm up (session creation)
        t0 = time.perf_counter()
        m.images(jpegs)
        dt = time.perf_counter() - t0
        out[e['id']] = {'photos': len(jpegs), 'per_s': round(len(jpegs) / dt, 2) if dt else None, 'device': m.used_device}
    return out


def thresholds(rep):
    """Q11: precision per folder no more than 2 points below the Immich space; >= 7 of the top 10 the same
    for 5 searches; >= 10 photos/s on the GPU."""
    out = {}
    pa, pb = (rep.get('precision') or {}).get('a') or {}, (rep.get('precision') or {}).get('b') or {}
    if pa.get('folders') and pb.get('folders'):
        worst = min(((pb['folders'][k].get('precision') or 0) - (pa['folders'][k].get('precision') or 0)) * 100
                    for k in pa['folders'] if k in pb['folders'])
        out['precision'] = {'pass': worst >= -2, 'worst_drop_points': round(worst, 2)}
    else:
        out['precision'] = {'pass': None, 'note': pa.get('note') or pb.get('note') or 'no labels'}
    s = rep.get('search') or []
    out['search'] = {'pass': bool(s) and all(x['overlap'] >= 7 for x in s), 'overlaps': [x['overlap'] for x in s]}
    sp = (rep.get('throughput') or {}).get('b_per_s')
    out['speed'] = {'pass': bool(sp) and sp >= 10, 'per_s': sp, 'device': rep.get('device_b')}
    vals = [v['pass'] for v in out.values()]
    out['verdict'] = 'pass' if all(v is True for v in vals) else 'fail' if any(v is False for v in vals) else 'incomplete'
    return out


# ------------------------------------------------------------------ re-embed

@jobq.job_type('embeddings.reembed', resource='gpu')
def reembed(ctx, spec):
    """Fill space `to` for every photo analysed in space `frm`, then make `to` the active space,
    retrain the head from the owner's labels (keyed by sha1, so no re-labelling) and reclassify."""
    from . import jobs
    from .model import MODEL
    frm = spec.get('from') or db.get_meta('photos.space')
    to = spec.get('to') or providers.resolved_space()
    if not to or to == frm:
        return {'note': 'nothing to do', 'from': frm, 'to': to}
    c = db.conn()
    todo = c.execute("""SELECT a.sha1, a.width, a.height, a.aspect, a.phash, a.dhash, a.sharp, a.clip_lo, a.clip_hi
                        FROM analyses a WHERE a.model = ? AND a.prep = ? AND NOT EXISTS (
                          SELECT 1 FROM analyses b WHERE b.sha1 = a.sha1 AND b.model = ? AND b.prep = a.prep)""",
                     (frm, config.PREP_VERSION, to)).fetchall()
    total = len(todo) + c.execute('SELECT count(*) FROM analyses WHERE model = ? AND prep = ?', (to, config.PREP_VERSION)).fetchone()[0]
    done = total - len(todo)
    missing = 0
    for i in range(0, len(todo), 16):
        if ctx and ctx.should_stop():
            return {'_status': 'paused', 'done': done, 'total': total}
        if not _gpu_wait(ctx, 2600):
            return {'_status': 'paused', 'done': done, 'total': total}
        chunk = todo[i:i + 16]
        got = []
        for r in chunk:
            fr = c.execute("SELECT path, kind FROM files WHERE sha1 = ? AND junk IS NULL ORDER BY id DESC", (r['sha1'],)).fetchall()
            jpeg = None
            for f in fr:
                try:
                    data, sha = read.read_file(f['path'], config.MAX_INPUT_BYTES)
                    if sha != r['sha1']:
                        continue
                    jpeg = read.analyze(f['path'], data, f['kind'])['jpeg']
                    break
                except Exception:
                    continue
            if jpeg is None:
                missing += 1
                continue
            got.append((r, jpeg))
        if got:
            V, F = providers.embed_images([j for _, j in got], to, faces=True)
            with db.tx() as w:
                for (r, _), v, f in zip(got, V, F):
                    w.execute('INSERT OR REPLACE INTO analyses (sha1, model, prep, width, height, aspect, phash, dhash, sharp, clip_lo, '
                              'clip_hi, faces, vec, thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
                              (r['sha1'], to, config.PREP_VERSION, r['width'], r['height'], r['aspect'], r['phash'], r['dhash'],
                               r['sharp'], r['clip_lo'], r['clip_hi'], json.dumps(f), np.asarray(v, np.float16).tobytes(), db.now_ms()))
            done += len(got)
        if ctx:
            ctx.progress({'phase': 're-embedding', 'done': done, 'total': total, 'missing': missing})
    providers.set_space(to)
    MODEL.load()
    retrained = None
    try:
        if db.conn().execute('SELECT count(*) FROM labels').fetchone()[0] >= config.HEAD_MIN_LABELS:
            retrained = MODEL.train().get('report')
    except ValueError as e:
        retrained = {'note': str(e)}
    n = jobs.reclassify(force=True)
    return {'from': frm, 'to': to, 'done': done, 'total': total, 'missing': missing, 'reclassified': n, 'head': retrained}
