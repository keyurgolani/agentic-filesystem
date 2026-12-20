"""The Photos lens of an organization (redesign wave 2): the proposal as a folder tree, events first.

    proposal(job)        the After tree (and Before), totals, events, assumptions, the structure in use
    understanding(job)   the Understand page: steps with done of total, the live strip, findings, offers
    event_detail(job, e) an event's content groups, facts and "why one event"
    routes(job)          {photo id: folder segments | 'recycle' | None} for the plan (plan.build_plan)

Everything the owner decides is a rule for this library (questions.rules, organizer photos, scope folder): event
names and edits, the structure (levels and options), the assumptions they changed, the Clarify answers. The analysed
data (board.JobData) stays cached; a decision only recomputes the proposal, which takes milliseconds.
"""
import datetime as dt
import json
import traceback
import re
import os
import threading
import time
from collections import Counter, defaultdict

from . import board, config, db, events as E, geo, jobs, paths, photo_dupes, photo_structure as S, questions
from .classify import NOT_MOMENTS, OTHER, UNSURE, rule_for
from .model import MODEL

_lock = threading.RLock()
_cache = {}            # job id -> (key, proposal)
_ev_cache = {}         # job id -> (JobData, detection, places, home)
CONTENT_THRESHOLD = 60
TOP_LEVEL = {'screenshots': 'Screenshots', 'memes': 'Forwards & memes', 'docs': 'Receipts & documents'}
ASSUME = {
    'content_threshold': {'default': CONTENT_THRESHOLD, 'options': [(0, 'Always'), (30, 'Over 30 photos'), (60, 'Over 60 photos'), (100, 'Over 100 photos'), (-1, 'Never')]},
    'dupes': {'default': 'recycle', 'options': [('recycle', 'To the Recycle Bin'), ('folder', 'Into a Duplicates folder'), ('leave', 'Leave them')]},
    'unsure': {'default': 'other', 'options': [('other', 'Into Other'), ('stay', 'Leave them where they are')]},
    'name_format': {'default': 'place_month', 'options': [('place_month', 'Lake Tahoe · Jul 2024'), ('date_first', '2024-07 Lake Tahoe')]},
    'small_to_other': {'default': 10, 'options': [(10, 'Groups under 10 go to Other'), (0, 'Keep small groups')]},
    'max_folder': {'default': 500, 'options': [(500, 'Split folders over 500 by date'), (0, 'Never split')]},
}


def invalidate(job_id=None):
    with _lock:
        if job_id is None:
            _cache.clear()
            _ev_cache.clear()
        else:
            _cache.pop(job_id, None)


# ------------------------------------------------------------------ settings (rules for this library)

def rules(folder):
    return questions.rules_for('photos', folder)


def rules_version():
    r = db.conn().execute("SELECT count(*), coalesce(max(id), 0), coalesce(max(created_at), 0) FROM rules WHERE organizer IN ('photos', '*')").fetchone()
    n = db.conn().execute('SELECT count(*), coalesce(max(created_at), 0) FROM event_names').fetchone()
    return tuple(r) + tuple(n)


def settings(folder, rs=None):
    """{structure: {levels, options, scheme}, assume: {key: value}, choices: {screenshots, shoots}} from the rules."""
    rs = rules(folder) if rs is None else rs
    st = questions.decide(rs, 'structure')
    out = {'structure': st['value'] if st else None, 'assume': {}, 'choices': {}}
    for k in ASSUME:
        r = questions.decide(rs, f'assume:{k}')
        out['assume'][k] = r['value'] if r else ASSUME[k]['default']
    for k in ('screenshots', 'shoots', 'screen_photos'):
        r = questions.decide(rs, f'choice:{k}')
        out['choices'][k] = r['value'] if r else None
    # Destinations decided photo by photo or folder by folder (Claude's revisions: photo_revise), oldest first, for this
    # folder only (a parent folder's organization never reaches in).
    out['routes'] = sorted((r for r in rs if r['key'] in ROUTE_KEYS and paths.fold(r['folder'] or '') == paths.fold(folder)),
                           key=lambda r: (r['created_at'], r['id']))
    return out


ROUTE_KEYS = ('route', 'folder_edit')


def _ids_of(recs):
    by_path = {paths.fold(r['path']): r['id'] for r in recs}
    by_sha = {}
    for r in recs:
        by_sha.setdefault(r['sha1'], []).append(r['id'])

    def ids_of(matcher):
        out = []
        files = matcher.get('files') or []
        shas = matcher.get('members') or []
        for i, sha in enumerate(shas):
            pid = by_path.get(paths.fold(files[i])) if i < len(files) and files[i] else None
            out += [pid] if pid is not None else by_sha.get(sha, [])
        return out
    return ids_of


def apply_routes(out, edits, by_id, ids_of):
    """Claude's destinations on top of the structure, oldest first: a folder renamed or merged into another (every photo
    under it follows), photos moved into a folder (an existing one keeps its place in the tree), left where they are or
    recycled. `out` is {id: segments | 'recycle' | None}; segments are (name, kind, extra) tuples. `ids_of(matcher)` gives the
    photos a rule names (by path, so two exact copies stay apart; by SHA-1 when the path is gone)."""
    def names(seg):
        return [paths.fold(s) for s, _, _ in seg]

    def existing(path):
        """The segments of a folder the routes already hold (its kinds and event), else new folders."""
        want = [paths.fold(x) for x in path]
        for seg in out.values():
            if isinstance(seg, tuple) and len(seg) >= len(want) and names(seg[:len(want)]) == want:
                return tuple(seg[:len(want)])
        return tuple((x, 'folder', None) for x in path)

    for r in edits:
        v = r['value'] or {}
        if r['key'] == 'folder_edit':
            src = [paths.fold(x) for x in r['matcher'].get('path') or []]
            if not src:
                continue
            if v.get('kind') == 'rename' and v.get('to'):
                for pid, seg in list(out.items()):
                    if isinstance(seg, tuple) and len(seg) >= len(src) and names(seg[:len(src)]) == src:
                        last = seg[len(src) - 1]
                        out[pid] = seg[:len(src) - 1] + ((v['to'], last[1], last[2]),) + seg[len(src):]
            elif v.get('kind') == 'merge' and v.get('into'):
                into = existing(v['into'])
                for pid, seg in list(out.items()):
                    if isinstance(seg, tuple) and len(seg) >= len(src) and names(seg[:len(src)]) == src:
                        out[pid] = into + seg[len(src):]
        elif r['key'] == 'route':
            to = v.get('to')
            dest = 'recycle' if to == 'recycle' else None if to == 'stay' else existing(to) if isinstance(to, list) and to else False
            if dest is False:
                continue
            for pid in ids_of(r['matcher']):
                if pid in by_id:
                    out[pid] = dest
    return out


def set_assumption(folder, key, value):
    if key not in ASSUME:
        raise ValueError(f'unknown assumption {key}')
    if value not in [v for v, _ in ASSUME[key]['options']]:
        raise ValueError('pick one of the options')
    label = dict(ASSUME[key]['options'])[value]
    questions.add_rule('photos', 'folder', folder, f'assume:{key}', value, f'Photos in `{questions._short(folder)}`: {label}')


def set_structure(folder, levels, options=None, scheme=None, save_as=None):
    S.check_levels(levels)
    opts = {k: v for k, v in (options or {}).items() if k in ('name_format', 'small_to_other', 'max_folder', 'shoots')}
    value = {'levels': levels, 'options': opts, 'scheme': scheme}
    text = f'Photos in `{questions._short(folder)}` are filed ' + ' → '.join(_level_word(L) for L in levels)
    questions.add_rule('photos', 'folder', folder, 'structure', value, text)
    if save_as:
        name = str(save_as).strip()[:60]
        questions.add_rule('photos', 'global', None, 'scheme', value, f'Saved structure “{name}”: ' + ' → '.join(_level_word(L) for L in levels),
                           matcher={'name': name})


def _level_word(L):
    f = L['facet']
    if f == 'event':
        return 'Event, otherwise “' + (L.get('otherwise') or 'Everyday') + '”'
    if f == 'year':
        return {'year_month': 'Year and month', 'season': 'Season', 'month_name': 'Month'}.get(L.get('granularity'), 'Year')
    return {'month': 'Month', 'content': 'What’s in them', 'place': 'Place', 'camera': 'Camera', 'source': 'Source',
            'people': 'People', 'type': 'Kind of event', 'fixed': L.get('name') or 'Folder'}[f]


# ------------------------------------------------------------------ records and events

def _source(p):
    n = p['name'].lower()
    if p['category'] == 'screenshots':
        return 'screenshot'
    if paths.looks_like_screenshot_name(p['name']):
        # A screen capture of something else (a family photo, a forward, a document: the screen check) is a picture
        # saved from elsewhere, never back in Screenshots by its name.
        return 'download'
    if paths.is_whatsapp_name(p['name']) or 'signal-' in n or 'telegram' in n:
        return 'chat'
    if p.get('sw') and any(w in (p['sw'] or '').lower() for w in ('lightroom', 'photoshop', 'snapseed', 'darktable', 'capture one')):
        return 'edited'
    if not p.get('make') and not p.get('has_exif'):
        return 'download'
    return 'camera'


def _place_key():
    """What place names come from now: a newly installed city list or another choice names places at once."""
    from . import providers
    return (geo.installed(), providers.REGISTRY.pin('geo.reverse'))


