"""What the board shows: folders, duplicates, stacks, search, review, and sort plans."""
import datetime as dt
import json
import os
import secrets
import threading
import time

import numpy as np

from . import classify, config, db, dupes, jobs, paths, plan, read
from .classify import DUPLICATES, UNSURE
from .model import MODEL

_cache = {}
_cache_lock = threading.Lock()
_versions = {}


def invalidate(job_id=None):
    with _cache_lock:
        if job_id is None:
            _cache.clear()
        else:
            _cache.pop(job_id, None)
        _versions[job_id] = _versions.get(job_id, 0) + 1


_dirty = set()


def _mark(job_id):
    _dirty.add(job_id)


jobs.on_change(_mark)


def fmt_bytes(n):
    n = float(n or 0)
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1024 or unit == 'TB':
            return f'{n:.0f} {unit}' if unit == 'B' or n >= 10 else f'{n:.1f} {unit}'
        n /= 1024
    return f'{n:.1f} TB'


def _space():
    from .jobs import NO_SPACE
    return MODEL.space or NO_SPACE


def _photo_rows(job_id):
    return db.conn().execute(
        """SELECT f.id, f.path, f.dir, f.name, f.kind, f.size, f.mtime, f.sha1, f.meta,
                  a.width, a.height, a.aspect, a.phash, a.sharp, a.clip_lo, a.clip_hi, a.faces, a.vec,
                  p.category, p.suggestion, p.confidence, p.margin, p.source, p.tags, p.vlm, p.probs, l.category AS label
           FROM job_files jf JOIN files f ON f.id = jf.file_id
           JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ?
           LEFT JOIN preds p ON p.sha1 = f.sha1 LEFT JOIN labels l ON l.sha1 = f.sha1
           WHERE jf.job_id = ? AND f.kind IN ('image', 'raw') AND f.junk IS NULL""",
        (_space(), config.PREP_VERSION, job_id)).fetchall()


def _taken(meta, name, mtime, takeout):
    t, src = read.capture_time(meta, name, mtime, takeout)
    return t, src


