"""The sampling frame and the read-only agent tools (Claude-first wave 2, WP-C5; CLAUDE-ENGINE.md §2a-b, §3, §4).

- frame(org, folders, local_only)  every item of an organization's folders with its family, stratum (owner folder x year)
                                   and, for images with a vector, its cluster (HDBSCAN on the image embeddings). Units
                                   (git repos, projects, app libraries) are one item each and never entered; protected and
                                   Local only items are counted, never listed. Names-level facts only: nothing is read.
- folder_map(org, …)               the tree to depth 4 with counts, kinds, date spans and units; each folder has a node id
                                   ('n' + 10 hex digits of its path's SHA-1) an agent cites instead of a typed path.
- sample(org, purpose, …)          a stratified batch (schemas/sample.v1.json): medoids and spread members of every stratum
                                   and cluster, by purpose; sensitive items are never members (they are counted). Every
                                   member gets the worker's item id (#id), stable across batches.
- read_item(ref, …)                a snippet card for one item (afs read): the type guess, page count, the part read and
                                   the first ~1.2 KB with every identifier replaced (redact.py), under agent_view.gate():
                                   Samples for personal documents, Deep for sensitive ones (as redacted text), never a
                                   protected or Local only file.
- batch_sheets(batch, level, …)    numbered contact sheets of a batch's images (agent_view.render): grey tiles for
                                   sensitive images, Local only ones left out; the ledger rows that match the files.
- preview(org, …)                  what an agent would receive at Samples (one sheet, one snippet), for the owner's consent
                                   card only: nothing is sent and nothing goes to the ledger.

Nothing here sends anything: the server checks the organization's consent before it asks for content and records every
derivative it hands to an agent in its ledger.
"""
import base64
import hashlib
import json
import os
import random
import re
import secrets
import tempfile
import time

from . import agent_view, db, paths, protect
from .attributes import item as item_mod
from .attributes import sensitivity

FAMILIES = ('image', 'document', 'media', 'code', 'archive', 'software', 'data', 'other')
FRAME_TTL_MS = 30 * 60_000
MAX_ITEMS = 250_000
NAME_DATE = re.compile(r'(?<!\d)((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])(?:[-_.]?(0[1-9]|[12]\d|3[01]))?(?!\d)')
PURPOSE_N = {'profile': {'image': 48, 'document': 30, 'code': 10, 'media': 6, 'archive': 6, 'software': 4, 'data': 4, 'other': 8},
             'label': {'image': 96, 'document': 40}, 'review': {'image': 48, 'document': 25}, 'audit': {'image': 48, 'document': 25}}
SHEET_TILE, SHEET_LAB, SHEET_COLS = 176, 14, 8


class Refused(Exception):
    def __init__(self, why, status=403):
        super().__init__(why)
        self.status = status


def node_id(path):
    return 'n' + hashlib.sha1(path.encode('utf-8', 'surrogateescape')).hexdigest()[:10]


def _date_of(name, mtime_ms):
    m = NAME_DATE.search(name)
    if m:
        return f'{m.group(1)}-{m.group(2)}' + (f'-{m.group(3)}' if m.group(3) else '')
    t = time.localtime(mtime_ms / 1000)
    return f'{t.tm_year:04d}-{t.tm_mon:02d}'


def _rel(path, root):
    return '' if path == root else path[len(root.rstrip('/')) + 1:]


def _owner_folder(rel_dir, depth=2):
    parts = [p for p in rel_dir.split('/') if p]
    return '/'.join(parts[:depth]) or '.'


def walk(folders, local_only=(), cap=MAX_ITEMS):
    """Every item below the folders (units as one item), and what was left out: (items, left_out, units)."""
    from . import units as U
    try:
        from . import integrations
        owned = U.IntegrationUnitSource(integrations.protections())
    except Exception:
        owned = None
    items, found_units = [], []
    left = {'protected': 0, 'local_only': 0, 'app_owned': 0, 'hidden': 0}
    lo = [p.rstrip('/') for p in local_only or ()]
    for root in folders:
        stack = [root]
        while stack and len(items) < cap:
            d = stack.pop()
            if any(paths.is_within(d, x) for x in lo) or sensitivity.path_reasons(d + '/x')[1]:
                left['local_only'] += 1
                continue
            if owned and owned.covering(d):
                left['app_owned'] += 1
                continue
            try:
                entries = list(os.scandir(paths.to_fs(d)))
            except OSError:
                continue
            names = [e.name for e in entries]
            dirs = [e.name for e in entries if e.is_dir(follow_symlinks=False)]
            if d != root:
                u = U.detect_dir(d, names, dirs)
                if u and u.policy == 'app-owned':
                    left['app_owned'] += 1
                    continue
                if u:
                    try:
                        st = os.stat(paths.to_fs(d))
                        mt = int(st.st_mtime * 1000)
                    except OSError:
                        mt = 0
                    det = str(u.source or '').split(':')[-1]
                    fam = 'code' if det in ('git', 'project', 'package') else 'other'
                    items.append({'path': d, 'root': root, 'family': fam, 'size': 0, 'mtime': mt, 'date': _date_of(os.path.basename(d), mt),
                                  'unit': json.dumps({'type': u.type, 'label': str(u.label)[:120]})})
                    found_units.append(d)
                    continue
            for e in entries:
                p = d.rstrip('/') + '/' + e.name
                if e.name.startswith('.'):
                    left['hidden'] += 1
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):
                        if not paths.skip_dir(e.name):
                            stack.append(p)
                        continue
                    if not e.is_file(follow_symlinks=False):
                        continue
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                if paths.content_protected(p):
                    left['protected'] += 1
                    continue
                mt = int(st.st_mtime * 1000)
                items.append({'path': p, 'root': root, 'family': item_mod.family_of(e.name), 'size': st.st_size, 'mtime': mt,
                              'date': _date_of(e.name, mt), 'unit': None})
    return items, left, found_units


