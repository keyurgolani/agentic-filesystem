"""Corrections and drift (Claude-first wave 4, WP-C13b; CLAUDE-ENGINE.md §7.4, EVAL.md §4).

Every time the owner corrects what a facet decided (a label that differs from the reading, a photo moved to another
category, a file sent elsewhere in Refine), it is a correction against that facet. Per organization: corrections per 100
items, by facet. Across organizations: a facet whose correction rate is over 5 % over the last two organizations is
demoted: what it would place at auto is placed at assume (listed under "What I'm assuming") or reviewed, until the rate
holds again. The owner's corrections are labels by SHA-1 too, so the set of owner-verified items grows (the heads are
checked on it before they replace an older one: attributes/heads.py).
"""
import json

from . import db, paths

THRESHOLD = 0.05
WINDOW = 2


def record(sha1, facet, old, new, kind='label', org=None):
    if not sha1 or old == new:
        return
    db.conn().execute('INSERT INTO corrections (org, sha1, facet, source, old, new, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                      (org, sha1, facet, 'owner', None if old is None else str(old)[:80], None if new is None else str(new)[:80], kind, db.now_ms()))


def _items_in(folders):
    """{sha1} of the worker's files below the folders."""
    out = set()
    for f in folders:
        like = f.rstrip('/') + '/%'
        for r in db.conn().execute('SELECT sha1 FROM files WHERE (path = ? OR path LIKE ?) AND sha1 IS NOT NULL', (f, like)):
            out.add(r['sha1'])
    return out


def org_stats(folders, org=None, since=0):
    """{items, corrections, per_100, by_facet: {facet: {n, per_100}}} for one organization's folders."""
    shas = _items_in(folders)
    rows = [dict(r) for r in db.conn().execute('SELECT sha1, facet, org FROM corrections WHERE created_at >= ?', (since,))]
    mine = [r for r in rows if r['org'] == org or r['sha1'] in shas] if org else [r for r in rows if r['sha1'] in shas]
    by = {}
    for r in mine:
        by[r['facet']] = by.get(r['facet'], 0) + 1
    n = max(1, len(shas))
    return {'items': len(shas), 'corrections': len(mine), 'per_100': round(100 * len(mine) / n, 2),
            'by_facet': {k: {'n': v, 'per_100': round(100 * v / n, 2)} for k, v in sorted(by.items(), key=lambda kv: -kv[1])}}


def update(orgs):
    """orgs: the most recent organizations first, [{id, folders}]. Demotes a facet whose correction rate over the last
    WINDOW of them is above THRESHOLD; lifts the demotion when it is back under. Returns the state."""
    recent = orgs[:WINDOW]
    tot, by = 0, {}
    for o in recent:
        s = org_stats(o.get('folders') or [], o.get('id'))
        tot += s['items']
        for f, v in s['by_facet'].items():
            by[f] = by.get(f, 0) + v['n']
    out = {}
    with db.tx() as w:
        for f, n in by.items():
            rate = n / max(1, tot)
            dem = len(recent) >= WINDOW and rate > THRESHOLD
            out[f] = {'rate': round(rate, 4), 'orgs': len(recent), 'demoted': dem}
            w.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', (f'drift:{f}', json.dumps({**out[f], 'at': db.now_ms()})))
        for r in w.execute("SELECT key FROM meta WHERE key LIKE 'drift:%'").fetchall():
            f = r['key'][len('drift:'):]
            if f not in by:
                w.execute('DELETE FROM meta WHERE key = ?', (r['key'],))
    _cache['at'] = 0
    return out


_cache = {'at': 0, 'v': {}}


def demoted(facet):
    """Whether a facet is demoted now (read every few seconds at most: band_of calls it per item)."""
    import time
    if time.time() - _cache['at'] > 5:
        _cache['v'] = {k: bool(v.get('demoted')) for k, v in state().items()}
        _cache['at'] = time.time()
    return _cache['v'].get(facet, False)


def state():
    out = {}
    for r in db.conn().execute("SELECT key, value FROM meta WHERE key LIKE 'drift:%'"):
        try:
            out[r['key'][len('drift:'):]] = json.loads(r['value'])
        except ValueError:
            continue
    return out
