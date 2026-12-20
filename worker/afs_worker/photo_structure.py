"""What photos have in common, and the folders they go into (PRODUCT.md §5.3-§5.4, WP-P2).

- facets(recs): date, events, places, people, camera, lens, content, kind and source, quality, orientation and the
  folders already there; each with counts and samples.
- compile(recs, levels, options): a stack of levels (Year -> Event -> Content ...) to a folder path per photo, with
  the global options (the event-name format, small groups to Other, the largest folder before it splits by date).
- tree(paths): the preview tree with counts; warnings() names orders that split events ("Month above Event splits
  3 trips across months").
- schemes(...): 2-4 ready structures for this library, scored from the facets, each saying why it fits.

`recs` are plain dicts (photo_org.records): id, sha1, size, taken, year, category, cat_name, event (or None), place,
home (near home or not), camera, make, lens, source, raw, faces, width, height, sharp, dir_rel.
"""
import math
import time
from collections import Counter, defaultdict

LEVELS = ('event', 'year', 'month', 'content', 'place', 'camera', 'source', 'people', 'type', 'fixed')
MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
SEASONS = {12: 'Winter', 1: 'Winter', 2: 'Winter', 3: 'Spring', 4: 'Spring', 5: 'Spring', 6: 'Summer', 7: 'Summer', 8: 'Summer',
           9: 'Autumn', 10: 'Autumn', 11: 'Autumn'}
DEFAULT_OPTIONS = {'name_format': 'place_month', 'small_to_other': 10, 'max_folder': 500, 'missing_date': 'Undated'}
TYPE_FOLDER = {'trip': 'Trips', 'outing': 'Outings', 'occasion': 'Occasions', 'day': 'Days'}
SOURCE_LABEL = {'camera': 'Camera photos', 'phone': 'Camera photos', 'screenshot': 'Screenshots', 'chat': 'Chats',
                'download': 'Saved from the web', 'edited': 'Edited', 'scan': 'Scans'}
PHONE_MAKERS = ('apple', 'samsung', 'google', 'oneplus', 'xiaomi', 'huawei', 'motorola', 'oppo', 'vivo', 'realme', 'nokia',
                'lg', 'htc', 'honor', 'asus', 'nothing', 'fairphone', 'poco', 'redmi', 'zte', 'lenovo', 'tecno', 'infinix')


def is_dedicated_camera(make, model, raw=False):
    """A camera rather than a phone: RAW, or a make that isn't a phone maker (Sony phones say Xperia or XQ-)."""
    if raw:
        return True
    if not make:
        return False
    m = make.lower()
    if any(m.startswith(p) for p in PHONE_MAKERS):
        return False
    if m.startswith('sony') and model and (model.upper().startswith(('XQ-', 'SO-', 'SOV')) or 'XPERIA' in model.upper()):
        return False
    return True


def camera_label(r):
    make, model = (r.get('make') or '').strip(), (r.get('model') or '').strip()
    if not model and not make:
        return None
    if make and model.lower().startswith(make.lower().split()[0]):
        return model
    if make.lower().startswith('apple') or make.lower().startswith('google'):
        return model or make
    return f'{make.split()[0].title() if make.isupper() else make.split()[0]} {model}'.strip()


# ------------------------------------------------------------------ the compiler

def _seg_event(L, opts):
    other = L.get('otherwise') or 'Everyday'
    group = L.get('group')
    by_year = L.get('by_year', bool(group))

    def f(r):
        e = r.get('event')
        if not e:
            return [(other, 'everyday', None)]
        out = []
        if group:
            out.append((group, 'events', None))
        if by_year:
            out.append((str(e['start'].year), 'year', None))
        out.append((e['folder'], 'event', {'event': e['id'], 'type': e['type'], 'ts': e['start'].timestamp()}))
        return out
    return f


def _seg_year(L, opts):
    g = L.get('granularity', 'year')
    missing = L.get('missing') or opts.get('missing_date') or 'Undated'

    def f(r):
        t = r.get('taken')
        if not t:
            return [(missing, 'missing', None)]
        if g == 'year_month':
            return [(f'{t:%Y-%m}', 'month', None)]
        if g == 'season':
            y = t.year + (1 if t.month == 12 else 0)
            return [(f'{y} {SEASONS[t.month]}', 'season', None)]
        if g == 'month_name':
            return [(MONTH_NAMES[t.month - 1], 'month', None)]
        return [(str(t.year), 'year', None)]
    return f