def _vectors(paths_):
    """Image vectors (fp16 blobs) for the paths the worker analysed, by path: {path: np.array}, in one embedding space
    (the one most of them have: a library re-embedded into a new space keeps the old vectors too)."""
    import numpy as np
    by_model = {}
    if not paths_:
        return {}
    c = db.conn()
    for i in range(0, len(paths_), 500):
        chunk = paths_[i:i + 500]
        q = ('SELECT f.path, a.model, a.vec FROM files f JOIN analyses a ON a.sha1 = f.sha1 WHERE a.vec IS NOT NULL AND f.path IN (%s)' % ','.join('?' * len(chunk)))
        for r in c.execute(q, chunk):
            if r['vec']:
                by_model.setdefault(r['model'], {}).setdefault(r['path'], np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32))
    # A file the owner moved or reorganised since it was analysed: the same name and size as an analysed copy (the
    # vectors are only for choosing samples, never for a decision).
    found = set().union(*[set(v) for v in by_model.values()]) if by_model else set()
    rest = [p for p in paths_ if p not in found]
    for i in range(0, len(rest), 500):
        chunk = rest[i:i + 500]
        names = {}
        for p in chunk:
            try:
                names.setdefault(os.path.basename(p), []).append((p, os.stat(paths.to_fs(p)).st_size))
            except OSError:
                continue
        if not names:
            continue
        q = ('SELECT f.name, f.size, a.model, a.vec FROM files f JOIN analyses a ON a.sha1 = f.sha1 WHERE a.vec IS NOT NULL AND f.name IN (%s)' % ','.join('?' * len(names)))
        for r in c.execute(q, list(names)):
            for p, size in names.get(r['name'], []):
                if size == r['size'] and r['vec']:
                    by_model.setdefault(r['model'], {}).setdefault(p, np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32))
    return max(by_model.values(), key=len) if by_model else {}