class JobData:
    """Everything derived for one job, cached until its data changes."""

    def __init__(self, job_id):
        self.job_id = job_id
        self.built_at = time.time()
        job = jobs.get_job(job_id)
        if not job:
            raise KeyError(job_id)
        self.job = job
        if MODEL.ready:
            jobs.reclassify(job_id)
        rows = _photo_rows(job_id)
        all_files = db.conn().execute(
            'SELECT f.id, f.path, f.dir, f.name, f.kind, f.size, f.meta, f.junk FROM job_files jf JOIN files f ON f.id = jf.file_id '
            'WHERE jf.job_id = ?', (job_id,)).fetchall()
        self.files = [{'id': r['id'], 'path': r['path'], 'dir': r['dir'], 'name': r['name'], 'kind': r['kind'],
                       'size': r['size'], 'meta': json.loads(r['meta'] or '{}'), 'junk': r['junk']} for r in all_files]
        self.bundles = plan.make_bundles([f for f in self.files if not (f['kind'] in plan.PHOTO_KINDS and f['junk'])])
        takeout = {}
        for b in self.bundles:
            for m in b['members']:
                if b['roles'].get(m['id']) == 'takeout' and m['meta'].get('tk'):
                    takeout[b['primary']['id']] = m['meta']['tk']
        self.photos = []
        self.by_id = {}
        vecs = []
        keep = {r[0] for r in db.conn().execute('SELECT file_id FROM keep_choices').fetchall()}
        for r in rows:
            meta = json.loads(r['meta'] or '{}')
            t, tsrc = _taken(meta, r['name'], r['mtime'], takeout.get(r['id']))
            cat = r['label'] or r['category'] or UNSURE
            vlm = json.loads(r['vlm']) if r['vlm'] else None
            if cat == UNSURE and vlm and vlm.get('folder_key') in MODEL.keys:
                cat = vlm['folder_key']   # the vision model described it (the offer in Understand)
            p = {
                'id': r['id'], 'path': r['path'], 'dir': r['dir'], 'name': r['name'], 'kind': r['kind'], 'size': r['size'],
                'mtime': r['mtime'], 'sha1': r['sha1'], 'width': r['width'], 'height': r['height'], 'aspect': r['aspect'],
                'phash': r['phash'], 'sharp': r['sharp'], 'clip_lo': r['clip_lo'], 'clip_hi': r['clip_hi'],
                'faces': len(json.loads(r['faces'] or '[]')), 'category': cat,
                'suggestion': r['label'] or r['suggestion'] or r['category'],
                'confidence': 1.0 if r['label'] else (r['confidence'] or 0.0), 'margin': r['margin'] or 0.0,
                'source': 'label' if r['label'] else ('vision' if cat != (r['category'] or UNSURE) else (r['source'] or 'pending')), 'labelled': bool(r['label']),
                'tags': [t_[0] for t_ in json.loads(r['tags'] or '[]')][:5], 'vlm': json.loads(r['vlm']) if r['vlm'] else None,
                'probs': json.loads(r['probs'] or '{}'),
                'taken': t, 'taken_src': tsrc, 'year': t.year if t else None,
                'camera': ' '.join(x for x in (meta.get('make'), meta.get('model')) if x) or None,
                'gps': bool(meta.get('gps')), 'has_exif': bool(meta.get('dto') or meta.get('make')),
                # For the organize workspace (events, places, facets): where, which camera, which lens, what it is.
                'loc': tuple(meta['gps'][:2]) if isinstance(meta.get('gps'), list) and len(meta['gps']) >= 2 else None,
                'make': meta.get('make'), 'model': meta.get('model'), 'lens': meta.get('lens'), 'sw': meta.get('sw'), 'uc': meta.get('uc'),
                'all_tags': [t_[0] for t_ in json.loads(r['tags'] or '[]')],
            }
            self.photos.append(p)
            self.by_id[p['id']] = p
            if r['vec'] is not None:
                vecs.append(np.frombuffer(r['vec'], dtype=np.float16))
        # No image model (space 'none'): no vectors, so no similar stacks and no search by meaning.
        self.V = np.stack(vecs).astype(np.float32) if vecs and len(vecs) == len(self.photos) else None
        self.index = {p['id']: i for i, p in enumerate(self.photos)}
        self.groups = self._without_not_dupes(dupes.duplicate_groups(self.photos, keep_overrides=frozenset(keep)), keep)
        self.extras = {i for g in self.groups for i in g['extras']}
        # A screen capture whose inner crop shows a camera photo of this job (copy_of, jobs.screen_copies): offered in the
        # duplicates as "a screenshot of a photo you have", kept by default (never recycled automatically).
        self.screen_copies = []
        by_sha = {}
        for p in self.photos:
            by_sha.setdefault(p['sha1'], p['id'])
        try:
            rows = db.conn().execute("SELECT sha1, value, conf FROM attrs WHERE key = 'copy_of'").fetchall() if by_sha else []
        except Exception:
            rows = []
        grouped = {i for g in self.groups for i in [g['keep']] + g['extras']}
        for r in rows:
            shot, orig = by_sha.get(r['sha1']), by_sha.get(json.loads(r['value']))
            if shot and orig and shot != orig and shot not in grouped:
                self.screen_copies.append({'keep': orig, 'extras': [shot], 'kind': 'screen_copy', 'cos': r['conf']})
        try:   # burst shots the owner set aside in the question stack (P4)
            aside = {r[0] for r in db.conn().execute('SELECT sha1 FROM set_aside')}
        except Exception:
            aside = set()
        self.set_aside = {p['id'] for p in self.photos if p['sha1'] in aside}
        self.extras |= self.set_aside
        for g in self.groups:
            for i in [g['keep']] + g['extras']:
                self.by_id[i]['dup_group'] = g
        sim_in = [dict(p, vec=self.V[self.index[p['id']]] if self.V is not None else None,
                       taken=p['taken'].timestamp() if p['taken'] else None) for p in self.photos]
        self.stacks = dupes.similar_stacks(sim_in, exclude=frozenset(self.extras))
        from . import photo_dupes
        sha_of = {p['id']: p['sha1'] for p in self.photos}
        kept = []
        for st in self.stacks:
            ms = photo_dupes.split_not_dupes([st['members']], sha_of)
            if ms:
                st = dict(st, members=ms[0], top=st['top'] if st['top'] in ms[0] else ms[0][0])
                kept.append(st)
        self.stacks = kept
        for s in self.stacks:
            for i in s['members']:
                self.by_id[i]['stack'] = s
        for p in self.photos:
            p['assigned'] = DUPLICATES if p['id'] in self.extras else p['category']

    def _without_not_dupes(self, groups, keep_overrides):
        """The owner's "Not a duplicate" (photo_dupes.not_dupes) holds across re-analyses: those photos leave their
        group, and a group of one is no group."""
        from . import photo_dupes
        pairs = photo_dupes.not_dupes()
        if not pairs:
            return groups
        sha_of = {p['id']: p['sha1'] for p in self.photos}
        out = []
        for g in groups:
            ids = [g['keep']] + g['extras']
            left = photo_dupes.split_not_dupes([ids], sha_of, pairs)
            if not left:
                continue
            ids = left[0]
            members = [self.by_id[i] for i in ids]
            forced = [m for m in members if m['id'] in keep_overrides]
            keeper = forced[0] if forced else sorted(members, key=dupes.keep_rank)[0]
            extras = [m for m in sorted(members, key=dupes.keep_rank) if m['id'] != keeper['id']]
            out.append({**g, 'keep': keeper['id'], 'extras': [m['id'] for m in extras], 'bytes': int(sum(m['size'] for m in extras)),
                        'members': len(members), 'kind': 'exact' if len({m['sha1'] for m in members}) == 1 else 'near'})
        out.sort(key=lambda g: -g['bytes'])
        return out

    def vec(self, pid):
        """The photo's image vector (unit, float32), or None without an image model."""
        if self.V is None or pid not in self.index:
            return None
        return self.V[self.index[pid]]

    # ---------------------------------------------------------------- views

    def summary(self):
        cats = MODEL.public_categories()
        counts = {c['key']: 0 for c in cats}
        counts[UNSURE] = 0
        counts[DUPLICATES] = 0
        sizes = dict.fromkeys(counts, 0)
        samples = {k: [] for k in counts}
        for p in sorted(self.photos, key=lambda p: -p['confidence']):
            k = p['assigned'] if p['assigned'] in counts else UNSURE
            counts[k] += 1
            sizes[k] += p['size']
            if len(samples[k]) < 8:
                samples[k].append(self.card(p, small=True))
        folders = []
        for c in cats:
            folders.append({**c, 'count': counts[c['key']], 'bytes': sizes[c['key']], 'samples': samples[c['key']]})
        files = self.files
        photo_keys = classify.PHOTO_KEYS | {c['key'] for c in cats if not c['builtin']}
        n_photos = sum(counts[k] for k in counts if k in photo_keys)
        n_more = sum(counts[k] for k in ('screenshots', 'memes', 'docs') if k in counts)
        free = sum(g['bytes'] for g in self.groups)
        c = self.job['counts']
        return {
            'job': jobs.public(jobs.get_job(self.job_id)),
            'totals': {
                'files': len(files),
                'analysed': len(self.photos),
                'photos': n_photos,
                'more': n_more,
                'unsure': counts[UNSURE],
                'folders': len([f for f in folders if f['count']]),
                'duplicates': len(self.extras),
                'duplicate_groups': len(self.groups),
                'free_bytes': free,
                'stacks': len(self.stacks),
                'stacked': sum(len(s['members']) for s in self.stacks),
                'videos': sum(1 for f in files if f['kind'] == 'video'),
                'sidecars': sum(1 for f in files if f['kind'] == 'sidecar'),
                'junk': (c.get('junk') or 0) + sum(1 for f in files if f['junk']),
                'labelled': sum(1 for p in self.photos if p['labelled']),
            },
            'folders': folders,
            'unsure': {'count': counts[UNSURE], 'bytes': sizes[UNSURE], 'samples': samples[UNSURE]},
            'duplicates': {'count': counts[DUPLICATES], 'bytes': free, 'samples': samples[DUPLICATES]},
            'head': MODEL.head_status(),
            'top_tags': self.top_tags(),
        }

    def top_tags(self, n=24):
        from collections import Counter
        cnt = Counter(t for p in self.photos for t in p['tags'][:3])
        return [{'tag': t, 'count': k} for t, k in cnt.most_common(n)]

    def card(self, p, small=False):
        out = {'id': p['id'], 'sha1': p['sha1'], 'name': p['name'], 'aspect': p['aspect']}
        if small:
            return out
        out.update({
            'path': p['path'], 'size': p['size'], 'width': p['width'], 'height': p['height'],
            'category': p['category'], 'assigned': p['assigned'], 'suggestion': p['suggestion'],
            'confidence': round(p['confidence'], 3), 'margin': round(p['margin'], 3), 'source': p['source'],
            'labelled': p['labelled'], 'tags': p['tags'][:3], 'vlm': p['vlm'],
            'taken': p['taken'].isoformat(sep=' ') if p['taken'] else None, 'taken_src': p['taken_src'],
            'camera': p['camera'], 'faces': p['faces'], 'stack': len(p['stack']['members']) if p.get('stack') else 0,
            'stack_top': (p['stack']['top'] == p['id']) if p.get('stack') else False,
            'dup': ('keep' if p['dup_group']['keep'] == p['id'] else 'extra') if p.get('dup_group') else None,
            'alternatives': sorted(([k, round(v, 3)] for k, v in p['probs'].items()), key=lambda x: -x[1])[:3],
        })
        return out

    def list(self, category=None, offset=0, limit=120, order='confidence'):
        items = self.photos
        if category:
            items = [p for p in items if p['assigned'] == category]
        if order == 'confidence':
            items = sorted(items, key=lambda p: (-p['confidence'], p['path']))
        elif order == 'least':
            items = sorted(items, key=lambda p: (p['confidence'], p['path']))
        else:
            items = sorted(items, key=lambda p: (p['taken'] or dt.datetime.min, p['path']))
        return {'total': len(items), 'items': [self.card(p) for p in items[offset:offset + limit]]}

    def search(self, q, mode='auto', limit=120):
        q = (q or '').strip()
        if not q:
            return {'q': q, 'mode': mode, 'items': []}
        low = q.lower()
        tag_hits = [p for p in self.photos if any(low in t for t in p['tags']) or
                    (p['vlm'] and any(low in t for t in p['vlm'].get('tags', [])))]
        if mode == 'tags' or (mode == 'auto' and len(tag_hits) >= 6 and ' ' not in q):
            items = sorted(tag_hits, key=lambda p: -p['confidence'])[:limit]
            return {'q': q, 'mode': 'tags', 'items': [self.card(p) for p in items], 'total': len(tag_hits)}
        if not len(self.photos) or self.V is None:
            return {'q': q, 'mode': 'meaning', 'items': [], 'total': 0,
                    'note': None if self.V is not None else 'search by meaning needs an image-text model (Settings -> Tools)'}
        v = MODEL.text_vector(q)
        sims = self.V @ v
        order = np.argsort(-sims)[: limit * 2]
        top = float(sims[order[0]])
        floor = max(0.04, top - 0.08)
        picked = [i for i in order if sims[i] >= floor][:limit]
        items = []
        for i in picked:
            c = self.card(self.photos[i])
            c['score'] = round(float(sims[i]), 4)
            items.append(c)
        return {'q': q, 'mode': 'meaning', 'items': items, 'total': len(items)}

    def duplicates(self):
        groups = []
        for g in self.groups:
            ids = [g['keep']] + g['extras']
            groups.append({
                'kind': g['kind'], 'bytes': g['bytes'], 'keep': g['keep'],
                'members': [self._dup_card(self.by_id[i]) for i in ids],
            })
        stacks = [{'top': s['top'], 'members': [self._dup_card(self.by_id[i]) for i in s['members']]} for s in self.stacks]
        return {'groups': groups, 'stacks': stacks, 'free_bytes': sum(g['bytes'] for g in self.groups),
                'exact': sum(1 for g in self.groups if g['kind'] == 'exact'),
                'near': sum(1 for g in self.groups if g['kind'] == 'near')}

    def _dup_card(self, p):
        c = self.card(p)
        c['gps'] = p['gps']
        c['has_exif'] = p['has_exif']
        c['whatsapp'] = paths.is_whatsapp_name(p['name'])
        c['sharp'] = p['sharp']
        return c

    # ---------------------------------------------------------------- plans

    def plan(self, options, commit=False, proposal=False):
        cats = [{'key': c['key'], 'name': c['name']} for c in MODEL.categories]
        keepers = None
        if proposal:
            # The organize workspace: every photo's folder from the proposal (events, structure, duplicates).
            from . import photo_org
            rts, keepers = photo_org.routes(self.job_id)
            photos = {p['id']: {'category': p['category'], 'year': p['year'], 'route': rts.get(p['id'])} for p in self.photos}
            options = {}
        else:
            photos = {p['id']: {'category': p['category'], 'year': p['year'], 'dup_extra': p['id'] in self.extras} for p in self.photos}
            # Events the owner named (P2): their photos go into an album folder inside their category.
            from . import questions
            named = questions.events_named(questions.rules_for('photos', self.job['folder']))
            if any(named.values()):
                for members, _, _ in questions.photo_events(self.photos):
                    name = named.get(questions.event_signature(members))
                    if name:
                        for m in members:
                            photos[m['id']]['event'] = name
        plan_id = 'p' + secrets.token_hex(6)
        stamp = dt.date.today().isoformat()

        def list_dir(d):
            try:
                return os.listdir(paths.to_fs(d))
            except OSError:
                return []

        files = [f for f in self.files if not f['junk']]
        # Every duplicate group declares its keeper: the applier refuses a plan (and skips a bundle at run time)
        # that would leave a group with no copy outside the recycle bin.
        if keepers is None:
            keepers = [{'group': f"g{g['keep']}", 'members': [self.by_id[i]['path'] for i in [g['keep']] + g['extras'] if i in self.by_id]}
                       for g in self.groups]
        p = plan.build_plan(plan_id=plan_id, stamp=stamp, folder=self.job['folder'], files=files, photos=photos,
                            categories=cats, options=options or {}, list_dir=list_dir, roots=config.WRITE_ROOTS, keepers=keepers)
        p['job_id'] = self.job_id
        p['created_at'] = dt.datetime.now().isoformat(timespec='seconds')
        p['stamp'] = stamp
        p['text'] = plan.plan_text(p, fmt_bytes)
        if p['ops']:
            plan.validate_draft(p)
        preview = {k: p[k] for k in ('id', 'folder', 'base', 'options', 'summary', 'text')}
        if commit:
            # The server writes the plan (it is the only writer of plans); the worker keeps a record
            # so it can follow the moves once the plan is applied.
            if not p['ops']:
                raise plan.PlanError('nothing to move: every photo is already in place or left where it is')
            db.conn().execute('INSERT INTO plans (id, job_id, created_at, summary) VALUES (?, ?, ?, ?)',
                              (plan_id, self.job_id, db.now_ms(), json.dumps(p['summary'])))
            preview['saved'] = True
            preview['counts'] = {d['name']: d['files'] for d in p['summary']['destinations']}
            preview['_draft'] = p
        return preview