def _seg_month(L, opts):
    missing = L.get('missing') or opts.get('missing_date') or 'Undated'

    def f(r):
        t = r.get('taken')
        if not t:
            return [(missing, 'missing', None)]
        return [(f'{t.month:02d} {MONTH_NAMES[t.month - 1]}', 'month', None)]
    return f


def _seg_content(L, opts):
    return lambda r: [(r['cat_name'], 'content', {'category': r['category']})]


def _seg_place(L, opts):
    g = L.get('granularity', 'city')
    missing = L.get('missing') or 'No place'

    def f(r):
        p = r.get('place')
        if not p:
            return [(missing, 'missing', None)]
        if g == 'country':
            return [(p.get('country') or p.get('cc') or missing, 'place', None)]
        if g == 'home_away':
            return [('Home area' if r.get('home') else 'Away', 'place', None)]
        return [(p.get('city') or missing, 'place', None)]
    return f


def _seg_camera(L, opts):
    missing = L.get('missing') or 'No camera info'
    return lambda r: [(camera_label(r) or missing, 'camera' if camera_label(r) else 'missing', None)]


def _seg_source(L, opts):
    return lambda r: [(SOURCE_LABEL.get(r.get('source'), 'Camera photos'), 'source', None)]


def _seg_people(L, opts):
    return lambda r: [('With people' if r.get('faces') else 'Without people', 'people', None)]


def _seg_type(L, opts):
    other = L.get('otherwise') or 'Everyday'
    return lambda r: [(TYPE_FOLDER.get(r['event']['type'], 'Events'), 'type', None)] if r.get('event') else [(other, 'everyday', None)]


def _seg_fixed(L, opts):
    name = L.get('name') or 'Photos'
    return lambda r: [(name, 'fixed', None)]


SEGMENTERS = {'event': _seg_event, 'year': _seg_year, 'month': _seg_month, 'content': _seg_content, 'place': _seg_place,
              'camera': _seg_camera, 'source': _seg_source, 'people': _seg_people, 'type': _seg_type, 'fixed': _seg_fixed}
CATEGORICAL = {'content', 'place', 'camera', 'source', 'people'}


def check_levels(levels):
    if not isinstance(levels, list) or not 1 <= len(levels) <= 5:
        raise ValueError('a structure has 1 to 5 levels')
    for L in levels:
        if not isinstance(L, dict) or L.get('facet') not in LEVELS:
            raise ValueError(f'unknown level {L!r}: use one of {", ".join(LEVELS)}')
        for k in ('otherwise', 'group', 'missing', 'name'):
            v = L.get(k)
            if v is not None and (not isinstance(v, str) or not v.strip() or len(v) > 60 or '/' in v or '\\' in v):
                raise ValueError(f'{k} must be a folder name (no slashes)')
    return levels


def _x(extra):
    """A segment's extra (a dict) as a hashable tuple, so paths can key dicts; tree() turns it back."""
    return tuple(sorted(extra.items())) if isinstance(extra, dict) else extra


def compile(recs, levels, options=None):
    """{photo id: ((segment, kind, extra), ...)}: the folders, level by level, for every record."""
    opts = {**DEFAULT_OPTIONS, **(options or {})}
    check_levels(levels)
    groups = {(): list(recs)}
    for L in levels:
        seg = SEGMENTERS[L['facet']](L, opts)
        threshold = int(L.get('threshold') or 0)
        new = defaultdict(list)
        for prefix, items in groups.items():
            # "Only for groups over N photos": a smaller group stays flat at this level.
            if threshold and len(items) <= threshold and not (prefix and prefix[-1][1] == 'everyday'):
                new[prefix] += items
                continue
            buckets = defaultdict(list)
            for r in items:
                buckets[tuple((n, k, _x(e)) for n, k, e in seg(r))].append(r)
            small = int(opts.get('small_to_other') or 0)
            if L['facet'] in CATEGORICAL and small and len(buckets) > 1:
                merged = defaultdict(list)
                for k, rs in buckets.items():
                    if len(rs) < small and k[-1][0] != 'Other':
                        merged[(('Other', 'content' if L['facet'] == 'content' else L['facet'], _x({'category': 'other'})),)] += rs
                    else:
                        merged[k] += rs
                buckets = merged
            for k, rs in buckets.items():
                new[prefix + k] += rs
        groups = new
    big = int(opts.get('max_folder') or 0)
    if big:
        groups = _split_big(groups, big, opts)
    return {r['id']: prefix for prefix, rs in groups.items() for r in rs}