def _layer(d):
    """Events (before edits), places and home for one JobData, computed once per JobData."""
    from . import providers
    gk = _place_key()
    with _lock:
        c = _ev_cache.get(d.job_id)
        if c and c[0] is d and c[-1] == gk:
            return c[1:-1]
    ins = []
    for p in d.photos:
        ins.append({'id': p['id'], 'sha1': p['sha1'], 'taken': p['taken'], 'taken_src': p['taken_src'], 'gps': p.get('loc'),
                    'faces': p['faces'], 'vec': d.vec(p['id']), 'category': p['category'] if p['category'] != UNSURE else (p['suggestion'] or UNSURE),
                    'tags': p.get('all_tags') or p.get('tags') or [], 'people': None})
    close = []
    det = E.detect(ins, decisions=close)
    det['close_calls'] = close
    places = _places(d, det)
    # Home is named on this machine only: its point never goes to a place-name service.
    home_place = providers.place_name(*det['home']) if det['home'] else None
    by_id = {i['id']: i for i in ins}
    with _lock:
        _ev_cache[d.job_id] = (d, det, places, home_place, by_id, gk)
    return det, places, home_place, by_id


HOME_KM = 2.0


def _places(d, det):
    """{sha1: place} for the located photos (GeoNames when installed, or the place-name service the admin chose) and,
    from the cache, Immich's cities and earlier answers. A service gets a rounded point only for a photo the gate clears
    by name, never one taken near home; what it answers is kept with the photo (unless the service's terms say not to)."""
    from . import providers
    out = geo.cached([p['sha1'] for p in d.photos])
    if not geo.installed() and providers.REGISTRY.resolve('geo.reverse') is None:
        return out
    keep = []
    for p in d.photos:
        if p.get('loc') and p['sha1'] not in out:
            near_home = bool(det.get('home')) and geo.haversine_km(p['loc'], det['home']) < HOME_KM
            try:
                pl = providers.place_name(*p['loc'], items=None if near_home else [p['path']])
            except Exception:
                pl = None
            if pl:
                stored = pl.get('keep', True)
                pl = {k: v for k, v in pl.items() if k != 'keep'}
                out[p['sha1']] = pl
                if stored and pl.get('source') not in (None, 'geonames'):
                    keep.append((p['sha1'], pl, pl['source']))
    if keep:
        geo.remember(keep)
    return out