def data(job_id):
    with _cache_lock:
        d = _cache.get(job_id)
    j = jobs.get_job(job_id)
    if not j:
        raise KeyError(job_id)
    if d is None:
        stale = True
    elif j['status'] in jobs.ACTIVE:
        stale = time.time() - d.built_at > (4 if len(d.photos) < 20000 else 15)
    else:
        stale = job_id in _dirty or d.job['status'] != j['status']
    if stale:
        _dirty.discard(job_id)
        d = JobData(job_id)
        with _cache_lock:
            _cache[job_id] = d
    return d


def assign(job_id, ids, category, source='review'):
    keys = set(MODEL.keys)
    if category is not None and category not in keys:
        raise ValueError('unknown folder')
    d = data(job_id)
    shas = [d.by_id[i]['sha1'] for i in ids if i in d.by_id]
    # The owner moving a photo to another category is a correction against the category (drift, WP-C13b).
    if category is not None and source in ('review', 'owner'):
        from . import drift
        for i in ids:
            p = d.by_id.get(i)
            if p and p.get('category') and p['category'] != category and not p.get('labelled'):
                drift.record(p['sha1'], 'category', p['category'], category, kind='move')
    with db.tx() as w:
        for s in shas:
            if category is None:
                w.execute('DELETE FROM labels WHERE sha1 = ?', (s,))
            else:
                w.execute('INSERT OR REPLACE INTO labels (sha1, category, source, created_at) VALUES (?, ?, ?, ?)',
                          (s, category, source, db.now_ms()))
    jobs.reclassify(job_id, force=False)
    _relabel(shas)
    invalidate(job_id)
    return len(shas)