def _split_big(groups, big, opts):
    """A folder over `big` photos (not an event) splits by year, then by month."""
    out = defaultdict(list)
    for prefix, rs in groups.items():
        kinds = {k for _, k, _ in prefix}
        if len(rs) <= big or 'event' in kinds or 'month' in kinds:
            out[prefix] += rs
            continue
        by = defaultdict(list)
        if 'year' not in kinds:
            for r in rs:
                t = r.get('taken')
                by[prefix + ((str(t.year) if t else opts.get('missing_date') or 'Undated', 'year' if t else 'missing', None),)].append(r)
        else:
            for r in rs:
                t = r.get('taken')
                by[prefix + ((f'{t.month:02d} {MONTH_NAMES[t.month - 1]}' if t else 'Undated', 'month', None),)].append(r)
        for k, v in by.items():
            if len(v) > big and 'month' not in {x[1] for x in k} and any(x[1] == 'year' for x in k):
                for r in v:
                    t = r.get('taken')
                    out[k + ((f'{t.month:02d} {MONTH_NAMES[t.month - 1]}' if t else 'Undated', 'month', None),)].append(r)
            else:
                out[k] += v
    return out


def warnings(recs, levels):
    """Orders that split events: a date level finer than a year (or a camera) above the event level."""
    out = []
    names = [L['facet'] for L in levels]
    if 'event' not in names:
        return out
    ev_at = names.index('event')
    evs = {}
    for r in recs:
        if r.get('event'):
            evs.setdefault(r['event']['id'], (r['event'], []))[1].append(r)
    for i, L in enumerate(levels[:ev_at]):
        if L['facet'] in ('year', 'month'):
            g = L.get('granularity', 'year') if L['facet'] == 'year' else 'month'
            key = (lambda t: t.year) if g == 'year' else (lambda t: (t.year, t.month))
            split = [e for e, rs in evs.values() if len({key(r['taken']) for r in rs if r.get('taken')}) > 1]
            if split:
                trips = sum(1 for e in split if e['type'] == 'trip')
                what = f'{len(split)} {"trip" if trips == len(split) else "event"}{"s" if len(split) > 1 else ""}'
                unit = 'years' if g == 'year' else 'months'
                out.append({'level': i, 'text': f'{L["facet"].title() if L["facet"] != "year" or g == "year" else "Month"} above Event splits {what} across {unit}',
                            'events': [e['id'] for e in split[:20]]})
        if L['facet'] == 'camera':
            split = [e for e, rs in evs.values() if len({camera_label(r) for r in rs}) > 1]
            if split:
                out.append({'level': i, 'text': f'Camera above Event splits {len(split)} event{"s" if len(split) > 1 else ""} across cameras',
                            'events': [e['id'] for e in split[:20]]})
    return out


def tree(paths, recs_by_id, root_name='', samples=8):
    """The nested folders with photo counts, sizes and sample SHA-1s. Node: {name, kind, extra, count, bytes, samples,
    children}."""
    root = {'name': root_name, 'kind': 'root', 'extra': None, 'count': 0, 'bytes': 0, 'samples': [], 'children': {}}
    for pid, path in paths.items():
        r = recs_by_id[pid]
        node = root
        node['count'] += 1
        node['bytes'] += r.get('size') or 0
        for seg, kind, extra in path:
            ch = node['children'].get(seg)
            if ch is None:
                ch = node['children'][seg] = {'name': seg, 'kind': kind, 'extra': dict(extra) if extra else None, 'count': 0, 'bytes': 0,
                                              'samples': [], 'children': {}}
            node = ch
            node['count'] += 1
            node['bytes'] += r.get('size') or 0
            if len(node['samples']) < samples:
                node['samples'].append(r['sha1'])
    return root


def order_children(node, order=None):
    """Children as a list, in a stable reading order: events and years newest first, Other last."""
    kids = list(node['children'].values())

    def key(c):
        k = c['kind']
        if k in ('year', 'season', 'month'):
            return (1, '', ''.join(chr(0x10FFFF - ord(ch)) for ch in c['name']))   # newest first
        if k == 'event':
            return (1, '', -(c['extra'] or {}).get('ts', 0))
        if c['name'] in ('Other', 'Undated', 'No place', 'No camera info'):
            return (3, '', c['name'])
        rank = (order or {}).get(c['name'])
        return (2, f'{rank:04d}' if rank is not None else '9999', c['name'].lower())
    return sorted(kids, key=key)