def fill_immich_places(job_id):
    """While finishing: Immich's city for a few photos of each event that has no place yet (when Immich is on)."""
    d = board.data(job_id)
    det, places, _, _ = _layer(d)
    for e in det['events']:
        if any(places.get(s) for s in e['sha1s']):
            continue
        got = geo.immich_places(e['sha1s'][:: max(1, len(e['sha1s']) // 6)][:6])
        places.update(got)


def _edits(rs):
    """The owner's event edits, oldest first, in events.apply_edits' shape."""
    out = []
    for r in sorted((r for r in rs if r['key'] == 'event_edit'), key=lambda r: (r['created_at'], r['id'])):
        v = r['value'] or {}
        out.append({**v, 'members': r['matcher'].get('members') or []})
    # An old P2 answer "Not one event" is a "not an event" edit.
    for r in rs:
        if r['key'] == 'event' and (r['value'] or {}).get('name') is None and r['matcher'].get('members'):
            out.append({'kind': 'not', 'members': r['matcher']['members']})
    return out


def _names(rs):
    """[(members or None, signature, name)] from the owner's names (P2 answers and renames). A name given before
    wave 2 (the 12-hour-gap events) has no member list: its question's sample photos stand in, so the event that
    holds most of them keeps the name."""
    out = []
    for r in rs:
        if r['key'] == 'event' and (r['value'] or {}).get('name'):
            members = r['matcher'].get('members')
            if not members and r.get('question_id'):
                q = questions.get(r['question_id'])
                members = [a['sha1'] for a in (q or {}).get('about') or [] if a.get('sha1')] or None
            out.append((members, r['matcher'].get('event'), r['value']['name']))
    return out


def events_for(d, rs=None, fmt=None):
    """The events of a job after the owner's edits, each with its name, place and folder name."""
    det, places, home_place, by_id = _layer(d)
    rs = rules(d.job['folder']) if rs is None else rs
    sha_to_id = {p['sha1']: p['id'] for p in d.photos}
    res = E.apply_edits(det, _edits(rs), by_id, sha_to_id)
    fmt = fmt or settings(d.job['folder'], rs)['assume']['name_format']
    named = _names(rs)
    llm = _llm_names([e['sig'] for e in res['events']])
    for e in res['events']:
        e['place'] = E.place_of(e, places)
        title, conf, pattern = E.name_for(e, e['place'])
        custom = None
        for members, sig, name in named:
            if sig == e['sig'] or (members and E._overlap(e['sha1s'], members) >= 0.6):
                custom = name
        e['name_source'] = 'you' if custom else pattern
        if custom:
            e['title'], e['confidence'] = custom, 1.0
        elif e['sig'] in llm and llm[e['sig']][1] >= conf and _nameable(e):
            e['title'], e['confidence'], e['name_source'] = llm[e['sig']][0], llm[e['sig']][1], 'llm'
        else:
            e['title'], e['confidence'] = title, conf
        e['folder'] = paths_safe(E.full_name(e, e['title'], fmt, custom=bool(custom)))
        e['display'] = E.full_name(e, e['title'], 'place_month', custom=bool(custom))
    # Two events with the same name (two Lake Tahoe trips in July) get their dates, so each keeps its own folder.
    seen = Counter(paths.fold(e['folder']) for e in res['events'])
    for e in res['events']:
        if seen[paths.fold(e['folder'])] > 1 and e['name_source'] != 'you':
            when = E.dates_label(e['start'], e['end'])
            title = e['title'] or ''
            e['folder'] = paths_safe(f'{e["start"]:%Y-%m-%d} {title}'.strip() if fmt == 'date_first' else (f'{title} · {when}' if title else e['folder']))
            e['display'] = f'{title} · {when}' if title else e['display']
    res['places'] = places
    res['home_place'] = home_place
    return res


def _nameable(e):
    """Enough facts for the local model to name an event: a place away from home, an occasion, or named people."""
    return bool((e.get('place') and (e.get('away_km') or 0) > 50) or e.get('occasion') or e.get('people'))


def paths_safe(name):
    from .plan import safe_folder_name
    return safe_folder_name(name)


def _llm_names(sigs):
    if not sigs:
        return {}
    out = {}
    c = db.conn()
    for i in range(0, len(sigs), 500):
        chunk = sigs[i:i + 500]
        for r in c.execute(f'SELECT sig, name, confidence FROM event_names WHERE sig IN ({",".join("?" * len(chunk))}) ORDER BY created_at', chunk):
            out[r[0]] = (r[1], r[2])
    return out


def name_with_llm(job_id, budget_s=45.0, limit=30):
    """While finishing: the local model polishes the names it can (facts only; rejected when it invents a place). Skips
    when no text model is set up or the GPU is busy with a large model. Returns {named, skipped, waiting}."""
    from . import providers
    model = getattr(config, 'SUMMARY_MODEL', None)
    if not model or not providers.chat_ready('llm.chat'):
        return {'named': 0, 'skipped': 'no text model'}
    busy = providers.busy(model)
    if busy:
        return {'named': 0, 'waiting': busy}
    d = board.data(job_id)
    res = events_for(d)
    have = _llm_names([e['sig'] for e in res['events']])
    t0 = time.time()
    n = 0
    for e in sorted(res['events'], key=lambda e: -len(e['ids']))[:limit]:
        if e['sig'] in have or e['name_source'] == 'you' or e['confidence'] >= 0.85:
            continue
        # Too few facts (no place away from home, no occasion, nobody named): the model would only guess from
        # tags ("Abstract and Bokeh"); the dates stay the name and Clarify asks.
        if not _nameable(e):
            continue
        if time.time() - t0 > budget_s:
            break
        tags = Counter(t for i in e['ids'] for t in (d.by_id[i].get('tags') or [])[:3]).most_common(8)
        f = E.facts(e, e['place'], [t for t, _ in tags])
        items = [d.by_id[i]['path'] for i in e['ids'] if i in d.by_id]
        got = E.llm_title(f, lambda *a, _items=items, **k: providers.complete(*a, items=_items, **k), model)
        if got:
            db.conn().execute('INSERT OR REPLACE INTO event_names (sig, facts, name, confidence, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                              (e['sig'], E.facts_key(f), got[0], got[1], 'llm', db.now_ms()))
            n += 1
    invalidate(job_id)
    return {'named': n}


def records(d, res, cfg, dec):
    """One record per analysed photo for the structure layer: where it is, what it is, its event and place."""
    names = {c['key']: c['name'] for c in MODEL.categories}
    ev_of = {i: e for e in res['events'] for i in e['ids']}
    home = res.get('home')
    recs = []
    unsure_to = cfg['assume']['unsure']
    base = d.job['folder'].rstrip('/')
    for p in d.photos:
        cat = p['category']
        if cat == UNSURE:
            cat = OTHER if unsure_to == 'other' else UNSURE
        pl = res['places'].get(p['sha1'])
        rel = p['dir'][len(base) + 1:] if p['dir'].startswith(base + '/') else ''
        recs.append({
            'id': p['id'], 'sha1': p['sha1'], 'size': p['size'], 'path': p['path'], 'dir': p['dir'], 'dir_rel': rel, 'name': p['name'],
            'taken': p['taken'] if p['taken_src'] != 'mtime' else None, 'taken_any': p['taken'], 'taken_src': p['taken_src'],
            'category': cat, 'cat_name': names.get(cat, 'Other' if cat == OTHER else 'Unsure'), 'event': ev_of.get(p['id']),
            'loc': p.get('loc'), 'place': pl, 'home': (E.haversine_km(home, p['loc']) <= 50) if home and p.get('loc') else None,
            'make': p.get('make'), 'model': p.get('model'), 'lens': p.get('lens'), 'raw': p['kind'] == 'raw', 'faces': p['faces'],
            'width': p['width'], 'height': p['height'], 'sharp': p['sharp'], 'clip_lo': p['clip_lo'], 'source': _source(p),
            'dup': p['id'] in dec['recycle'], 'unsure': p['category'] == UNSURE, 'confidence': p['confidence'],
        })
        if p['kind'] == 'raw' or S.is_dedicated_camera(p.get('make'), p.get('model')):
            recs[-1]['camera_shoot'] = True
        # a screen capture (the phone's own mark, a screenshot name, a phone-screen-sized PNG): how it was made, a hint
        recs[-1]['screen'] = bool(rule_for(p['name'], {'uc': p.get('uc'), 'make': p.get('make')}, p.get('width'), p.get('height')))
    for e in res['events']:
        e['_ts'] = e['start'].timestamp()
    return recs


# ------------------------------------------------------------------ the proposal

def _structure(cfg, recs, res):
    st = cfg['structure']
    if st and st.get('levels'):
        return st['levels'], {**S.DEFAULT_OPTIONS, **(st.get('options') or {})}, st.get('scheme') or 'custom'
    sch = S.schemes(recs, res['events'])
    sid = sch['default']
    s = S.scheme_catalog()[sid]
    return s['levels'] or S.scheme_catalog()['year_event']['levels'], {**S.DEFAULT_OPTIONS, **(s.get('options') or {})}, sid


def default_shoots(cam_share):
    """Camera shoots go apart by default while they are the minority (10-60 % of the photos); when a dedicated camera
    took most of them, apart would empty the events, so they stay with everything else (P8 still asks)."""
    return 'apart' if 0.1 <= cam_share <= 0.6 else 'together'


def route_all(d, res, cfg, dec, recs, levels, options):
    """{id: (segments) | 'recycle' | None} for every analysed photo, and the reasons per top-level group."""
    by_id = {r['id']: r for r in recs}
    shots = cfg['choices']['screenshots'] or 'folder'
    shoots = cfg['choices']['shoots'] or options.get('shoots')
    cam_share = sum(1 for r in recs if r.get('camera_shoot')) / max(1, len(recs))
    if shoots is None:
        shoots = default_shoots(cam_share)
    dupes_to = cfg['assume']['dupes']
    th = cfg['assume']['content_threshold']
    lv = []
    for L in levels:
        L = dict(L)
        if L['facet'] == 'content' and 'threshold' in L:
            L['threshold'] = 10 ** 9 if th == -1 else th
        lv.append(L)
    opts = {**options, 'small_to_other': cfg['assume']['small_to_other'], 'max_folder': cfg['assume']['max_folder']}
    if not cfg['structure']:
        opts['name_format'] = cfg['assume']['name_format']
    special, pool = {}, []
    screen_photos = cfg['choices'].get('screen_photos') or 'with_photos'
    two_years = dt.datetime.now() - dt.timedelta(days=730)
    for r in recs:
        if r['dup']:
            special[r['id']] = 'recycle' if dupes_to == 'recycle' else (('Duplicates', 'dupes', None),) if dupes_to == 'folder' else None
        elif r['category'] == UNSURE:
            special[r['id']] = None
        elif r['category'] == 'screenshots':
            if shots == 'recycle_old' and r['taken_any'] and r['taken_any'] < two_years:
                special[r['id']] = 'recycle'
            else:
                special[r['id']] = (('Screenshots', 'screens', {'category': 'screenshots'}),)
        elif r['category'] in NOT_MOMENTS:
            special[r['id']] = ((TOP_LEVEL.get(r['category'], r['cat_name']), 'kind', {'category': r['category']}),)
        elif r.get('screen') and screen_photos == 'screenshots':
            # decision 6, asked every run: screenshots of photos kept in Screenshots (the owner's answer)
            special[r['id']] = (('Screenshots', 'screens', {'category': 'screenshots'}),)
        elif shoots == 'apart' and r.get('camera_shoot'):
            t = r['taken'] or r['taken_any']
            label = S.camera_label(r) or 'Camera'
            make = (r.get('make') or label).split()[0].title() if r.get('make') else label.split()[0]
            day = f'{t:%Y-%m-%d}' + (f' {r["event"]["title"]}' if r['event'] and r['event'].get('title') else '')
            special[r['id']] = ((f'{make} shoots', 'shoots', None), (paths_safe(day), 'shoot', None))
        else:
            pool.append(r)
    compiled = S.compile(pool, lv, opts)
    if shots == 'event':
        for r in recs:
            if r['category'] == 'screenshots' and special.get(r['id']) != 'recycle':
                # A screenshot taken during an event goes with it (its folder, then Screenshots).
                t = r['taken_any']
                ev = next((e for e in res['events'] if t and e['start'] - dt.timedelta(hours=2) <= t <= e['end'] + dt.timedelta(hours=2)), None)
                if ev:
                    member = next((i for i in ev['ids'] if i in compiled), None)
                    if member is not None:
                        evpath = tuple(x for x in compiled[member] if x[1] in ('events', 'year', 'event'))
                        if any(x[1] == 'event' for x in evpath):
                            special[r['id']] = evpath + (('Screenshots', 'screens', {'category': 'screenshots'}),)
    out = dict(compiled)
    out.update(compose_kinds(special, by_id))
    if cfg.get('routes'):
        apply_routes(out, cfg['routes'], by_id, _ids_of(recs))
    # Bundles: a photo's variants (HEIC + JPG, RAW + JPG) follow it.
    for b in d.bundles:
        prim = b['primary']['id']
        if prim not in out:
            continue
        for m in b['members']:
            if m['id'] != prim and m['id'] in by_id:
                out[m['id']] = out[prim] if not (by_id[m['id']]['dup'] and not by_id[prim]['dup']) else out[m['id']]
    return out, {'shots': shots, 'shoots': shoots, 'screen_photos': screen_photos, 'camera_share': round(cam_share, 3), 'levels': lv, 'options': opts,
                 'screen_photos_n': sum(1 for r in recs if r.get('screen') and r['category'] not in NOT_MOMENTS and r['category'] != UNSURE and not r['dup'])}


KIND_SPLIT = {'Screenshots': 25, 'Forwards & memes': 200}


def compose_kinds(special, by_id):
    """The kind folders as multi-level trees (Claude-first wave 3, WP-C7; DECISION-TREE.md §6.3 defaults): Screenshots by
    year once it holds more than 25, Forwards & memes by year past 200, and photos of documents by the document recipe
    (area, then the organisation when 3 or more share it, then the year past 25) from what their text says (OCR)."""
    from . import composer
    from .attributes import Item, best_all, ensure
    out = dict(special)
    groups = defaultdict(list)
    for pid, seg in special.items():
        if isinstance(seg, tuple) and len(seg) == 1 and seg[0][1] in ('screens', 'kind'):
            groups[seg[0][0]].append(pid)
    for top, ids in groups.items():
        if top == TOP_LEVEL['docs']:
            items = []
            for pid in ids:
                r = by_id[pid]
                if r.get('sha1'):
                    try:   # what the photo of a document says (OCR) and what that makes it (cached by content)
                        ensure(Item(sha1=r['sha1'], path=r.get('path'), name=r.get('name')), max_cost='C2', only=('subject', 'docs'))
                    except Exception:
                        pass
                fx = composer.facets_of({'best': best_all(r['sha1'])}) if r.get('sha1') else {}
                if not fx.get('period') and r.get('taken_any'):
                    fx['period'] = {'kind': 'capture', 'value': f"{r['taken_any']:%Y-%m}"}
                items.append({'id': pid, 'family': 'document', 'rel': '', 'name': r.get('name'), 'facets': fx})
            recipe = {'recipe': 'photos-of-documents', 'top': 'none', 'families': {'document': composer.HOUSEHOLD['families']['document']},
                      'existing': {'mode': 'replace'}}
            res = composer.compile(items, recipe)
            for pid in ids:
                p = res['paths'].get(pid) or ()
                out[pid] = special[pid] + tuple((paths_safe(x), 'year' if composer._is_period(x) else 'kind', None) for x in p)
            continue
        cut = KIND_SPLIT.get(top)
        if not cut or len(ids) <= cut:
            continue
        years = Counter(by_id[pid]['taken_any'].year for pid in ids if by_id[pid].get('taken_any'))
        if len(years) < 2:
            continue
        for pid in ids:
            t = by_id[pid].get('taken_any')
            out[pid] = special[pid] + ((str(t.year) if t else 'Undated', 'year' if t else 'missing', None),)
    return out


def proposal(job_id, fresh=False):
    """The proposal for a photos job (cached until the data, a rule or a decision changes)."""
    d = board.data(job_id)
    key = (id(d), d.built_at, rules_version(), photo_dupes.version(), geo.installed())
    with _lock:
        c = _cache.get(job_id)
        if c and c[0] == key and not fresh:
            return c[1]
    t0 = time.perf_counter()
    folder = d.job['folder']
    rs = rules(folder)
    cfg = settings(folder, rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = records(d, res, cfg, dec)
    levels, options, scheme = _structure(cfg, recs, res)
    routes, info = route_all(d, res, cfg, dec, recs, levels, options)
    out = _assemble(d, res, cfg, dec, recs, routes, info, scheme, levels)
    out['ms'] = round((time.perf_counter() - t0) * 1000, 1)
    with _lock:
        _cache[job_id] = (key, out)
    return out


def _exists(cache, p):
    if p not in cache:
        cache[p] = os.path.isdir(paths.to_fs(p))
    return cache[p]


def _assemble(d, res, cfg, dec, recs, routes, info, scheme, levels):
    folder = d.job['folder'].rstrip('/')
    by_id = {r['id']: r for r in recs}
    placed = {pid: seg for pid, seg in routes.items() if isinstance(seg, tuple)}
    root = S.tree(placed, by_id, os.path.basename(folder))
    exists = {}
    moving_photos = 0
    files_per = {b['primary']['id']: len(b['members']) for b in d.bundles}
    moves = 0
    new_dirs = set()
    for pid, seg in routes.items():
        r = by_id[pid]
        if seg == 'recycle' or seg is None:
            continue
        target = folder + '/' + '/'.join(paths_safe(s) for s, _, _ in seg)
        if paths.fold(target) != paths.fold(r['dir']):
            moving_photos += 1
            moves += files_per.get(pid, 1)
            acc = folder
            for s, _, _ in seg:
                acc += '/' + paths_safe(s)
                if not _exists(exists, acc):
                    new_dirs.add(acc)
    recycled = [pid for pid, seg in routes.items() if seg == 'recycle']
    rec_files = sum(files_per.get(pid, 1) for pid in recycled)
    rec_bytes = sum(by_id[pid]['size'] for pid in recycled)
    left = [pid for pid, seg in routes.items() if seg is None]

    top_order = {'Events': 0, 'Everyday': 1, 'Screenshots': 3, 'Forwards & memes': 4, 'Receipts & documents': 5}

    def node_out(n, path, depth):
        nid = path
        abs_ = folder + ('/' + '/'.join(paths_safe(p) for p in path.split('/')) if path else '')
        extra = dict(n['extra'] or {})
        kids = S.order_children(n, top_order)
        out = {'id': nid or '#root', 'name': n['name'], 'kind': n['kind'], 'count': n['count'], 'bytes': n['bytes'], 'samples': n['samples'],
               'new': bool(path) and not _exists(exists, abs_), **{k: v for k, v in extra.items() if k in ('event', 'type', 'category')}}
        if kids:
            out['children'] = [node_out(c, (path + '/' if path else '') + c['name'], depth + 1) for c in kids]
        return out

    tree = node_out(root, '', 0)
    if recycled:
        tree.setdefault('children', []).append({'id': '#recycle', 'name': 'Recycle Bin', 'kind': 'recycle', 'count': len(recycled), 'bytes': rec_bytes,
                                                'samples': [by_id[i]['sha1'] for i in recycled[:8]],
                                                'detail': 'exact copies' if not any(by_id[i]['category'] == 'screenshots' for i in recycled) else 'copies and old screenshots'})
    if left:
        tree.setdefault('children', []).append({'id': '#stay', 'name': 'Left where they are', 'kind': 'stay', 'count': len(left),
                                                'bytes': sum(by_id[i]['size'] for i in left), 'samples': [by_id[i]['sha1'] for i in left[:8]]})
    events = []
    for e in res['events']:
        events.append(event_summary(e, by_id))
    in_ev = sum(len(e['ids']) for e in res['events'])
    unsure = sum(1 for r in recs if r['unsure'])
    assumptions = _assumptions(cfg, dec, recs, unsure, info, res)
    return {
        'job_id': d.job_id, 'folder': folder, 'photos': len(recs), 'scheme': scheme, 'levels': levels, 'options': info['options'],
        'tree': tree, 'before': _before(recs, os.path.basename(folder)), 'events': events,
        'everyday': len(res['everyday']), 'in_events': in_ev, 'unsure': unsure,
        'totals': {'moves': moves, 'photos_moving': moving_photos, 'new_folders': len(new_dirs), 'recycle': rec_files, 'recycle_bytes': rec_bytes,
                   'left': len(left), 'in_place': sum(1 for pid, seg in routes.items() if isinstance(seg, tuple)) - moving_photos},
        'assumptions': assumptions, 'choices': {'screenshots': info['shots'], 'shoots': info['shoots'], 'screen_photos': info.get('screen_photos')},
        'screen_photos': info.get('screen_photos_n', 0),
        'warnings': S.warnings([r for r in recs if routes.get(r['id']) not in (None, 'recycle')], levels),
        'home': res['home_place'], 'places_installed': geo.installed(),
        'dupes': {'groups': len(dec['groups']), 'stacks': len(dec['stacks']), 'recycle': len(dec['recycle']), 'freed': dec['freed']},
        'close_calls': len(res.get('close_calls') or []),
    }


def event_summary(e, by_id=None):
    return {'id': e['id'], 'sig': e['sig'], 'name': e['display'], 'folder': e['folder'], 'title': e['title'], 'type': e['type'],
            'count': len(e['ids']), 'start': e['start'].isoformat(timespec='minutes'), 'end': e['end'].isoformat(timespec='minutes'),
            'days': (e['end'].date() - e['start'].date()).days + 1, 'place': e['place'], 'away_km': e['away_km'],
            'people_share': e['faces_share'], 'occasion': e['occasion'], 'confidence': round(e['confidence'], 2),
            'name_source': e['name_source'], 'samples': e['sha1s'][:: max(1, len(e['sha1s']) // 6)][:6]}


def _assumptions(cfg, dec, recs, unsure, info, res):
    a = cfg['assume']
    th = a['content_threshold']
    out = [{'key': 'content_threshold', 'icon': 'layers', 'value': th, 'options': ASSUME['content_threshold']['options'],
            'text': 'Inside an event, photos are grouped by what’s in them ' + ('always.' if th == 0 else 'never.' if th == -1 else f'when there are more than {th}.')}]
    n_dup = sum(len(g['ids']) - 1 for g in dec['groups'])
    out.append({'key': 'dupes', 'icon': 'recycle', 'value': a['dupes'], 'options': ASSUME['dupes']['options'],
                'text': {'recycle': 'Exact copies go to the Recycle Bin. You can restore them.', 'folder': 'Exact copies go into a Duplicates folder.',
                         'leave': 'Exact copies stay where they are.'}[a['dupes']] + (f' ({n_dup:,})' if n_dup else '')})
    if unsure:
        out.append({'key': 'unsure', 'icon': 'question', 'value': a['unsure'], 'options': ASSUME['unsure']['options'],
                    'text': (f'{unsure:,} photos that don’t clearly fit a category go to Other.' if a['unsure'] == 'other'
                             else f'{unsure:,} photos that don’t clearly fit a category stay where they are.')})
    out.append({'key': 'name_format', 'icon': 'edit', 'value': a['name_format'], 'options': ASSUME['name_format']['options'],
                'text': 'Event folders are named like “' + dict(ASSUME['name_format']['options'])[a['name_format']] + '”.'})
    out.append({'key': 'bundles', 'icon': 'link', 'value': None, 'options': [], 'text': 'Live Photos, edits and sidecars move with their photo.'})
    if not geo.installed() and any(r.get('loc') for r in recs):
        out.append({'key': 'places', 'icon': 'pin', 'value': None, 'options': [],
                    'text': 'Events are named from dates (and Immich’s city when it has the photo) until the offline city list is installed.'})
    return out


def _before(recs, root_name):
    """The folders as they are now (relative to the organized folder), with photo counts."""
    root = {'id': '#root', 'name': root_name, 'kind': 'folder', 'count': 0, 'children': {}}
    for r in recs:
        root['count'] += 1
        node = root
        acc = ''
        for seg in [s for s in (r['dir_rel'] or '').split('/') if s]:
            acc = acc + '/' + seg if acc else seg
            ch = node['children'].get(seg)
            if ch is None:
                ch = node['children'][seg] = {'id': 'b:' + acc, 'name': seg, 'kind': 'folder', 'count': 0, 'children': {}}
            node = ch
            node['count'] += 1

    def out(n):
        kids = sorted(n['children'].values(), key=lambda c: c['name'].lower())
        o = {k: n[k] for k in ('id', 'name', 'kind', 'count')}
        if kids:
            o['children'] = [out(c) for c in kids]
        loose = n['count'] - sum(c['count'] for c in kids)
        if kids and loose:
            o['loose'] = loose
        return o
    return out(root)


# ------------------------------------------------------------------ plan routes, nodes, events

def routes(job_id):
    """{photo id: [segments] | 'recycle' | None} from the current proposal (for the plan)."""
    d = board.data(job_id)
    folder = d.job['folder']
    rs = rules(folder)
    cfg = settings(folder, rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = records(d, res, cfg, dec)
    levels, options, _ = _structure(cfg, recs, res)
    rt, _ = route_all(d, res, cfg, dec, recs, levels, options)
    out = {pid: ([paths_safe(s) for s, _, _ in seg] if isinstance(seg, tuple) else seg) for pid, seg in rt.items()}
    keepers = [{'group': f"g{g['ids'][0]}", 'members': [d.by_id[i]['path'] for i in g['ids'] if i in d.by_id]} for g in dec['groups']]
    keepers += [{'group': f"s{s['ids'][0]}", 'members': [d.by_id[i]['path'] for i in s['ids'] if i in d.by_id]} for s in dec['stacks'] if s['recycle']]
    return out, keepers


def node_photos(job_id, node_id, offset=0, limit=120):
    """The photos a tree node holds (After), as cards."""
    d = board.data(job_id)
    prop = proposal(job_id)
    folder = d.job['folder']
    rs = rules(folder)
    cfg = settings(folder, rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = records(d, res, cfg, dec)
    levels, options, _ = _structure(cfg, recs, res)
    rt, _ = route_all(d, res, cfg, dec, recs, levels, options)
    del prop
    if node_id == '#recycle':
        ids = [pid for pid, seg in rt.items() if seg == 'recycle']
    elif node_id == '#stay':
        ids = [pid for pid, seg in rt.items() if seg is None]
    else:
        want = [s for s in node_id.split('/') if s] if node_id not in ('#root', '') else []
        ids = [pid for pid, seg in rt.items() if isinstance(seg, tuple) and [s for s, _, _ in seg[:len(want)]] == want]
    ids.sort(key=lambda i: (d.by_id[i]['taken'] or dt.datetime.min, i))
    return {'total': len(ids), 'items': [card(d, d.by_id[i]) for i in ids[offset:offset + limit]]}


def card(d, p):
    c = d.card(p)
    c.update({'gps': p['gps'], 'has_exif': p['has_exif'], 'whatsapp': paths.is_whatsapp_name(p['name']), 'kind': p['kind'],
              'dir': p['dir'], 'sharp': p['sharp']})
    return c


def event_detail(job_id, eid):
    d = board.data(job_id)
    rs = rules(d.job['folder'])
    cfg = settings(d.job['folder'], rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    e = next((x for x in res['events'] if x['id'] == eid or x['sig'] == eid.lstrip('e')), None)
    if not e:
        raise KeyError(eid)
    names = {c['key']: c['name'] for c in MODEL.categories}
    groups = {}
    for i in e['ids']:
        p = d.by_id[i]
        cat = p['category'] if p['category'] != UNSURE else (OTHER if cfg['assume']['unsure'] == 'other' else UNSURE)
        groups.setdefault(cat, []).append(p)
    th = cfg['assume']['content_threshold']
    grouped = th != -1 and len(e['ids']) > (th or 0)
    order = [c['key'] for c in MODEL.categories]
    gs = [{'category': k, 'name': names.get(k, 'Other'), 'count': len(v), 'photos': [card(d, p) for p in v[:12]]}
          for k, v in sorted(groups.items(), key=lambda kv: (kv[0] == OTHER, order.index(kv[0]) if kv[0] in order else 99))]
    others = sorted(res['events'], key=lambda x: x['start'])
    i = others.index(e)
    prev_gap = (e['start'] - others[i - 1]['end']).days if i > 0 else None
    next_gap = (others[i + 1]['start'] - e['end']).days if i + 1 < len(others) else None
    return {'event': event_summary(e), 'grouped': grouped, 'groups': gs, 'why': why_one_event(e, prev_gap, next_gap),
            'videos': 0, 'neighbours': [event_summary(x) for x in others[max(0, i - 1):i + 2] if x is not e]}


def why_one_event(e, prev_gap=None, next_gap=None):
    days = (e['end'].date() - e['start'].date()).days + 1
    bits = []
    if days > 1:
        bits.append(f'{_num_word(days)} days in a row')
    else:
        h = max(1, round((e['end'] - e['start']).total_seconds() / 3600))
        bits.append(f'{h} hour{"s" if h != 1 else ""} on {e["start"]:%a %-d %b}')
    if e.get('away_km'):
        bits.append('all far from home' if e['away_km'] > 50 else 'close to home')
    if e.get('people'):
        bits.append(f'with {", ".join(e["people"][:3])}')
    elif e.get('faces_share', 0) >= 0.5:
        bits.append('mostly with people')
    if e.get('occasion'):
        bits.append(f'{e["occasion"].lower()} things in the photos')
    quiet = [g for g in (prev_gap, next_gap) if g is not None]
    if quiet and min(quiet) >= 7:
        bits.append('quiet weeks before and after')
    elif quiet and min(quiet) >= 2:
        bits.append('quiet days before and after')
    src = {'place': 'Named from the place and month', 'occasion': 'Named from what’s in the photos', 'dates': 'Named from the dates',
           'llm': 'Named by the local model from the place, dates and what’s in the photos', 'you': 'You named it'}[e['name_source']]
    return (', '.join(bits[:-1]) + (' and ' if len(bits) > 1 else '') + bits[-1]).capitalize() + '. ' + src + '.'


def _num_word(n):
    return ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] if n <= 10 else str(n)


def _event_or_404(d, rs, eid):
    res = events_for(d, rs)
    e = next((x for x in res['events'] if x['id'] == eid), None)
    if not e:
        raise KeyError(eid)
    return res, e


def edit_event(job_id, eid, action, body):
    """Rename, merge, split (by day or at a photo), not an event: each is a rule for this library."""
    d = board.data(job_id)
    folder = d.job['folder']
    rs = rules(folder)
    res, e = _event_or_404(d, rs, eid)
    when = E.dates_label(e['start'], e['end'])
    if action == 'rename':
        name = str(body.get('name') or '').strip()
        if not name or len(name) > 80 or any(c in name for c in '/\\\0\n'):
            raise ValueError('type a folder name (no slashes)')
        questions.add_rule('photos', 'folder', folder, 'event', {'name': name}, f'{len(e["ids"])} photos from {when}: album “{name}”',
                           matcher={'event': e['sig'], 'members': e['sha1s']})
        for q in db.conn().execute("SELECT id FROM questions WHERE state = 'open' AND template IN ('P2', 'P6') AND job_id = ? AND key LIKE ?",
                                   (job_id, f'%{e["sig"]}%')).fetchall():
            db.conn().execute("UPDATE questions SET state = 'stale', updated_at = ? WHERE id = ?", (db.now_ms(), q[0]))
    elif action == 'merge':
        others = [x for x in res['events'] if x['id'] in (body.get('with') or [])]
        if not others:
            raise ValueError('pick the event to merge with')
        members = e['sha1s'] + [s for x in others for s in x['sha1s']]
        questions.add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'merge'},
                           f'{when} and {len(others)} more: one event', matcher={'members': members})
    elif action == 'split':
        if body.get('by') == 'day':
            questions.add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'split', 'by': 'day'}, f'{when}: one event per day',
                               matcher={'members': e['sha1s']})
        else:
            at = body.get('at')
            if at not in e['sha1s'][1:]:
                raise ValueError('pick the first photo of the second part')
            questions.add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'split', 'at': at}, f'{when}: two events',
                               matcher={'members': e['sha1s']})
    elif action == 'not':
        questions.add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'not'}, f'{len(e["ids"])} photos from {when}: not an event',
                           matcher={'members': e['sha1s']})
    else:
        raise ValueError('action must be rename, merge, split or not')
    invalidate(job_id)
    return proposal(job_id)


def move_photos(job_id, ids, target):
    """Drag photos into an event, out of events (Everyday), or to another content group (a label)."""
    d = board.data(job_id)
    folder = d.job['folder']
    shas = [d.by_id[i]['sha1'] for i in ids if i in d.by_id]
    if not shas:
        raise ValueError('no such photos')
    if target.get('category'):
        board.assign(job_id, [i for i in ids if i in d.by_id], target['category'], source='move')
        invalidate(job_id)
        return proposal(job_id)
    tgt = None
    if target.get('event'):
        _, e = _event_or_404(d, rules(folder), target['event'])
        tgt = e['sha1s']
    questions.add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'move', 'target': tgt},
                       f'{len(shas)} photo{"s" if len(shas) != 1 else ""} moved ' + ('into an event' if tgt else 'to Everyday'),
                       matcher={'members': shas})
    invalidate(job_id)
    return proposal(job_id)