def _relabel(shas):
    """Labels change a photo's pred immediately."""
    if not shas:
        return
    c = db.conn()
    rows = c.execute(f"""SELECT DISTINCT f.sha1, f.name, f.meta, a.width, a.height, a.faces, a.vec, l.category AS label
                         FROM files f JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ?
                         LEFT JOIN labels l ON l.sha1 = f.sha1 WHERE f.sha1 IN ({','.join('?' * len(shas))})""",
                     [_space(), config.PREP_VERSION, *shas]).fetchall()
    seen = set()
    rows = [r for r in rows if not (r['sha1'] in seen or seen.add(r['sha1']))]
    if not rows:
        return
    V = np.stack([np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32) for r in rows]) \
        if all(r['vec'] is not None for r in rows) else np.zeros((len(rows), 1), np.float32)
    crops = jobs.crops_for([r['sha1'] for r in rows], _space()) if _space() else {}
    items = [{'name': r['name'], 'meta': json.loads(r['meta'] or '{}'), 'width': r['width'], 'height': r['height'],
              'faces': json.loads(r['faces'] or '[]'), 'label': r['label'], 'sha1': r['sha1'], 'crop': crops.get(r['sha1'])} for r in rows]
    jobs.upsert_preds([(r['sha1'], p) for r, p in zip(rows, MODEL.classify(V, items))])