# ------------------------------------------------------------------ facets

def facets(recs, events, files_info=None, sample_n=6):
    """The cards of the Structure tab: each {key, title, total, rows: [{label, count, samples}], note}."""
    n = len(recs)

    def rows_of(counter, samples, limit=8):
        return [{'label': k, 'count': c, 'samples': samples.get(k, [])[:sample_n]} for k, c in counter.most_common(limit)]

    def collect(keyf):
        cnt, smp = Counter(), defaultdict(list)
        for r in recs:
            k = keyf(r)
            if k is None:
                continue
            cnt[k] += 1
            if len(smp[k]) < sample_n:
                smp[k].append(r['sha1'])
        return cnt, smp

    out = []
    years, ys = collect(lambda r: r['taken'].year if r.get('taken') else None)
    dated = sum(years.values())
    hours = Counter(_part_of_day(r['taken']) for r in recs if r.get('taken'))
    out.append({'key': 'year', 'title': 'Date', 'total': dated, 'summary': f'{dated:,} dated',
                'rows': [{'label': str(y), 'count': years[y], 'samples': ys[y][:sample_n]} for y in sorted(years)],
                'extra': {'parts_of_day': dict(hours), 'undated': n - dated,
                          'seasons': dict(Counter(SEASONS[r['taken'].month] for r in recs if r.get('taken')))}})
    in_ev = sum(1 for r in recs if r.get('event'))
    out.append({'key': 'event', 'title': 'Events', 'total': len(events), 'summary': f'{len(events)} · {in_ev:,} photos',
                'rows': [{'label': e['folder'], 'count': len(e['ids']), 'samples': e['sha1s'][:sample_n], 'event': e['id'], 'type': e['type']}
                         for e in sorted(events, key=lambda e: -len(e['ids']))[:8]],
                'extra': {'in_events': in_ev, 'everyday': n - in_ev,
                          'types': dict(Counter(e['type'] for e in events))}})
    located = sum(1 for r in recs if r.get('loc'))
    places, ps = collect(lambda r: ('Home area' if r.get('home') else (r.get('place') or {}).get('city')) if r.get('loc') else None)
    named = any((r.get('place') or {}).get('city') for r in recs)
    out.append({'key': 'place', 'title': 'Places', 'total': located, 'summary': f'{located:,} located', 'rows': rows_of(places, ps),
                'note': None if named or not located else 'Place names need the offline city list',
                'extra': {'countries': dict(Counter((r.get('place') or {}).get('country') for r in recs if (r.get('place') or {}).get('country')))}})
    with_people = sum(1 for r in recs if r.get('faces'))
    groups = sum(1 for r in recs if (r.get('faces') or 0) >= 3)
    people, pps = collect(lambda r: None if not r.get('faces') else ('Groups (3 or more)' if r['faces'] >= 3 else 'One or two people'))
    out.append({'key': 'people', 'title': 'People', 'total': with_people, 'summary': f'{with_people:,} with people',
                'rows': rows_of(people, pps), 'note': 'Names need face recognition, which isn’t set up: I can tell people are there, not who',
                'extra': {'groups': groups}})
    cams, cs = collect(lambda r: camera_label(r) or ('No camera info' if r.get('source') in ('chat', 'download') else None))
    out.append({'key': 'camera', 'title': 'Camera', 'total': len([c for c in cams if c != 'No camera info']), 'summary': f'{len(cams)} sources',
                'rows': rows_of(cams, cs), 'extra': {'dedicated': sum(1 for r in recs if is_dedicated_camera(r.get('make'), r.get('model'), r.get('raw')))}})
    lenses, ls = collect(lambda r: r.get('lens'))
    out.append({'key': 'lens', 'title': 'Lens', 'total': len(lenses), 'summary': f'{len(lenses)} lenses', 'rows': rows_of(lenses, ls)})
    cats, cas = collect(lambda r: r['cat_name'])
    out.append({'key': 'content', 'title': 'Content', 'total': len(cats), 'summary': f'{len(cats)} kinds', 'rows': rows_of(cats, cas, 12),
                'extra': {'colors': {r['cat_name']: r['category'] for r in recs}}})
    srcs, ss = collect(lambda r: SOURCE_LABEL.get(r.get('source'), 'Camera photos'))
    fi = files_info or {}
    out.append({'key': 'source', 'title': 'Kind and source', 'total': n, 'summary': f'{len(srcs)} kinds', 'rows': rows_of(srcs, ss),
                'extra': {'raw': sum(1 for r in recs if r.get('raw')), 'videos': fi.get('videos', 0), 'live': fi.get('live', 0)}})
    sharp = sorted(r.get('sharp') or 0 for r in recs)
    cut = sharp[len(sharp) // 20] if len(sharp) >= 40 else 0
    blurry = sum(1 for r in recs if (r.get('sharp') or 0) <= cut and cut > 0)
    dark = sum(1 for r in recs if (r.get('clip_lo') or 0) > 0.35)
    out.append({'key': 'quality', 'title': 'Quality', 'total': n, 'summary': f'{blurry + dark:,} to look at',
                'rows': [{'label': 'Blurry', 'count': blurry, 'samples': []}, {'label': 'Dark', 'count': dark, 'samples': []},
                         {'label': 'Duplicates', 'count': sum(1 for r in recs if r.get('dup')), 'samples': []}]})
    orient = Counter(('Portrait' if (r.get('height') or 0) > (r.get('width') or 0) * 1.05 else 'Landscape' if (r.get('width') or 0) > (r.get('height') or 0) * 1.05 else 'Square')
                     for r in recs if r.get('width'))
    out.append({'key': 'orientation', 'title': 'Orientation and size', 'total': n, 'summary': '',
                'rows': [{'label': k, 'count': v, 'samples': []} for k, v in orient.most_common()]})
    dirs, ds = collect(lambda r: r.get('dir_rel') or '(top level)')
    out.append({'key': 'folder', 'title': 'Folders already there', 'total': len(dirs), 'summary': f'{len(dirs)} folders', 'rows': rows_of(dirs, ds)})
    return out


def _part_of_day(t):
    h = t.hour
    return 'Morning' if 5 <= h < 12 else 'Afternoon' if 12 <= h < 17 else 'Evening' if 17 <= h < 22 else 'Night'


# ------------------------------------------------------------------ schemes

def _pct(x):
    return f'{round(100 * x)} %'


def scheme_catalog():
    """Every scheme: {id, title, levels, options}. The levels are what Use this structure saves."""
    return {
        'trip_occasion': {'title': 'By trip and occasion', 'levels': [
            {'facet': 'event', 'group': 'Events', 'by_year': True, 'otherwise': 'Everyday'}, {'facet': 'content', 'threshold': 60}]},
        'year_month': {'title': 'By year, then month', 'levels': [{'facet': 'year'}, {'facet': 'month'}]},
        'year_event': {'title': 'By year, then event', 'levels': [
            {'facet': 'year'}, {'facet': 'event', 'otherwise': 'Everyday'}, {'facet': 'content', 'threshold': 60}]},
        'shoots': {'title': 'Camera shoots apart', 'levels': [
            {'facet': 'event', 'group': 'Events', 'by_year': True, 'otherwise': 'Everyday'}, {'facet': 'content', 'threshold': 60}],
            'options': {'shoots': 'apart'}},
        'people': {'title': 'By people', 'levels': [{'facet': 'people'}, {'facet': 'year'}]},
        'place': {'title': 'By place', 'levels': [{'facet': 'fixed', 'name': 'Places'}, {'facet': 'place', 'granularity': 'country'},
                                                    {'facet': 'place', 'granularity': 'city'}]},
        'source': {'title': 'By source', 'levels': [{'facet': 'source'}, {'facet': 'year'}]},
        'keep_folders': {'title': 'Keep my folders', 'levels': None},
    }


def schemes(recs, events, keep_score=0.0, named_people=0, sample=None):
    """2-4 ready structures for this library, best first, each with why it fits and a sample path. The default
    (decision 4): By trip and occasion when 40 % or more of the photos are in events, else the best scoring one."""
    n = max(1, len(recs))
    in_ev = sum(1 for r in recs if r.get('event')) / n
    dated = sum(1 for r in recs if r.get('taken')) / n
    cam = sum(1 for r in recs if is_dedicated_camera(r.get('make'), r.get('model'), r.get('raw'))) / n
    raw = sum(1 for r in recs if r.get('raw'))
    located = sum(1 for r in recs if r.get('loc')) / n
    cities = {(r.get('place') or {}).get('city') for r in recs if (r.get('place') or {}).get('city')}
    shots = sum(1 for r in recs if r.get('source') in ('screenshot', 'chat', 'download')) / n
    people = sum(1 for r in recs if r.get('faces')) / n
    biggest = max(events, key=lambda e: len(e['ids'])) if events else None
    cand = []
    ex = (sample or {}).get
    cand.append(('trip_occasion', in_ev, in_ev >= 0.4,
                 f'{_pct(in_ev)} of your photos belong to {len(events)} event{"s" if len(events) != 1 else ""}. Apple and Google Photos lead with trips for the same reason.'
                 if events else 'No trips or occasions found yet, so everything would sit in Everyday.',
                 ex('trip_occasion'), {'value': in_ev, 'label': _pct(in_ev)}))
    cand.append(('year_month', dated * (0.9 if in_ev < 0.4 else 0.6), dated >= 0.9,
                 'A calendar, like Lightroom’s import or Mylio. Predictable, but a trip splits across months.' if events else
                 'A calendar, like Lightroom’s import or Mylio: every photo by when it was taken.',
                 ex('year_month'), {'value': dated, 'label': f'{_pct(dated)} dated'}))
    cand.append(('year_event', (dated + in_ev) / 2, True,
                 'Each year holds its events and the rest by what’s in them: a middle way between a calendar and albums.',
                 ex('year_event'), {'value': (dated + in_ev) / 2, 'label': _pct((dated + in_ev) / 2)}))
    if cam >= 0.1 or raw:
        n_cam = sum(1 for r in recs if is_dedicated_camera(r.get('make'), r.get('model'), r.get('raw')))
        cand.append(('shoots', min(1.0, cam * 2.5), cam >= 0.1,
                     f'Your {n_cam:,} photos from a dedicated camera{" (RAW)" if raw else ""} become dated shoots; phone photos go by event.',
                     ex('shoots'), {'value': cam, 'label': f'{n_cam:,} from cameras'}))
    if people >= 0.3:
        cand.append(('people', 0.0 if named_people < 3 else people, named_people >= 3,
                     'One folder per person, for family albums. Needs names for the people first: face recognition isn’t set up.'
                     if named_people < 3 else 'One folder per person, for family albums.', ex('people'),
                     {'value': people, 'label': 'needs names' if named_people < 3 else _pct(people)}))
    if located >= 0.4 and len(cities) >= 5:
        cand.append(('place', located * 0.8, True, f'{_pct(located)} of your photos have a place, across {len(cities)} towns and cities.',
                     ex('place'), {'value': located, 'label': f'{_pct(located)} located'}))
    if shots >= 0.3:
        cand.append(('source', shots, True, f'{_pct(shots)} are screenshots and pictures from chats or the web: camera photos apart from the rest.',
                     ex('source'), {'value': shots, 'label': _pct(shots)}))
    if keep_score >= 0.6:
        cand.append(('keep_folders', keep_score, True, 'Your folders already make sense: I only clean up copies and screenshots.',
                     ex('keep_folders'), {'value': keep_score, 'label': _pct(keep_score)}))
    cat = scheme_catalog()
    ranked = sorted(cand, key=lambda c: (not c[2], -c[1]))
    default = 'trip_occasion' if in_ev >= 0.4 else next((c[0] for c in ranked if c[2]), 'year_event')
    shown = [c for c in ranked if c[0] == default] + [c for c in ranked if c[0] != default]
    shown = shown[:4] if len(shown) > 2 else shown
    out = []
    for sid, score, ok, why, smp, fit in shown:
        s = cat[sid]
        out.append({'id': sid, 'title': s['title'], 'why': why, 'sample': smp or [], 'fit': {**fit, 'value': round(fit['value'], 3)},
                    'score': round(score, 3), 'available': bool(ok) or sid in ('year_event',), 'levels': s['levels'],
                    'options': s.get('options') or {}, 'default': sid == default})
    if biggest is not None:
        for o in out:
            o['biggest_event'] = biggest['folder']
    return {'schemes': out, 'default': default, 'stats': {'in_events': round(in_ev, 3), 'dated': round(dated, 3), 'cameras': round(cam, 3),
                                                          'located': round(located, 3), 'shots': round(shots, 3)}}


def timed(fn, *a, **kw):
    t = time.perf_counter()
    r = fn(*a, **kw)
    return r, round((time.perf_counter() - t) * 1000, 1)


def entropy(counts):
    tot = sum(counts)
    return -sum(c / tot * math.log2(c / tot) for c in counts if c) if tot else 0.0