def node_tree_only(job_id, levels, options):
    """The Structure tab's live preview for a stack of levels (nothing is saved)."""
    t0 = time.perf_counter()
    d = board.data(job_id)
    rs = rules(d.job['folder'])
    cfg = settings(d.job['folder'], rs)
    res = events_for(d, rs, (options or {}).get('name_format') or cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = records(d, res, cfg, dec)
    cfg2 = {**cfg, 'structure': {'levels': levels, 'options': options or {}}}
    if options:
        cfg2['assume'] = {**cfg['assume'], **{k: v for k, v in options.items() if k in ('name_format', 'small_to_other', 'max_folder')}}
    rt, info = route_all(d, res, cfg2, dec, recs, levels, {**S.DEFAULT_OPTIONS, **(options or {})})
    out = _assemble(d, res, cfg2, dec, recs, rt, info, 'custom', levels)
    return {'tree': out['tree'], 'warnings': out['warnings'], 'totals': out['totals'], 'ms': round((time.perf_counter() - t0) * 1000, 1)}


def facets(job_id):
    d = board.data(job_id)
    rs = rules(d.job['folder'])
    cfg = settings(d.job['folder'], rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = [r for r in records(d, res, cfg, dec) if r['category'] not in NOT_MOMENTS and not r['dup']]
    files_info = {'videos': sum(1 for f in d.files if f['kind'] == 'video'),
                  'live': sum(1 for b in d.bundles if any(r == 'live' for r in b['roles'].values()))}
    return {'facets': S.facets(recs, res['events'], files_info), 'photos': len(recs)}


def schemes(job_id):
    d = board.data(job_id)
    rs = rules(d.job['folder'])
    cfg = settings(d.job['folder'], rs)
    res = events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = [r for r in records(d, res, cfg, dec) if r['category'] not in NOT_MOMENTS and not r['dup']]
    keep = _keep_score(recs)
    sample = _samples(recs, res, cfg)
    out = S.schemes(recs, res['events'], keep_score=keep, sample=sample)
    # Claude's structures for these photos (WP-C14b: alternatives for every family, photos included): the structure task's
    # recommended recipe and alternatives, when they have a photos part, become schemes here with Claude's why.
    try:
        from . import files_proposal
        dec = files_proposal.decisions(d.job['folder'])
        mine = [r for r in [dec.get('recipe'), *(dec.get('recipe_alternatives') or [])] if isinstance(r, dict)]
        for i, r in enumerate(mine):
            ph = ((r.get('families') or {}).get('photos') or {}).get('levels')
            if not ph:
                continue
            lv = [x for x in ph if x.get('facet') != 'fixed' or x.get('name') not in ('Photos', None)]
            try:
                S.check_levels(lv)
            except ValueError:
                continue
            sid = 'claude:' + str(r.get('recipe') or i)[:40]
            if any(x['id'] == sid for x in out['schemes']):
                continue
            out['schemes'].insert(min(i, len(out['schemes'])), {'id': sid, 'title': str(r.get('title') or r.get('recipe') or 'Claude’s structure')[:80],
                                  'why': str(r.get('why') or 'Claude’s structure for this library.')[:400], 'why_by': 'claude', 'by': 'claude', 'sample': [],
                                  'fit': {'value': 0.5, 'label': 'by Claude'}, 'score': 0.5, 'available': True, 'levels': lv, 'options': (r.get('families') or {}).get('photos', {}).get('options') or {},
                                  'default': False})
    except Exception:
        traceback.print_exc()
    # The local model's wording of why each fits (explain_schemes, after the analysis), when it has written one for these
    # numbers; the rules' line otherwise.
    for sc in out['schemes']:
        if sc.get('by') == 'claude':
            continue
        got = db.get_meta(_why_key(job_id, sc, out['stats']))
        sc['why_by'] = 'rules'
        if got:
            sc['why_rules'] = sc['why']
            sc['why'] = got
            sc['why_by'] = 'model'
    st = cfg['structure']
    out['in_use'] = (st or {}).get('scheme') or (None if st else out['default'])
    out['saved'] = [{'name': r['matcher'].get('name'), 'levels': r['value'].get('levels'), 'options': r['value'].get('options')}
                    for r in questions.list_rules('photos') if r['key'] == 'scheme']
    return out


def _why_key(job_id, sc, stats):
    import hashlib
    h = hashlib.sha1(json.dumps([sc['id'], sc['fit'], stats], sort_keys=True, default=str).encode()).hexdigest()[:16]
    return f'job.{job_id}.scheme_why.{h}'


WHY_SCHEMA = {'type': 'object', 'properties': {'why': {'type': 'string'}}, 'required': ['why']}


def explain_schemes(job_id, budget_s=40.0):
    """Claude's voice for the Structure tab (wave 2 leftover): the local model words why each suggested scheme fits this
    library, from the same numbers the rules used (never inventing any). Runs after the analysis when the GPU is free;
    cached per scheme and numbers; a refused or failed answer keeps the rules' line. Returns {explained, waiting}."""
    from . import providers
    model = getattr(config, 'SUMMARY_MODEL', None)
    if not model or not providers.chat_ready('llm.chat', local_only=True):
        return {'explained': 0, 'skipped': 'no local text model'}
    busy = providers.busy(model)
    if busy:
        return {'explained': 0, 'waiting': busy}
    out = schemes(job_id)
    t0 = time.time()
    n = 0
    for sc in out['schemes']:
        key = _why_key(job_id, sc, out['stats'])
        if db.get_meta(key) or time.time() - t0 > budget_s:
            continue
        facts = {'scheme': sc['title'], 'sample path': ' / '.join(sc.get('sample') or [])[:200], 'fit': sc['fit'].get('label'),
                 'share in events': out['stats'].get('in_events'), 'share dated': out['stats'].get('dated'), 'share from cameras': out['stats'].get('cameras'),
                 'share with a place': out['stats'].get('located'), 'share of screenshots and chat images': out['stats'].get('shots'),
                 'what the rules say': sc.get('why_rules') or sc['why']}
        prompt = ('Explain in one or two short sentences (at most 35 words) why this folder scheme fits this photo library, for the person who '
                  'owns it. Use only these facts; do not invent numbers, places or names. Plain words, no quotes, no lists.\n'
                  f'Facts (JSON): {json.dumps(facts, default=str)}\nAnswer as JSON: {{"why": "..."}}')
        try:
            r = providers.complete(prompt, WHY_SCHEMA, model, temperature=0.2, max_tokens=90)
        except Exception:
            continue
        why = ' '.join(str((r or {}).get('why') or '').split()).strip().strip('"')
        nums = set(re.findall(r'\d+', why))
        allowed = set(re.findall(r'\d+', json.dumps(facts)))
        if not why or len(why.split()) > 40 or (nums - allowed) or '/' in why.replace(' / ', ''):
            continue   # an invented number or a path: keep the rules' line
        db.set_meta(key, why)
        n += 1
    return {'explained': n}


def _keep_score(recs):
    """How well the folders already there sort these photos: the share in named (not dated, not camera) subfolders."""
    import re
    if not recs:
        return 0.0
    named = 0
    for r in recs:
        top = (r['dir_rel'] or '').split('/')[0]
        if top and not re.match(r'^(\d{4}([-_ ]\d{2})*|dcim|camera|\d+[a-z]*apple|img|photos?|pictures?|upload.*|camera roll)$', top, re.I):
            named += 1
    return round(named / len(recs), 3)


def _samples(recs, res, cfg):
    """A sample path per scheme from a real photo of this library."""
    ev = max(res['events'], key=lambda e: len(e['ids'])) if res['events'] else None
    r_ev = next((r for r in recs if ev and r['event'] is ev), None)
    r_any = next((r for r in recs if r['taken'] and not r['event']), None) or (recs[0] if recs else None)
    out = {}
    if r_ev:
        out['trip_occasion'] = [f'Events/{ev["start"].year}/{ev["folder"]}/{r_ev["cat_name"]}', f'Everyday/{r_any["cat_name"] if r_any else "Food"}']
        out['year_event'] = [f'{ev["start"].year}/{ev["folder"]}', f'{ev["start"].year}/Everyday']
    if r_any and r_any['taken']:
        t = r_any['taken']
        out['year_month'] = [f'{t.year}/{t.month:02d} {S.MONTH_NAMES[t.month - 1]}/{r_any["name"]}']
    cam = next((r for r in recs if r.get('camera_shoot') and r['taken']), None)
    if cam:
        out['shoots'] = [f'{(cam.get("make") or "Camera").split()[0].title()} shoots/{cam["taken"]:%Y-%m-%d}', 'Events/…']
    out['people'] = ['People/Maya/2024']
    pl = next((r for r in recs if (r.get('place') or {}).get('city')), None)
    if pl:
        out['place'] = [f'Places/{pl["place"].get("country") or ""}/{pl["place"]["city"]}']
    out['source'] = ['Camera photos/2024', 'Screenshots/2024']
    out['keep_folders'] = ['(your folders, cleaned up)']
    return out


# ------------------------------------------------------------------ Understand: steps, strip, findings, offers

_find_seen = {}


def _offers_meta(job_id):
    return db.get_meta(f'job.{job_id}.offers', {}) or {}


def set_offer(job_id, key, on):
    if key not in ('vision',):
        raise ValueError('unknown offer')
    m = _offers_meta(job_id)
    m[key] = bool(on)
    db.set_meta(f'job.{job_id}.offers', m)
    j = jobs.get_job(job_id)
    if key == 'vision' and on and j and j['status'] == 'done':
        board.VISION.start(job_id)
    if key == 'vision' and not on:
        board.VISION.stop(job_id)
    return m


def vision_available():
    """The vision model (photos.vlm_model) is served by Ollama here, or the admin chose another vision service."""
    from . import providers
    return providers.vision_ready()


def offers(job_id, unsure_now):
    from . import providers
    m = _offers_meta(job_id)
    out = []
    avail = vision_available()
    vs = board.VISION.status(job_id)
    on = m.get('vision', avail)
    if avail or vs:
        per = 2.6
        if vs and vs.get('done') and vs.get('started'):
            per = max(0.5, (time.time() - vs['started']) / max(1, vs['done']))
        wait = providers.busy(config.VLM_MODEL, cap='vlm.chat') if on else None
        out.append({'key': 'vision', 'on': bool(on), 'available': avail, 'count': unsure_now, 'seconds': round(unsure_now * per),
                    'model': config.VLM_MODEL, 'state': (vs or {}).get('state'), 'done': (vs or {}).get('done'), 'total': (vs or {}).get('total'),
                    'waiting': ((vs or {}).get('note') if (vs or {}).get('state') == 'waiting' else None) or (f'Waiting for the GPU: {wait}' if wait else None)})
    return out


def _sql_one(q, args):
    return db.conn().execute(q, args).fetchone()


def understanding(job_id, since=0):
    """The Understand page: truthful steps (done of total, rate, what each waits for), the latest photos with their
    labels, findings as they arrive, what was left out on purpose, and the offers. Cheap SQL while the job runs."""
    j = jobs.get_job(job_id)
    if not j:
        raise KeyError(job_id)
    pub = jobs.public(j)
    c = j['counts'] or {}
    st = j['status']
    active = st in jobs.ACTIVE
    phase = pub.get('phase')
    photos_total = max(0, (c.get('photos') or 0) - (c.get('small') or 0))
    done = c.get('done') or 0
    meta = _sql_one("""SELECT count(*),
            sum(json_extract(f.meta, '$.dto') IS NOT NULL OR json_extract(f.meta, '$.cd') IS NOT NULL),
            sum(json_extract(f.meta, '$.gps') IS NOT NULL),
            count(DISTINCT json_extract(f.meta, '$.make') || '|' || coalesce(json_extract(f.meta, '$.model'), ''))
          FROM job_files jf JOIN files f ON f.id = jf.file_id
          WHERE jf.job_id = ? AND f.kind IN ('image', 'raw') AND f.junk IS NULL AND f.meta IS NOT NULL""", (job_id,))
    with_meta, dated, located, cams = [int(x or 0) for x in meta]
    sp = MODEL.space or jobs.NO_SPACE
    faces = _sql_one("""SELECT count(DISTINCT a.sha1) FROM job_files jf JOIN files f ON f.id = jf.file_id
          JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ? WHERE jf.job_id = ? AND a.faces IS NOT NULL AND a.faces != '[]'""",
                     (sp, config.PREP_VERSION, job_id))[0]
    copies = _sql_one("""SELECT coalesce(sum(n - 1), 0), coalesce(sum((n - 1) * size), 0) FROM (SELECT f.sha1, count(*) AS n, max(f.size) AS size
          FROM job_files jf JOIN files f ON f.id = jf.file_id WHERE jf.job_id = ? AND f.sha1 IS NOT NULL AND f.kind IN ('image', 'raw')
          GROUP BY f.sha1 HAVING n > 1)""", (job_id,))
    unsure = _sql_one("""SELECT count(DISTINCT p.sha1) FROM job_files jf JOIN files f ON f.id = jf.file_id JOIN preds p ON p.sha1 = f.sha1
          LEFT JOIN labels l ON l.sha1 = f.sha1 WHERE jf.job_id = ? AND p.category = 'unsure' AND l.sha1 IS NULL
          AND (p.vlm IS NULL OR json_extract(p.vlm, '$.folder_key') IS NULL)""", (job_id,))[0]
    rate = pub.get('rate') or 0
    reading = st == 'analyzing' and phase == 'reading'
    finishing = active and phase in ('classifying', 'events', 'similar', 'questions')
    scanned = st not in ('queued', 'scanning') or not active
    model_word = _model_words()
    steps = [
        {'key': 'scan', 'title': f'Found {c.get("files", 0):,} files' if scanned else f'Finding files · {c.get("files", 0):,} so far',
         'detail': (f'Exact copies spotted on the way: {int(copies[0]):,}' if copies[0] else 'No exact copies so far') if scanned else (pub.get('note') or 'Walking the folders'),
         'state': 'done' if scanned else 'running', 'done': c.get('files'), 'total': None},
        {'key': 'meta', 'title': 'Dates, cameras and places', 'detail': f'{dated:,} have a date · {located:,} have a location · {cams} camera{"s" if cams != 1 else ""}',
         'state': 'done' if scanned and not reading and done >= photos_total else 'running' if scanned else 'waiting', 'done': with_meta, 'total': photos_total},
        {'key': 'understand', 'title': 'Understanding what is in each photo', 'detail': model_word,
         'state': 'done' if scanned and not reading and done >= photos_total else 'running' if reading else 'waiting',
         'done': done, 'total': photos_total, 'rate': rate if reading else None, 'eta_s': pub.get('eta_s') if reading else None},
        {'key': 'faces', 'title': 'Faces and people', 'detail': (f'Faces found in {faces:,} photos so far' if reading else f'Faces found in {faces:,} photos') if (reading or not active) else 'With each photo, on the same pass',
         'state': 'done' if scanned and not reading and done >= photos_total else 'running' if reading else 'waiting', 'done': faces, 'total': None},
        {'key': 'events', 'title': 'Events: trips and occasions', 'detail': 'Time gaps, places, people and scenes together',
         'state': 'done' if not active and st == 'done' else 'running' if finishing and phase in ('classifying', 'events') else 'waiting'},
        {'key': 'similar', 'title': 'Similar shots and the best of each', 'detail': 'Bursts within a few seconds on one camera',
         'state': 'done' if not active and st == 'done' else 'running' if finishing and phase in ('similar', 'questions') else 'waiting'},
    ]
    vs = board.VISION.status(job_id)
    if vs:
        steps.append({'key': 'vision', 'title': 'Describing the hard ones', 'detail': f'{config.VLM_MODEL} on your GPU',
                      'state': {'running': 'running', 'waiting': 'waiting', 'done': 'done', 'stopped': 'done', 'stopping': 'running'}.get(vs['state'], 'waiting'),
                      'done': vs.get('done'), 'total': vs.get('total'), 'waiting': vs.get('note') if vs['state'] == 'waiting' else None})
    for s in steps:
        if s['state'] == 'waiting' and not s.get('waiting'):
            s['waiting'] = 'Starts when the step above is done' if s['key'] in ('events', 'similar') else 'Starts after finding files'
    if st == 'paused':
        for s in steps:
            if s['state'] == 'running':
                s['state'] = 'paused'
    live = jobs.LIVE.since(since, 24) if jobs.LIVE.job_id == job_id else []
    names = {cat['key']: cat['name'] for cat in MODEL.categories}
    strip = []
    for it in live[-12:]:
        tags = _tags_of(it['sha1'])
        strip.append({'sha1': it['sha1'], 'label': (tags[0] if tags else names.get(it.get('category'), 'unsure') if it.get('category') != 'unsure' else 'not sure yet')[:22]})
    findings = _findings(job_id, j, st, copies, cams, unsure)
    junk = (c.get('junk') or 0)
    left = {'small': c.get('small') or 0, 'owned': c.get('owned_dirs') or [], 'hidden': c.get('hidden_dirs') or c.get('skipped_dirs') or 0,
            'system_files': junk}
    qs = db.conn().execute("SELECT count(*) FROM questions WHERE state = 'open' AND organizer = 'photos' AND job_id = ? AND template IN ('P2', 'P3', 'P6', 'P7', 'P8', 'P9')",
                           (job_id,)).fetchone()[0]
    prog = None
    if active or st == 'paused':
        prog = {'done': done, 'total': photos_total, 'rate': rate or None, 'eta_s': pub.get('eta_s')}
    # The text reader (wave 3, WP-C4): how many captures it would read, and how many it has.
    from . import providers
    caps = _sql_one("""SELECT count(DISTINCT f.sha1) FROM job_files jf JOIN files f ON f.id = jf.file_id WHERE jf.job_id = ? AND f.kind = 'image'
          AND f.junk IS NULL AND (lower(f.name) LIKE '%.png' OR lower(f.name) LIKE '%.webp' OR lower(f.name) LIKE 'screenshot%'
          OR lower(f.name) LIKE '%scan%' OR json_extract(f.meta, '$.uc') = 'screenshot')""", (job_id,))[0]
    read_n = _sql_one("""SELECT count(DISTINCT a.sha1) FROM job_files jf JOIN files f ON f.id = jf.file_id JOIN attrs a ON a.sha1 = f.sha1
          AND a.key = 'ocr' WHERE jf.job_id = ?""", (job_id,))[0]
    if read_n:
        for s_ in steps:
            if s_['key'] == 'understand' and s_['state'] == 'done':
                s_['detail'] = f'{s_["detail"]} · the text of {read_n:,} screenshots and scans read'
    return {'job': pub, 'state': st, 'phase': phase, 'progress': prog, 'steps': steps, 'strip': strip,
            'seq': jobs.LIVE.seq if jobs.LIVE.job_id == job_id else 0, 'findings': findings, 'left_out': left,
            'offers': offers(job_id, unsure), 'questions_saved': qs, 'places_installed': geo.installed(), 'located': located,
            'ocr_installed': providers.ocr_model() is not None, 'ocr_candidates': int(caps or 0), 'ocr_read': int(read_n or 0)}


def _tags_of(sha1):
    r = db.conn().execute('SELECT tags FROM preds WHERE sha1 = ?', (sha1,)).fetchone()
    try:
        return [t[0] for t in json.loads(r[0] or '[]')] if r else []
    except ValueError:
        return []


def _model_words():
    sp = MODEL.space or ''
    if not sp:
        return 'No photo model installed: rules only (Settings → AI & Tools)'
    try:
        from .providers.onnx_siglip2 import cuda_listed
        dev = 'on the GPU' if cuda_listed() else 'on the CPU'
    except Exception:
        dev = ''
    return f'Built-in photo model {dev}'.strip() if 'onnx' in sp or 'siglip' in sp else f'Photo model ({sp.split(":")[0]})'


def _findings(job_id, j, st, copies, cams, unsure):
    """What I've found so far: copies and bursts, sources, and (once events exist) the biggest event. Each finding keeps
    the time it first appeared."""
    seen = _find_seen.setdefault(job_id, {})
    now = time.time()
    out = []

    def add(key, icon, title, text, samples=None):
        t = seen.setdefault(key, now)
        out.append({'key': key, 'icon': icon, 'title': title, 'text': text, 'samples': samples or [], 'at': int(t * 1000)})

    srcs = db.conn().execute("""SELECT coalesce(json_extract(f.meta, '$.model'), json_extract(f.meta, '$.make')) AS m, count(*) AS n
          FROM job_files jf JOIN files f ON f.id = jf.file_id WHERE jf.job_id = ? AND f.kind IN ('image', 'raw') AND f.junk IS NULL
          AND f.meta IS NOT NULL GROUP BY m ORDER BY n DESC LIMIT 4""", (job_id,)).fetchall()
    named = [(r[0], r[1]) for r in srcs if r[0]]
    chat = db.conn().execute("""SELECT count(*) FROM job_files jf JOIN files f ON f.id = jf.file_id WHERE jf.job_id = ? AND
          (f.name LIKE 'IMG-%-WA%' OR f.name LIKE '%WhatsApp%')""", (job_id,)).fetchone()[0]
    if named:
        parts = [f'{m} ({n:,})' for m, n in named[:3]] + ([f'WhatsApp ({chat:,})'] if chat else [])
        add('sources', 'camera', f'{len(parts)} source{"s" if len(parts) != 1 else ""}', ', '.join(parts[:-1]) + (' and ' if len(parts) > 1 else '') + parts[-1] + '.')
    d = board._cache.get(job_id)
    if st == 'done' and d is None:
        try:
            d = board.data(job_id)
        except Exception:
            d = None
    if d is not None and st == 'done':
        try:
            res = events_for(d)
            if res['events']:
                big = max(res['events'], key=lambda e: len(e['ids']))
                where = ''
                if big.get('away_km'):
                    where = f', about {big["away_km"]:,} km from home'
                add('events', 'cal', f'{len(res["events"])} likely event{"s" if len(res["events"]) != 1 else ""}',
                    f'The biggest: {len(big["ids"]):,} photos, {E.dates_label(big["start"], big["end"])}{where}.', big['sha1s'][::max(1, len(big['sha1s']) // 6)][:6])
            dec = photo_dupes.decide(d)
            add('copies', 'copy', f'{len(dec["groups"]):,} groups of copies, {len(dec["stacks"]):,} bursts',
                f'The copies take {board.fmt_bytes(sum(g["bytes"] for g in dec["groups"]))}.' + (f' {chat:,} WhatsApp pictures are among them.' if chat else ''))
        except Exception:
            pass
    elif copies[0]:
        add('copies', 'copy', f'{int(copies[0]):,} exact copies', f'They take {board.fmt_bytes(copies[1])}.')
    if unsure:
        add('unsure', 'question', f'{unsure:,} photos don’t clearly fit a category', 'The vision model can describe them (the offer above), or they go to Other.')
    out.sort(key=lambda f: -f['at'])
    return out


# ------------------------------------------------------------------ duplicates and similar shots (WP-P3)

RULES_TEXT = ['The largest original, not a smaller re-save', 'Keeps its date and location', 'Not a WhatsApp or screenshot copy',
              'In bursts: the sharpest, with the best exposure', 'Already in an album or event folder wins a tie']


def _badges(p, in_event):
    b = []
    import re
    if p.get('has_exif'):
        b.append('date')
    if p.get('gps'):
        b.append('gps')
    if paths.is_whatsapp_name(p['name']):
        b.append('whatsapp')
    if re.search(r'( copy|\(\d+\)|_\d\.| - copy)', p['name'], re.I):
        b.append('copy')
    if in_event:
        b.append('event')
    if p['kind'] == 'raw':
        b.append('raw')
    return b


def dupes_view(job_id):
    """The Duplicates tab: groups of copies and stacks of similar shots with their decisions, what is freed, and who
    decided (the rules or you)."""
    d = board.data(job_id)
    dec = photo_dupes.decide(d)
    res = events_for(d)
    in_ev = {i for e in res['events'] for i in e['ids']}
    items = photo_dupes.items()

    def member(i, group):
        p = d.by_id[i]
        c = card(d, p)
        c['badges'] = _badges(p, i in in_ev)
        c['decision'] = 'keep' if i in group['keep'] else 'recycle'
        c['by_you'] = p['sha1'] in items
        return c
    groups = []
    for g in dec['groups']:
        groups.append({**{k: g[k] for k in ('sig', 'kind', 'mode', 'best', 'keep', 'recycle', 'bytes', 'by_you', 'forced_keep')},
                       'members': [member(i, g) for i in g['ids']], 'frees': g['bytes']})
    stacks = []
    for s in dec['stacks']:
        ms = [member(i, s) for i in s['ids']]
        sharp = max((d.by_id[i]['sharp'] or 0) for i in s['ids']) or 1
        for c, i in zip(ms, s['ids']):
            if (d.by_id[i]['sharp'] or 0) < 0.45 * sharp:
                c['note'] = 'blurry'
            if i == s['top']:
                c['top'] = True
        frees_one = sum(d.by_id[i]['size'] for i in s['ids'] if i != s['top'])
        stacks.append({**{k: s[k] for k in ('sig', 'mode', 'top', 'keep', 'recycle', 'bytes', 'by_you', 'span_s')},
                       'kind': 'burst' if s['span_s'] <= 10 else 'similar', 'members': ms, 'frees_if_one': frees_one})
    groups.sort(key=lambda g: -g['bytes'])
    stacks.sort(key=lambda s: -s['frees_if_one'])
    by_sha = {p['sha1']: {'id': p['id'], 'sha1': p['sha1'], 'name': p['name']} for p in d.photos}
    total = len(d.photos)
    return {'groups': groups, 'stacks': stacks, 'not_dupes': photo_dupes.not_dupe_list(by_sha),
            'summary': {'photos': total, 'after': total - len(dec['recycle']), 'recycle': len(dec['recycle']), 'freed': dec['freed'],
                        'by_rules': dec['by_rules'], 'by_you': dec['by_you'], 'groups': len(groups), 'stacks': len(stacks),
                        'exact': sum(1 for g in groups if g['kind'] == 'exact'), 'near': sum(1 for g in groups if g['kind'] == 'near'),
                        'screen_copies': sum(1 for g in groups if g['kind'] == 'screen_copy'),
                        'best_all_frees': sum(g['bytes'] for g in groups if g['mode'] == 'best') + sum(s['frees_if_one'] for s in stacks)},
            'rules': RULES_TEXT}


def dupes_change(job_id, body):
    """best_all; group (sig, mode); item (sha1, decision keep | recycle | null); not (sha1): not a duplicate; undo_not."""
    d = board.data(job_id)
    a = body.get('action')
    if a == 'best_all':
        dec = photo_dupes.decide(d)
        for g in dec['groups']:
            g['shas'] = [d.by_id[i]['sha1'] for i in g['ids']]
        for s in dec['stacks']:
            s['shas'] = [d.by_id[i]['sha1'] for i in s['ids']]
        photo_dupes.best_of_all(dec)
    elif a == 'group':
        photo_dupes.set_mode(str(body.get('sig')), body.get('mode'))
        dec = photo_dupes.decide(d)
        grp = next((g for g in dec['groups'] + dec['stacks'] if g['sig'] == body.get('sig')), None)
        if grp:
            photo_dupes.clear_items([d.by_id[i]['sha1'] for i in grp['ids']])
    elif a == 'item':
        sha = str(body.get('sha1') or '')
        dec = photo_dupes.decide(d)
        grp = next((g for g in dec['groups'] + dec['stacks'] if any(d.by_id[i]['sha1'] == sha for i in g['ids'])), None)
        if not grp:
            raise ValueError('that photo is in no group')
        if body.get('decision') == 'recycle':
            keep_after = [i for i in grp['keep'] if d.by_id[i]['sha1'] != sha]
            if not keep_after:
                raise ValueError('keep at least one photo of the group: choose Keep this on another one first')
        photo_dupes.set_item(sha, body.get('decision'))
    elif a == 'not':
        sha = str(body.get('sha1') or '')
        dec = photo_dupes.decide(d)
        grp = next((g for g in dec['groups'] + dec['stacks'] if any(d.by_id[i]['sha1'] == sha for i in g['ids'])), None)
        if not grp:
            raise ValueError('that photo is in no group')
        photo_dupes.not_duplicate(sha, [d.by_id[i]['sha1'] for i in grp['ids']])
        board.invalidate(job_id)
    elif a == 'undo_not':
        photo_dupes.undo_not_duplicate(str(body.get('sha1') or ''))
        board.invalidate(job_id)
    else:
        raise ValueError('action must be best_all, group, item, not or undo_not')
    invalidate(job_id)
    return {'dupes': dupes_view(job_id), 'totals': proposal(job_id)['totals']}


# ------------------------------------------------------------------ a custom category's live preview

def category_preview(job_id, name, description):
    """'This would take 46 photos': the photos a new category with this name and description would win, with samples."""
    import numpy as np
    from . import classify, providers
    name = (name or '').strip()
    description = (description or '').strip()
    if not name or len(description) < 3:
        raise ValueError('a name and a short description')
    if MODEL.C is None:
        raise ValueError('a preview needs the photo model (Settings → AI & Tools)')
    d = board.data(job_id)
    if d.V is None or not len(d.photos):
        return {'count': 0, 'samples': [], 'from': {}}
    prompts = classify.prompts_for(name, description)
    vecs = providers.embed_text(prompts, MODEL.space)
    c = np.mean(np.stack([vecs[p] for p in prompts]), axis=0)
    c = c / (np.linalg.norm(c) or 1)
    C = np.vstack([MODEL.C, c[None, :]]).astype(np.float32)
    logits = config.LOGIT_SCALE * (d.V @ C.T)
    if OTHER in MODEL.keys:
        logits[:, MODEL.keys.index(OTHER)] = -1e9
    P = classify.softmax(logits)
    win = P[:, -1]
    best_other = np.max(P[:, :-1], axis=1)
    hit = np.flatnonzero((win > best_other) & (win >= config.ZS_MIN_PROB))
    order = hit[np.argsort(-win[hit])]
    names = {k['key']: k['name'] for k in MODEL.categories}
    frm = Counter(names.get(d.photos[i]['category'], 'Unsure') for i in hit)
    return {'count': int(len(hit)), 'samples': [d.photos[i]['sha1'] for i in order[:8]], 'from': dict(frm.most_common(4))}