def _clusters(items):
    """HDBSCAN on the image vectors (when there are enough): {path: 'c<k>'} and the medoid path per cluster."""
    imgs = [it['path'] for it in items if it['family'] == 'image']
    vec = _vectors(imgs[:20000])
    if len(vec) < 30:
        return {}, {}
    import numpy as np
    keys = list(vec)
    dim = {len(v) for v in vec.values()}
    if len(dim) != 1:
        return {}, {}
    X = np.stack([vec[k] for k in keys])
    X /= np.linalg.norm(X, axis=1, keepdims=True) + 1e-9
    try:
        from sklearn.cluster import HDBSCAN
        lab = HDBSCAN(min_cluster_size=max(5, len(keys) // 60), metric='euclidean', cluster_selection_method='leaf').fit_predict(X)
    except Exception:
        return {}, {}
    out, medoid = {}, {}
    for k in sorted(set(int(x) for x in lab) - {-1}):
        idx = [i for i, x in enumerate(lab) if x == k]
        cen = X[idx].mean(axis=0)
        best = idx[int(np.argmax(X[idx] @ cen))]
        name = f'c{k + 1}'
        medoid[name] = keys[best]
        for i in idx:
            out[keys[i]] = name
    return out, medoid


def frame(org, folders, local_only=(), refresh=False):
    """The organization's sampling frame (cached for 30 minutes per scope): the summary, and the items in agent_frame_items."""
    scope = json.dumps(sorted(folders))
    c = db.conn()
    r = c.execute('SELECT * FROM agent_frames WHERE org = ?', (org,)).fetchone()
    if r and not refresh and r['scope'] == scope and db.now_ms() - r['created_at'] < FRAME_TTL_MS:
        return json.loads(r['summary'])
    items, left, found_units = walk(folders, local_only)
    cl, medoid = _clusters(items)
    strata = {}
    for it in items:
        rel_dir = os.path.dirname(_rel(it['path'], it['root']))
        it['stratum'] = f"{it['family']}:{_owner_folder(rel_dir)}:{(it['date'] or '')[:4] or '-'}"
        it['cluster'] = cl.get(it['path'])
        s = strata.setdefault(it['stratum'], {'id': it['stratum'], 'family': it['family'], 'folder': _owner_folder(rel_dir), 'year': (it['date'] or '')[:4] or None, 'items': 0})
        s['items'] += 1
    clusters = {}
    for it in items:
        if it['cluster']:
            k = clusters.setdefault(it['cluster'], {'id': it['cluster'], 'family': 'image', 'items': 0, 'span': [it['date'], it['date']], 'folders': {}})
            k['items'] += 1
            k['span'] = [min(k['span'][0], it['date']), max(k['span'][1], it['date'])]
            f = _owner_folder(os.path.dirname(_rel(it['path'], it['root'])))
            k['folders'][f] = k['folders'].get(f, 0) + 1
    for k in clusters.values():
        k['folders'] = sorted(k['folders'].items(), key=lambda x: -x[1])[:3]
        k['medoid_name'] = os.path.basename(medoid.get(k['id'], ''))
    fam = {}
    for it in items:
        fam[it['family']] = fam.get(it['family'], 0) + 1
    years = {}
    for it in items:
        y = (it['date'] or '')[:4]
        if y:
            years[y] = years.get(y, 0) + 1
    summary = {
        'org': org, 'folders': list(folders), 'items': len(items), 'capped': len(items) >= MAX_ITEMS, 'families': fam,
        'years': dict(sorted(years.items())), 'units': len(found_units),
        'strata': sorted(strata.values(), key=lambda s: -s['items'])[:400], 'strata_total': len(strata),
        'clusters': sorted(clusters.values(), key=lambda k: -k['items'])[:200], 'left_out': left, 'created_at': db.now_ms(),
    }
    with db.tx() as w:
        w.execute('DELETE FROM agent_frame_items WHERE org = ?', (org,))
        w.executemany('INSERT INTO agent_frame_items (org, i, path, root, family, size, mtime, date, stratum, cluster, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                      [(org, i, it['path'], it['root'], it['family'], it['size'], it['mtime'], it['date'], it['stratum'], it['cluster'], it['unit']) for i, it in enumerate(items)])
        w.execute('INSERT OR REPLACE INTO agent_frames (org, scope, summary, created_at) VALUES (?, ?, ?, ?)', (org, scope, json.dumps(summary), summary['created_at']))
    return summary


def _frame_items(org, family=None, cluster=None):
    q = 'SELECT * FROM agent_frame_items WHERE org = ?'
    a = [org]
    if family:
        q += ' AND family = ?'
        a.append(family)
    if cluster:
        q += ' AND (cluster = ? OR stratum = ?)'
        a += [cluster, cluster]
    return [dict(r) for r in db.conn().execute(q + ' ORDER BY i', a)]


def folder_map(org, folders, local_only=(), depth=4):
    """The folder map (names-level): nodes to `depth` below each folder, with counts, kinds, date spans and units."""
    frame(org, folders, local_only)
    nodes = {}

    def node(p, root):
        n = nodes.get(p)
        if not n:
            rel = _rel(p, root)
            n = nodes[p] = {'id': node_id(p), 'path': (os.path.basename(root.rstrip('/')) or root) + ('/' + rel if rel else ''), 'depth': rel.count('/') + 1 if rel else 0,
                            'files': 0, 'kinds': {}, 'span': None, 'units': 0, 'sensitive_hint': bool(sensitivity.path_reasons(p + '/x')[0])}
        return n
    for it in _frame_items(org):
        rel_dir = os.path.dirname(_rel(it['path'], it['root']))
        parts = [x for x in rel_dir.split('/') if x]
        chain = [it['root']] + [it['root'].rstrip('/') + '/' + '/'.join(parts[:i + 1]) for i in range(min(depth, len(parts)))]
        for p in chain:
            n = node(p, it['root'])
            n['files'] += 1
            n['kinds'][it['family']] = n['kinds'].get(it['family'], 0) + 1
            if it['date']:
                y = it['date'][:4]
                n['span'] = [min(n['span'][0], y), max(n['span'][1], y)] if n['span'] else [y, y]
            if it['unit']:
                n['units'] += 1
    out = sorted(nodes.values(), key=lambda n: n['path'])
    return {'org': org, 'depth': depth, 'nodes': out[:3000], 'total_nodes': len(out)}


def nodes_exist(org, ids):
    """Which node ids are folders of the organization's frame (the evidence check)."""
    want = set(ids)
    have = set()
    for r in db.conn().execute('SELECT DISTINCT path, root FROM agent_frame_items WHERE org = ?', (org,)):
        p = os.path.dirname(r['path'])
        while True:
            nid = node_id(p)
            if nid in want:
                have.add(nid)
            if p == r['root'] or len(p) <= len(r['root']):
                break
            p = os.path.dirname(p)
        if node_id(r['root']) in want:
            have.add(node_id(r['root']))
        if have == want:
            break
    return sorted(have)


def file_id(path, family, size=0, mtime=0):
    """The worker's id for an item (#id): its files row, made for a document or other file the photo scan never lists."""
    c = db.conn()
    r = c.execute('SELECT id FROM files WHERE path = ?', (path,)).fetchone()
    if r:
        return r['id']
    kind = paths.kind_of(os.path.basename(path)) if family in ('image', 'media') else 'other'
    with db.tx() as w:
        w.execute('INSERT OR IGNORE INTO files (path, dir, name, kind, size, mtime, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                  (path, os.path.dirname(path), os.path.basename(path), kind, int(size or 0), int(mtime or 0), db.now_ms()))
    return c.execute('SELECT id FROM files WHERE path = ?', (path,)).fetchone()['id']


def _spread(rows, k, rng):
    """k members spread over time (sorted by date), deterministic for a seed."""
    if k <= 0:
        return []
    if len(rows) <= k:
        return list(rows)
    rows = sorted(rows, key=lambda r: (r['date'] or '', r['path']))
    step = len(rows) / k
    off = rng.random() * step
    return [rows[min(len(rows) - 1, int(off + i * step))] for i in range(k)]


def _tier_quick(path, local_only):
    why, lo = sensitivity.path_reasons(path)
    if lo or any(paths.is_within(path, x) for x in local_only or ()):
        return 'local_only'
    return 'sensitive' if why else 'personal'


def sample(org, folders, purpose, local_only=(), family=None, cluster=None, n=None, seed=0, task=None):
    """A stratified sample batch (schemas/sample.v1.json) from the organization's frame."""
    if purpose not in PURPOSE_N:
        raise ValueError('purpose is profile, label, review or audit')
    summ = frame(org, folders, local_only)
    rng = random.Random(f'{org}:{purpose}:{family}:{cluster}:{seed}')
    pool = _frame_items(org, family, cluster)
    by_fam = {}
    for r in pool:
        by_fam.setdefault(r['family'], []).append(r)
    want = PURPOSE_N[purpose]
    if family:
        alloc = {family: n or want.get(family, 24)}
    else:
        alloc = {f: min(len(rows), want.get(f, 4)) for f, rows in by_fam.items() if want.get(f, 4)}
        if n:
            tot = sum(alloc.values()) or 1
            alloc = {f: max(1, round(v * n / tot)) for f, v in alloc.items()}
    left = {'protected': summ['left_out'].get('protected', 0), 'sensitive': 0, 'local_only': summ['left_out'].get('local_only', 0)}
    chosen = []
    for fam, k in alloc.items():
        rows = by_fam.get(fam, [])
        groups = {}
        for r in rows:
            groups.setdefault(r['cluster'] or r['stratum'], []).append(r)
        order = sorted(groups.items(), key=lambda g: -len(g[1]))
        # Every stratum or cluster gets one (the biggest first), then the rest by size, spread over time.
        quota = {g: 0 for g, _ in order}
        left_k = k
        for g, _ in order:
            if left_k <= 0:
                break
            quota[g] += 1
            left_k -= 1
        total = sum(len(v) for _, v in order) or 1
        share = left_k
        for g, v in order:
            if left_k <= 0:
                break
            extra = min(len(v) - quota[g], left_k, max(0, round(share * len(v) / total)))
            quota[g] += extra
            left_k -= extra
        while left_k > 0 and any(quota[g] < len(v) for g, v in order):
            for g, v in order:
                if left_k > 0 and quota[g] < len(v):
                    quota[g] += 1
                    left_k -= 1
        picked = 0
        checked = 0
        for g, v in order:
            if not quota[g]:
                continue
            # Spread candidates first, then the rest of the stratum (sensitive ones are skipped); at most 150 content checks.
            first = _spread(v, quota[g] * 3, rng)
            seen = {r['path'] for r in first}
            cands = first + [r for r in v if r['path'] not in seen]
            got = 0
            for r in cands:
                if checked >= 150 and fam == 'document':
                    break
                if got >= quota[g] or picked >= k:
                    break
                t = _tier_quick(r['path'], local_only)
                if t == 'local_only':
                    left['local_only'] += 1
                    continue
                if t == 'sensitive':
                    left['sensitive'] += 1
                    continue
                if fam == 'document' and not r['unit']:
                    checked += 1
                    it = item_mod.Item.for_path(r['path'])
                    tier = sensitivity.of(it, local_only)
                    if tier['tier'] != 'personal' or tier['local_only']:
                        left['sensitive' if tier['tier'] == 'sensitive' else 'protected'] += 1
                        continue
                chosen.append(r)
                got += 1
                picked += 1
    bid = 'b' + secrets.token_hex(5)
    items = []
    for i, r in enumerate(chosen, start=1):
        fid = file_id(r['path'], r['family'], r['size'], r['mtime'])
        sha = None
        row = db.conn().execute('SELECT sha1 FROM files WHERE id = ?', (fid,)).fetchone()
        if row:
            sha = row['sha1']
        unit = json.loads(r['unit']) if r['unit'] else None
        label = None
        if sha:
            p = db.conn().execute('SELECT category FROM preds WHERE sha1 = ?', (sha,)).fetchone()
            label = p['category'] if p else None
        items.append({'n': i, 'id': fid, 'family': r['family'], 'folder': os.path.dirname(_rel(r['path'], r['root'])) or '.', 'name': os.path.basename(r['path']),
                      'size': int(r['size'] or 0), 'date': r['date'], 'stratum': r['stratum'][:80], 'cluster': r['cluster'], 'label': label, 'unit': unit,
                      '_path': r['path'], '_sha1': sha})
    out = {'id': bid, 'org': org, 'purpose': purpose, 'family': family, 'cluster': cluster, 'task': task, 'frame_items': summ['items'],
           'created_at': db.now_ms(), 'items': [{k: v for k, v in it.items() if not k.startswith('_')} for it in items], 'left_out': left}
    with db.tx() as w:
        w.execute('INSERT INTO agent_batches (id, org, purpose, family, cluster, task, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                  (bid, org, purpose, family, cluster, task, json.dumps(out), out['created_at']))
        w.executemany('INSERT INTO agent_batch_items (batch, n, file_id, path, sha1, family) VALUES (?, ?, ?, ?, ?, ?)',
                      [(bid, it['n'], it['id'], it['_path'], it['_sha1'], it['family']) for it in items])
    return out


def batch(bid):
    r = db.conn().execute('SELECT * FROM agent_batches WHERE id = ?', (bid,)).fetchone()
    return json.loads(r['summary']) if r else None


def members(org, ids):
    """Which item ids are members of this organization's batches (the evidence check)."""
    if not ids:
        return []
    q = ('SELECT DISTINCT i.file_id FROM agent_batch_items i JOIN agent_batches b ON b.id = i.batch WHERE b.org = ? AND i.file_id IN (%s)' % ','.join('?' * len(ids)))
    return sorted(r[0] for r in db.conn().execute(q, [org, *ids]))


def _resolve(ref, org=None):
    """(path, file id) for #id, b…#n, a SHA-1 or a path."""
    ref = str(ref).strip()
    c = db.conn()
    m = re.match(r'^(b[0-9a-f]{10})#(\d+)$', ref)
    if m:
        r = c.execute('SELECT i.path, i.file_id, b.org FROM agent_batch_items i JOIN agent_batches b ON b.id = i.batch WHERE i.batch = ? AND i.n = ?',
                      (m.group(1), int(m.group(2)))).fetchone()
        if not r or (org and r['org'] != org):
            raise Refused(f'{ref}: not an item of this organization\'s batches', 404)
        return r['path'], r['file_id']
    m = re.match(r'^#?(\d{1,12})$', ref)
    if m:
        r = c.execute('SELECT path, id FROM files WHERE id = ?', (int(m.group(1)),)).fetchone()
        if not r:
            raise Refused(f'#{m.group(1)}: no such item', 404)
        return r['path'], r['id']
    if re.match(r'^[0-9a-f]{40}$', ref):
        r = c.execute('SELECT path, id FROM files WHERE sha1 = ? ORDER BY seen_at DESC LIMIT 1', (ref,)).fetchone()
        if not r:
            raise Refused('no item with that SHA-1', 404)
        return r['path'], r['id']
    p = paths.normalize(ref)
    r = c.execute('SELECT id FROM files WHERE path = ?', (p,)).fetchone()
    return p, (r['id'] if r else None)


def read_item(ref, level, folders=(), local_only=(), org=None, pages=None, lines=None, chars=agent_view.SNIPPET_CHARS):
    """A snippet card for one item (afs read) at a consent level: {card, id, sha1, derivative, tokens, ...}. Refused (403)
    below Samples, for protected and Local only files, for sensitive ones below Deep, and outside the folders."""
    from . import extractors
    path, fid = _resolve(ref, org)
    if folders and not any(paths.is_within(path, f) for f in folders):
        raise Refused('this item is not in the organization\'s folders')
    if paths.content_protected(path):
        raise Refused('protected: its content is never read')
    if not os.path.isfile(paths.to_fs(path)):
        raise Refused('not a file (a folder or a unit: afs org map shows folders)', 400)
    it = item_mod.Item.for_path(path)
    tier = sensitivity.of(it, local_only)
    ok, why = agent_view.gate(tier, level, 'snippet')
    if not ok:
        raise Refused(f'{why}: no snippet for an agent' if why in ('sensitive', 'protected', 'Local only') else why)
    cap = min(int(chars or agent_view.SNIPPET_CHARS), 2400 if level == 'deep' else agent_view.SNIPPET_CHARS)
    try:
        how, text, info = extractors.extract_range(path, pages=pages, lines=lines, cap=max(cap * 2, 6000))
    except extractors.NeedsTool as e:
        raise Refused(f'its text can\'t be read here (needs {e.tool})', 415)
    if how == 'protected':
        raise Refused('protected: its content is never read')
    if fid is None:
        fid = file_id(path, it.family, it.size or 0, 0)
    card = agent_view.snippet_card(it, text, tier, info, cap)
    return {'id': fid, 'sha1': it.sha1, 'name': os.path.basename(path), 'family': it.family, 'tier': tier['tier'], 'card': card,
            'derivative': 'snippet', 'bytes': len(card.encode()), 'tokens': max(1, len(card) // 4), 'how': how, 'info': info}


def _thumb_image(path, sha1):
    """A small picture of an image for a sheet: the worker's thumbnail, else the file itself downscaled (pixels only)."""
    from PIL import Image, ImageOps
    from . import read
    if sha1:
        fp = read.thumb_path(sha1)
        if os.path.exists(fp):
            with Image.open(fp) as im:
                return im.convert('RGB').copy()
    with Image.open(paths.to_fs(path)) as im:
        im = ImageOps.exif_transpose(im)
        im.thumbnail((SHEET_TILE * 2, SHEET_TILE * 2))
        return im.convert('RGB').copy()


def batch_sheets(bid, level, local_only=(), org=None):
    """Contact sheets of a batch's images at a consent level: {sheets: [{file, jpeg (base64), w, h, first, last}], items:
    [{n (tile), batch_n, id, sensitive}], ledger: [...], left_out, grey}."""
    b = batch(bid)
    if not b or (org and b['org'] != org):
        raise Refused(f'{bid}: not a batch of this organization', 404)
    rows = [dict(r) for r in db.conn().execute("SELECT * FROM agent_batch_items WHERE batch = ? AND family = 'image' ORDER BY n", (bid,))]
    by_n = {it['n']: it for it in b['items']}
    imgs = []
    unreadable = 0
    for r in rows:
        it = item_mod.Item.for_path(r['path'])
        tier = sensitivity.of(it, local_only)
        try:
            pic = _thumb_image(r['path'], it.sha1) if agent_view.gate(tier, level, 'sheet_tile')[0] else None
        except OSError:
            unreadable += 1   # not an image the decoder can read: nothing to show
            continue
        meta = by_n.get(r['n'], {})
        imgs.append({'sha1': it.sha1, 'item': f"#{r['file_id']}", 'tier': tier, 'image': pic, 'caption': (meta.get('date') or '')[:7], '_n': r['n'], '_id': r['file_id']})
    with tempfile.TemporaryDirectory(prefix='afs-sheets-') as d:
        res = agent_view.render(d, level, images=imgs, per_sheet=48, prefix=bid, cols=SHEET_COLS, tile=SHEET_TILE, lab=SHEET_LAB)
        sheets = []
        for k, f in enumerate([x for x in res['files'] if x.endswith('.jpg')]):
            with open(os.path.join(d, f), 'rb') as fh:
                data = fh.read()
            from PIL import Image
            with Image.open(os.path.join(d, f)) as im:
                w, h = im.size
            sheets.append({'file': f, 'jpeg': base64.b64encode(data).decode(), 'w': w, 'h': h})
    shown = [x for x in imgs if agent_view.gate(x['tier'], level, 'sheet_tile')[0] or x['tier'].get('tier') == 'sensitive' and not x['tier'].get('local_only')]
    tiles = []
    for t, x in enumerate(shown, start=1):
        tiles.append({'n': t, 'batch_n': x['_n'], 'id': x['_id'], 'sensitive': x['image'] is None})
    for k, sh in enumerate(sheets):
        sh['first'] = k * 48 + 1
        sh['last'] = min(len(tiles), (k + 1) * 48)
    # The tile -> batch number map, so labels and verdicts by tile resolve to the item that tile showed (wave 3).
    b['tiles'] = {str(t['n']): t['batch_n'] for t in tiles}
    db.conn().execute('UPDATE agent_batches SET summary = ? WHERE id = ?', (json.dumps(b), bid))
    return {'batch': bid, 'sheets': sheets, 'items': tiles, 'ledger': res['ledger'], 'left_out': res['left_out'], 'grey': res['grey'], 'unreadable': unreadable}


def preview(org, folders, local_only=()):
    """What an agent would receive at Samples, for the owner's consent card: one sheet of up to 12 images and one snippet.
    Rendered with the same gates; never written to agent-view, never sent, never in the ledger."""
    frame(org, folders, local_only)
    rng = random.Random(f'{org}:preview')
    out = {'sheet': None, 'snippet': None, 'left_out': {}}
    imgs = [r for r in _frame_items(org, 'image') if _tier_quick(r['path'], local_only) == 'personal']
    picks = _spread(imgs, 12, rng)
    tiles = []
    for r in picks:
        it = item_mod.Item.for_path(r['path'])
        tier = sensitivity.of(it, local_only)
        try:
            tiles.append({'sha1': it.sha1, 'item': None, 'tier': tier, 'image': _thumb_image(r['path'], it.sha1) if agent_view.gate(tier, 'samples', 'sheet_tile')[0] else None,
                          'caption': (r['date'] or '')[:7]})
        except OSError:
            continue
    if tiles:
        with tempfile.TemporaryDirectory(prefix='afs-preview-') as d:
            res = agent_view.render(d, 'samples', images=tiles, per_sheet=12, prefix='preview', cols=6, tile=SHEET_TILE, lab=SHEET_LAB)
            f = next((x for x in res['files'] if x.endswith('.jpg')), None)
            if f:
                with open(os.path.join(d, f), 'rb') as fh:
                    out['sheet'] = base64.b64encode(fh.read()).decode()
            out['left_out']['grey'] = res['grey']
    docs = [r for r in _frame_items(org, 'document') if _tier_quick(r['path'], local_only) == 'personal']
    for r in _spread(docs, 6, rng):
        try:
            out['snippet'] = read_item(r['path'], 'samples', folders, local_only)['card']
            break
        except (Refused, OSError, paths.PathError):
            continue
    return out


def protected_rules_loaded():
    return bool(protect.rules())


# ------------------------------------------------------------------ conversations (wave 4: chat follows the consent levels)

TEXT_EXT = {'pdf', 'doc', 'docx', 'odt', 'rtf', 'pages', 'txt', 'md', 'csv', 'tsv', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'eml', 'epub', 'json', 'xml', 'html', 'htm'}


def describe(refs, local_only=()):
    """What a consent card lists for each item (names only, nothing is read for the agent): {items: [{ref, path, id,
    sha1, name, family, size, tier (personal | sensitive | protected | local_only), can: the kinds an agent could be
    given (text: a redacted snippet; image: a thumbnail)}], unknown: [refs]}. The tier is read on this machine."""
    out, unknown = [], []
    for ref in list(refs)[:96]:
        try:
            path, fid = _resolve(ref)
        except (Refused, paths.PathError, ValueError):
            unknown.append(ref)
            continue
        if not os.path.exists(paths.to_fs(path)):
            unknown.append(ref)
            continue
        name = os.path.basename(path)
        family = item_mod.family_of(name)
        size = None
        try:
            size = os.path.getsize(paths.to_fs(path))
        except OSError:
            pass
        if paths.content_protected(path):
            out.append({'ref': ref, 'path': path, 'id': fid, 'sha1': None, 'name': name, 'family': family, 'size': size, 'tier': 'protected', 'can': []})
            continue
        it = item_mod.Item.for_path(path)
        t = sensitivity.of(it, local_only) if os.path.isfile(paths.to_fs(path)) else {'tier': 'personal', 'local_only': bool(sensitivity.path_reasons(path)[1])}
        tier = 'local_only' if t.get('local_only') else t['tier']
        can = []
        if os.path.isfile(paths.to_fs(path)):
            if family == 'image':
                can.append('image')
                if db.conn().execute("SELECT 1 FROM attrs WHERE sha1 = ? AND key = 'ocr_text' LIMIT 1", (it.sha1 or '',)).fetchone():
                    can.append('text')
            elif family == 'media':
                from . import read
                if it.sha1 and os.path.exists(read.thumb_path(it.sha1)):
                    can.append('image')
            elif family in ('document', 'code', 'data') or paths.ext_of(name) in TEXT_EXT:
                can.append('text')
        if fid is None and it.sha1:
            r = db.conn().execute('SELECT id FROM files WHERE sha1 = ? ORDER BY seen_at DESC LIMIT 1', (it.sha1,)).fetchone()
            fid = r['id'] if r else None
        if fid is None and os.path.isfile(paths.to_fs(path)):
            fid = file_id(path, family, size or 0, 0)   # an id to cite it by (#id), as afs read gives one
        out.append({'ref': ref, 'path': path, 'id': fid, 'sha1': it.sha1, 'name': name, 'family': family, 'size': size, 'tier': tier, 'can': can})
    return {'items': out, 'unknown': unknown}


def items_sheets(items, level, local_only=(), prefix='sheet'):
    """Contact sheets of given images (a conversation's granted items; the server checked the grant): like batch_sheets,
    tiles numbered in the order given, grey tiles for sensitive ones, Local only ones left out."""
    imgs, unreadable, skipped = [], 0, []
    for k, x in enumerate(items, start=1):
        p = x.get('path')
        if not p or item_mod.family_of(p) not in ('image', 'media'):
            skipped.append({'path': p, 'why': 'not an image'})
            continue
        if paths.content_protected(p):
            skipped.append({'path': p, 'why': 'protected'})
            continue
        it = item_mod.Item.for_path(p)
        tier = sensitivity.of(it, local_only)
        try:
            pic = _thumb_image(p, it.sha1) if agent_view.gate(tier, level, 'sheet_tile')[0] else None
        except OSError:
            unreadable += 1
            continue
        fid = x.get('id') or it.file_id
        imgs.append({'sha1': it.sha1, 'item': f'#{fid}' if fid else None, 'tier': tier, 'image': pic, 'caption': '', '_id': fid, '_path': p})
    safe = re.sub(r'[^A-Za-z0-9_-]', '', str(prefix))[:24] or 'sheet'
    with tempfile.TemporaryDirectory(prefix='afs-sheets-') as d:
        res = agent_view.render(d, level, images=imgs, per_sheet=48, prefix=safe, cols=SHEET_COLS, tile=SHEET_TILE, lab=SHEET_LAB)
        sheets = []
        for f in [x for x in res['files'] if x.endswith('.jpg')]:
            with open(os.path.join(d, f), 'rb') as fh:
                data = fh.read()
            from PIL import Image
            with Image.open(os.path.join(d, f)) as im:
                w, h = im.size
            sheets.append({'file': f, 'jpeg': base64.b64encode(data).decode(), 'w': w, 'h': h})
    shown = [x for x in imgs if agent_view.gate(x['tier'], level, 'sheet_tile')[0] or x['tier'].get('tier') == 'sensitive' and not x['tier'].get('local_only')]
    tiles = [{'n': t, 'id': x['_id'], 'name': os.path.basename(x['_path']), 'sensitive': x['image'] is None} for t, x in enumerate(shown, start=1)]
    for k, sh in enumerate(sheets):
        sh['first'] = k * 48 + 1
        sh['last'] = min(len(tiles), (k + 1) * 48)
    return {'sheets': sheets, 'items': tiles, 'ledger': res['ledger'], 'left_out': res['left_out'], 'grey': res['grey'], 'unreadable': unreadable, 'skipped': skipped}


def items_sample(folders, family=None, n=24, local_only=(), seed=0):
    """A spread of a conversation's items (names only: ids, names, sizes, dates), over its folders or the files it is
    about; protected, Local only and sensitive-by-name items are never members (counted)."""
    rng = random.Random(f'{",".join(folders)}:{family}:{seed}')
    dirs = [f for f in folders if os.path.isdir(paths.to_fs(f))]
    files = [f for f in folders if os.path.isfile(paths.to_fs(f))]
    rows, left, _ = walk(dirs, local_only, cap=50_000) if dirs else ([], {'protected': 0, 'local_only': 0, 'app_owned': 0, 'hidden': 0}, [])
    for f in files:
        if paths.content_protected(f):
            left['protected'] += 1
            continue
        st = os.stat(paths.to_fs(f))
        rows.append({'path': f, 'root': os.path.dirname(f), 'family': item_mod.family_of(f), 'size': st.st_size, 'mtime': int(st.st_mtime * 1000),
                     'date': _date_of(os.path.basename(f), int(st.st_mtime * 1000)), 'unit': None})
    if family:
        rows = [r for r in rows if r['family'] == family]
    left['sensitive'] = 0
    pool = []
    for r in rows:
        t = _tier_quick(r['path'], local_only)
        if t == 'local_only':
            left['local_only'] += 1
        elif t == 'sensitive':
            left['sensitive'] += 1
        else:
            pool.append(r)
    pool.sort(key=lambda r: (r['date'] or '', r['path']))
    # Spread candidates first; a document is a member only when what it says is not sensitive (read here, as sample()
    # does; at most 150 content checks).
    cands = _spread(pool, min(len(pool), n * 3), rng) if pool else []
    seen = {r['path'] for r in cands}
    cands += [r for r in pool if r['path'] not in seen]
    chosen, checked = [], 0
    for r in cands:
        if len(chosen) >= n:
            break
        if r['family'] == 'document' and not r['unit']:
            if checked >= 150:
                continue
            checked += 1
            tier = sensitivity.of(item_mod.Item.for_path(r['path']), local_only)
            if tier['tier'] != 'personal' or tier['local_only']:
                left['sensitive' if tier['tier'] == 'sensitive' else 'protected'] += 1
                continue
        chosen.append(r)
    chosen.sort(key=lambda r: (r['date'] or '', r['path']))
    items = []
    for i, r in enumerate(chosen, start=1):
        fid = file_id(r['path'], r['family'], r['size'], r['mtime'])
        items.append({'n': i, 'id': fid, 'family': r['family'], 'name': os.path.basename(r['path']), 'folder': os.path.dirname(r['path']),
                      'size': int(r['size'] or 0), 'date': r['date'], 'unit': json.loads(r['unit']) if r['unit'] else None})
    return {'items': items, 'of': len(pool), 'left_out': left}


# ------------------------------------------------------------------ what was left in place, and what was never looked at

def left(org, folders, local_only=(), cap=200):
    """For the owner (Done and the Claude card; WP-C14b): what stays where it is and why (units kept whole, other apps'
    folders, protected files, Local only folders) and what Claude never looked at because it is sensitive (names only:
    the items read as sensitive here, by their path or what the worker already read, never computed for this list)."""
    from .attributes import best
    summ = frame(org, folders, local_only)
    lo = summ.get('left_out') or {}
    rows = _frame_items(org)
    units = [{'name': os.path.basename(r['path']), 'path': r['path'], 'kind': (json.loads(r['unit']) or {}).get('type') if r['unit'] else None}
             for r in rows if r['unit']][:cap]
    sens, n_sens = [], 0
    for r in rows:
        if r['unit']:
            continue
        why, lo_ = sensitivity.path_reasons(r['path'])
        tier = 'sensitive' if why else None
        if not tier:
            f = db.conn().execute('SELECT sha1 FROM files WHERE path = ?', (r['path'],)).fetchone()
            b = best(f['sha1'], 'sensitivity') if f and f['sha1'] else None
            v = (b or {}).get('value') or {}
            if v.get('tier') == 'sensitive':
                tier, why = 'sensitive', v.get('why') or []
        if tier:
            n_sens += 1
            if len(sens) < cap:
                sens.append({'name': os.path.basename(r['path']), 'folder': os.path.dirname(_rel(r['path'], r['root'])) or '.', 'why': (why or ['sensitive'])[0]})
    return {'units': units, 'n_units': summ.get('units', len(units)), 'protected': lo.get('protected', 0), 'local_only': lo.get('local_only', 0),
            'app_owned': lo.get('app_owned', 0), 'sensitive': sens, 'n_sensitive': n_sens}