def accept(job_id, ids):
    d = data(job_id)
    by_cat = {}
    for i in ids:
        p = d.by_id.get(i)
        if p and p['suggestion'] in MODEL.keys:
            by_cat.setdefault(p['suggestion'], []).append(i)
    n = 0
    for cat, group in by_cat.items():
        n += assign(job_id, group, cat, source='accept')
    return n


def keep(job_id, file_id):
    d = data(job_id)
    p = d.by_id.get(file_id)
    if not p or not p.get('dup_group'):
        raise ValueError('not in a duplicate group')
    g = p['dup_group']
    ids = [g['keep']] + g['extras']
    with db.tx() as w:
        w.execute(f'DELETE FROM keep_choices WHERE file_id IN ({",".join("?" * len(ids))})', ids)
        w.execute('INSERT INTO keep_choices (file_id, created_at) VALUES (?, ?)', (file_id, db.now_ms()))
    invalidate(job_id)


# ------------------------------------------------------------------ optional vision tags

class Vision:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = {}

    def status(self, job_id):
        return self.state.get(job_id)

    def start(self, job_id):
        with self.lock:
            st = self.state.get(job_id)
            if st and st['state'] in ('running', 'waiting'):
                return st
            d = data(job_id)
            targets = [p for p in d.photos if p['assigned'] == UNSURE and not p['vlm']]
            targets += [d.by_id[s['top']] for s in d.stacks if not d.by_id[s['top']]['vlm']]
            seen = set()
            targets = [p for p in targets if not (p['sha1'] in seen or seen.add(p['sha1']))]
            st = self.state[job_id] = {'state': 'running', 'done': 0, 'total': len(targets), 'note': None, 'errors': 0, 'started': time.time()}
        threading.Thread(target=self._run, args=(job_id, targets), daemon=True).start()
        return st

    def stop(self, job_id):
        st = self.state.get(job_id)
        if st:
            st['state'] = 'stopping'
        return st

    def _run(self, job_id, targets):
        from . import providers
        st = self.state[job_id]
        names = [c['name'] for c in MODEL.categories]
        key_of = {c['name']: c['key'] for c in MODEL.categories}
        i = 0
        while i < len(targets):
            if st['state'] == 'stopping':
                st['state'] = 'stopped'
                return
            busy = providers.busy(config.VLM_MODEL, cap='vlm.chat')
            if busy:
                st['state'] = 'waiting'
                st['note'] = f'Waiting: {busy}'
                time.sleep(60)
                continue
            st['state'] = 'running'
            st['note'] = None
            for p in targets[i:i + 4]:
                try:
                    jpeg = read.preview_jpeg(p['path'], p['kind'], size=768)
                    res = providers.caption(jpeg, names, path=p['path'])
                    res['folder_key'] = key_of.get(res.get('folder'))
                    db.conn().execute('UPDATE preds SET vlm = ? WHERE sha1 = ?', (json.dumps(res), p['sha1']))
                except Exception as e:
                    st['errors'] += 1
                    st['note'] = f'{type(e).__name__}: {e}'[:200]
                st['done'] += 1
            i += 4
            invalidate(job_id)
        st['state'] = 'done'
        invalidate(job_id)


VISION = Vision()
