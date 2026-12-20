"""Events first (PRODUCT.md §5.1, WP-P1): trips and occasions from time, distance from home, people and scenes.

detect(photos) turns a library into events and everyday photos, in five steps:
1. Time. Photos sorted by capture time split where a gap is longer than a locally adaptive threshold: the larger of
   3 h or K x the median of the neighbouring gaps, capped at 6 h so a sparse everyday stream never chains into one
   run. Night hours (22:00-08:00 local) count 0.3 of their length.
2. Place. Home is where the library has photos on the most distinct days (a ~5 km grid, refined to the points
   within 25 km). A run whose photos sit over 50 km from home is away. A jump of over 100 km inside a run with an
   hour or more between the photos (a flight, a long drive) splits it; runs away from home within 36 h of each other
   are one trip, however far apart (a road trip, a second city). Going home in between ends a trip; one or two
   photos at home in the middle of a trip (shared from someone else's phone) neither join it nor break it.
3. People and scenes. Neighbouring runs within 24 h merge when the people overlap (Jaccard >= 0.5 of known people,
   or the same mix of faces when nobody is named) and their scenes are alike (centroid cosine >= 0.8). A run whose
   scenes change sharply at a pause (indoor party, then the beach) splits there.
4. Size. A run is an event with >= 15 photos, or >= 8 with several people (a party); a run at home longer than
   three days is split by day first. Everything else is Everyday. Screenshots, documents and forwards never make or
   join events (classify.NOT_MOMENTS), and photos dated only by their file time stay out (copies keep no date).
5. Type: trip (away, at least one night), outing (away, same day), occasion (several people, or occasion tags),
   day (a big day at home).

Names (name_for) come from facts: "{Place} · {Mon YYYY}" when the place is known (GeoNames offline, Immich's city),
"{Occasion} · {Mon YYYY}", else "{Weekday} {D Mon} · {N} photos"; each with a confidence, and the local model may
polish a name (llm_name) from the same facts. Low confidence becomes a naming question (questions.P2).

Edits (apply_edits) are rules for the library: rename, merge, split (by day or at a photo), not an event, and photos
moved in or out. They match events by their photos, so a re-analysis keeps them.
"""
import datetime as dt
import hashlib
import json
import math
from collections import Counter

import numpy as np

from .classify import NOT_MOMENTS

P = {
    'min_gap_h': 3.0, 'k': 6.0, 'cap_h': 6.0, 'night_w': 0.3, 'night': (22, 8), 'window': 10,
    'away_km': 50.0, 'jump_km': 100.0, 'jump_gap_h': 1.0, 'trip_gap_h': 36.0, 'merge_h': 24.0,
    'people_j': 0.5, 'scene_cos': 0.8, 'split_cos': 0.7, 'split_gap_h': 0.75,
    'min_event': 15, 'min_party': 8, 'party_people': 3, 'home_days': 3, 'max_home_days': 3, 'max_trip_days': 45,
}
TYPES = ('trip', 'outing', 'occasion', 'day')
TYPE_WORD = {'trip': 'Trip', 'outing': 'Outing', 'occasion': 'Occasion', 'day': 'Day'}
OCCASIONS = [  # (word in a photo's tags, the occasion's name)
    ('birthday', 'Birthday'), ('wedding', 'Wedding'), ('bride', 'Wedding'), ('christmas', 'Christmas'),
    ('diwali', 'Diwali'), ('halloween', 'Halloween'), ('graduation', 'Graduation'), ('concert', 'Concert'),
    ('festival', 'Festival'), ('baby shower', 'Baby shower'), ('thanksgiving', 'Thanksgiving'), ('easter', 'Easter'),
    ('new year', 'New Year'), ('fireworks', 'Fireworks'), ('party', 'Party'), ('ceremony', 'Ceremony'),
]
MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']


def signature(sha1s):
    return hashlib.sha1('\n'.join(sorted(s for s in sha1s if s)).encode()).hexdigest()[:12]


def haversine_km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371.0088 * math.asin(min(1.0, math.sqrt(h)))


# ------------------------------------------------------------------ helpers

def night_hours(a, b, night=(22, 8)):
    """Hours of [a, b] that fall in the night window (local wall clock)."""
    start_h, end_h = night
    total = 0.0
    day = a.date() - dt.timedelta(days=1)
    while day <= b.date():
        n0 = dt.datetime.combine(day, dt.time(start_h))
        n1 = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(end_h))
        lo, hi = max(a, n0), min(b, n1)
        if hi > lo:
            total += (hi - lo).total_seconds() / 3600
        day += dt.timedelta(days=1)
    return total


def effective_gap_h(a, b, p=P):
    """A gap in hours with night hours counting `night_w` of their length (long gaps are not weighed)."""
    g = (b - a).total_seconds() / 3600
    if g <= 0 or g > 72:
        return g
    return g - (1 - p['night_w']) * night_hours(a, b, p['night'])


def _centroid(vecs):
    vs = [v for v in vecs if v is not None]
    if not vs:
        return None
    m = np.mean(np.stack(vs).astype(np.float32), axis=0)
    n = float(np.linalg.norm(m))
    return m / n if n > 0 else None


def _cos(a, b):
    if a is None or b is None:
        return None
    return float(a @ b)


def _loc(points):
    pts = [p for p in points if p]
    if not pts:
        return None
    return (float(np.median([p[0] for p in pts])), float(np.median([p[1] for p in pts])))


def find_home(photos, p=P):
    """(lat, lon) of the place with photos on the most distinct days, or None (too little location data)."""
    days = {}
    for ph in photos:
        g, t = ph.get('gps'), ph.get('taken')
        if not g or not t:
            continue
        days.setdefault((round(g[0] / 0.05), round(g[1] / 0.05)), set()).add(t.date())
    if not days:
        return None
    best = max(days, key=lambda k: (len(days[k]), k))
    if len(days[best]) < p['home_days']:
        return None
    # Refine: the median of every located photo within 25 km of the best cell.
    c = (best[0] * 0.05, best[1] * 0.05)
    near = [ph['gps'] for ph in photos if ph.get('gps') and haversine_km(c, ph['gps']) <= 25]
    return _loc(near) or c


# ------------------------------------------------------------------ segments

class Seg:
    """A run of photos (indices into the time-sorted list)."""
    __slots__ = ('idx', 'ps', '_c', '_loc', '_first', '_last')

    def __init__(self, idx, ps):
        self.idx = list(idx)
        self.ps = ps
        self._c = self._loc = self._first = self._last = Ellipsis

    def __len__(self):
        return len(self.idx)

    @property
    def start(self):
        return self.ps[self.idx[0]]['taken']

    @property
    def end(self):
        return self.ps[self.idx[-1]]['taken']

    @property
    def centroid(self):
        if self._c is Ellipsis:
            self._c = _centroid([self.ps[i].get('vec') for i in self.idx])
        return self._c

    @property
    def loc(self):
        if self._loc is Ellipsis:
            self._loc = _loc([self.ps[i].get('gps') for i in self.idx])
        return self._loc

    @property
    def first_loc(self):
        """Where the run starts: the median of its first located photos (one stray photo doesn't move it)."""
        return _loc([self.ps[i]['gps'] for i in self.idx if self.ps[i].get('gps')][:5])

    @property
    def last_loc(self):
        return _loc([self.ps[i]['gps'] for i in self.idx if self.ps[i].get('gps')][-5:])

    def faces(self):
        return [int(self.ps[i].get('faces') or 0) for i in self.idx]

    def people(self):
        """Known people (identities) in the run, or None when nobody is named."""
        names = set()
        known = False
        for i in self.idx:
            pp = self.ps[i].get('people')
            if pp is not None:
                known = True
                names |= set(pp)
        return names if known else None


def _split_by_time(ps, p=P):
    """Step 1: adaptive gaps."""
    n = len(ps)
    if n == 0:
        return []
    gaps = np.array([effective_gap_h(ps[i - 1]['taken'], ps[i]['taken'], p) for i in range(1, n)], dtype=np.float64)
    segs, cur = [], [0]
    w = p['window']
    for i in range(1, n):
        g = gaps[i - 1]
        lo, hi = max(0, i - 1 - w), min(len(gaps), i + w)
        neigh = np.concatenate([gaps[lo:i - 1], gaps[i:hi]])
        med = float(np.median(neigh)) if len(neigh) else 0.0
        thr = min(max(p['min_gap_h'], p['k'] * med), p['cap_h'])
        if g > thr:
            segs.append(cur)
            cur = []
        cur.append(i)
    segs.append(cur)
    return [Seg(s, ps) for s in segs]


def _split_jumps(segs, p=P):
    """A jump of over jump_km between consecutive located photos, an hour or more apart: a flight."""
    out = []
    for s in segs:
        cur, last = [], None
        for i in s.idx:
            g = s.ps[i].get('gps')
            if g and last is not None:
                pg, pt = last
                if haversine_km(pg, g) > p['jump_km'] and (s.ps[i]['taken'] - pt).total_seconds() >= p['jump_gap_h'] * 3600 and cur:
                    out.append(Seg(cur, s.ps))
                    cur = []
            if g:
                last = (g, s.ps[i]['taken'])
            cur.append(i)
        if cur:
            out.append(Seg(cur, s.ps))
    return out


def _away(seg, home, p=P):
    if home is None or seg.loc is None:
        return None
    return haversine_km(home, seg.loc) > p['away_km']


def _merge_trips(segs, home, p=P):
    """Step 2: consecutive away runs (36 h apart at most, not a 100 km jump) are one trip. A run with no location
    between two away runs of the same trip is part of it."""
    if home is None:
        return segs
    out, held = [], []
    for s in segs:
        if out:
            a = out[-1]
            gap_h = (s.start - a.end).total_seconds() / 3600
            # One or two photos at home in the middle of a trip (synced from someone else's phone) neither join the
            # trip nor break it: they are held aside and stay everyday photos.
            if _away(a, home, p) and _away(s, home, p) is False and len(s) <= 2 and gap_h <= p['trip_gap_h']:
                held.append(s)
                continue
            aw_a, aw_s = _away(a, home, p), _away(s, home, p)
            # Days away in a row are one trip, however far they are from each other (a road trip, a second city):
            # going home in between is what ends a trip (a run at home, or a gap of over 36 h).
            span_ok = (s.end - a.start).days <= p['max_trip_days']
            if gap_h <= p['trip_gap_h'] and span_ok and (aw_a and aw_s or (aw_a and aw_s is None and gap_h <= 24)
                                                         or (aw_s and aw_a is None and gap_h <= 24)):
                out[-1] = Seg(a.idx + s.idx, a.ps)
                continue
        out += held
        held = []
        out.append(s)
    out += held
    out.sort(key=lambda x: x.start)
    return out


def people_overlap(a, b, p=P):
    """True when two runs have the same people: named people by Jaccard, else the same mix of faces."""
    pa, pb = a.people(), b.people()
    if pa is not None and pb is not None and (pa or pb):
        return len(pa & pb) / max(1, len(pa | pb)) >= p['people_j']
    fa, fb = a.faces(), b.faces()
    sa = sum(1 for x in fa if x) / max(1, len(fa))
    sb = sum(1 for x in fb if x) / max(1, len(fb))
    if sa < 0.1 and sb < 0.1:
        return True     # nobody in either: the people don't disagree
    return sa >= 0.25 and sb >= 0.25


def scene_cos(a, b):
    return _cos(a.centroid, b.centroid)


def _merge_people_scenes(segs, home, p=P, decisions=None):
    """Step 3a: neighbouring runs within 24 h with the same people and alike scenes merge (one of them must be big
    enough to be an event, so everyday photos never chain). Close calls are recorded in `decisions`."""
    out = []
    for s in segs:
        if out:
            a = out[-1]
            gap_h = (s.start - a.end).total_seconds() / 3600
            big = max(len(a), len(s)) >= p['min_party'] and min(len(a), len(s)) >= 3
            if gap_h <= p['merge_h'] and big and _away(a, home, p) is not True and _away(s, home, p) is not True:
                c = scene_cos(a, s)
                ppl = people_overlap(a, s, p)
                merge = c is not None and c >= p['scene_cos'] and ppl
                if decisions is not None and min(len(a), len(s)) >= p['min_party'] and c is not None and (abs(c - p['scene_cos']) < 0.1 or (ppl and c < p['scene_cos'])):
                    decisions.append({'a': [a.ps[i]['sha1'] for i in a.idx], 'b': [s.ps[i]['sha1'] for i in s.idx],
                                      'merged': merge, 'cos': round(c, 3), 'gap_h': round(gap_h, 1), 'people': ppl})
                if merge:
                    out[-1] = Seg(a.idx + s.idx, a.ps)
                    continue
        out.append(s)
    return out


def _split_scenes(segs, home=None, p=P, depth=2):
    """Step 3b: split a big run at a pause where its scenes change sharply. A trip (away from home) is one by its
    place: its days look different (a lake, then a city) without being two events."""
    out = []
    for s in segs:
        out += [s] if _away(s, home, p) else _split_one(s, p, depth)
    return out


def _split_one(s, p, depth):
    m = p['min_party']
    if depth <= 0 or len(s) < 2 * m:
        return [s]
    ps = s.ps
    gaps = [((ps[s.idx[k]]['taken'] - ps[s.idx[k - 1]]['taken']).total_seconds() / 3600, k) for k in range(m, len(s) - m + 1)]
    gaps = sorted((g for g in gaps if g[0] >= p['split_gap_h']), reverse=True)[:10]
    best = None
    for g, k in gaps:
        left = _centroid([ps[i].get('vec') for i in s.idx[max(0, k - 30):k]])
        right = _centroid([ps[i].get('vec') for i in s.idx[k:k + 30]])
        c = _cos(left, right)
        if c is not None and c < p['split_cos'] and (best is None or c < best[0]):
            best = (c, k)
    if not best:
        return [s]
    k = best[1]
    return _split_one(Seg(s.idx[:k], ps), p, depth - 1) + _split_one(Seg(s.idx[k:], ps), p, depth - 1)


def _split_long_home(segs, home, p=P):
    """A run at home (or of unknown place) longer than max_home_days is everyday life, not one event: by day."""
    out = []
    for s in segs:
        away = _away(s, home, p)
        if away is True or (s.end - s.start).days < p['max_home_days'] or (away is None and _coherent_days(s, p)):
            out.append(s)
            continue
        cur, day = [], None
        for i in s.idx:
            d = s.ps[i]['taken'].date()
            if cur and d != day:
                out.append(Seg(cur, s.ps))
                cur = []
            day = d
            cur.append(i)
        if cur:
            out.append(Seg(cur, s.ps))
    return out


def _coherent_days(s, p=P):
    """With no place to go by, a long run is one event only when every day looks like the day before."""
    days = {}
    for i in s.idx:
        days.setdefault(s.ps[i]['taken'].date(), []).append(s.ps[i].get('vec'))
    cents = [_centroid(v) for _, v in sorted(days.items())]
    if any(c is None for c in cents) or len(cents) < 2:
        return False
    return all(_cos(a, b) >= p['scene_cos'] for a, b in zip(cents, cents[1:]))


def is_party(seg, p=P):
    f = seg.faces()
    with_faces = sum(1 for x in f if x) / max(1, len(f))
    known = seg.people()
    many = (len(known) >= p['party_people']) if known else sum(1 for x in f if x >= p['party_people']) >= 2
    return many and with_faces >= 0.3


def is_event(seg, p=P):
    return len(seg) >= p['min_event'] or (len(seg) >= p['min_party'] and is_party(seg, p))


def occasion_of(photos):
    """The occasion most of an event's photos are tagged with (>= 15 %), or None."""
    cnt = Counter()
    for ph in photos:
        seen = set()
        for t in ph.get('tags') or []:
            low = t.lower()
            for word, name in OCCASIONS:
                if word in low and name not in seen:
                    seen.add(name)
                    cnt[name] += 1
    if not cnt:
        return None
    name, n = cnt.most_common(1)[0]
    return name if n >= max(2, 0.15 * len(photos)) else None


def type_of(seg, home, photos, p=P):
    away = _away(seg, home, p)
    if away:
        return 'trip' if seg.end.date() > seg.start.date() else 'outing'
    if is_party(seg, p) or occasion_of(photos):
        return 'occasion'
    return 'day'


# ------------------------------------------------------------------ the engine

def eligible(ph):
    """A photo can be in an event: a real capture date (not the file time) and a moment (not a screenshot...)."""
    return bool(ph.get('taken')) and ph.get('taken_src') != 'mtime' and ph.get('category') not in NOT_MOMENTS


def detect(photos, home=None, p=None, decisions=None):
    """photos: dicts with id, sha1, taken (naive local datetime), taken_src, gps ((lat, lon) or None), faces (count),
    vec (unit vector or None), category, tags, people (a set of names, or None when unknown).

    Returns {events: [event], everyday: [ids], excluded: [ids], home, close_calls: [...]}. Each event:
    {id, sig, ids (in time order), sha1s, start, end, type, loc, away_km, people, faces_share, occasion, centroid}.
    """
    p = {**P, **(p or {})}
    ps = sorted((ph for ph in photos if eligible(ph)), key=lambda ph: (ph['taken'], ph['id']))
    excluded = [ph['id'] for ph in photos if not eligible(ph)]
    if home is None:
        home = find_home(ps, p)
    close = [] if decisions is None else decisions
    segs = _split_by_time(ps, p)
    segs = _split_jumps(segs, p)
    segs = _merge_trips(segs, home, p)
    segs = _merge_people_scenes(segs, home, p, close)
    segs = _split_scenes(segs, home, p)
    segs = _split_long_home(segs, home, p)
    events, everyday = [], []
    for s in segs:
        if not is_event(s, p):
            everyday += [ps[i]['id'] for i in s.idx]
            continue
        events.append(make_event(s, home, p))
    return {'events': events, 'everyday': everyday, 'excluded': excluded, 'home': home, 'close_calls': close}


def make_event(seg, home, p=P):
    members = [seg.ps[i] for i in seg.idx]
    sha1s = [m['sha1'] for m in members]
    sig = signature(sha1s)
    faces = seg.faces()
    known = seg.people()
    loc = seg.loc
    return {
        'id': 'e' + sig, 'sig': sig, 'ids': [m['id'] for m in members], 'sha1s': sha1s,
        'start': seg.start, 'end': seg.end, 'type': type_of(seg, home, members, p), 'loc': loc,
        'away_km': round(haversine_km(home, loc)) if home and loc else None,
        'faces_share': round(sum(1 for x in faces if x) / max(1, len(faces)), 2),
        'people': sorted(known) if known else None,
        'max_faces': max(faces) if faces else 0,
        'occasion': occasion_of(members), 'centroid': seg.centroid,
    }


def rebuild(ev_ids, by_id, home, p=None):
    """An event from a list of photo ids (after a merge, a split or a move), with every field recomputed."""
    p = {**P, **(p or {})}
    ps = sorted((by_id[i] for i in ev_ids if i in by_id and by_id[i].get('taken')), key=lambda ph: (ph['taken'], ph['id']))
    if not ps:
        return None
    return make_event(Seg(range(len(ps)), ps), home, p)


# ------------------------------------------------------------------ edits (rules for this library)

def _overlap(a, b):
    a, b = set(a), set(b)
    return len(a & b) / max(1, min(len(a), len(b)))


def match(events, members, min_share=0.5):
    """The event whose photos are mostly the edit's photos (by SHA-1), or None."""
    best, best_s = None, 0.0
    for e in events:
        s = _overlap(e['sha1s'], members)
        if s >= min_share and s > best_s:
            best, best_s = e, s
    return best


def apply_edits(result, edits, by_id, sha_to_id):
    """Apply the owner's edits in order: merge, split, not an event, photo moves. Names are separate (names_for).
    edits: [{kind, members, ...}] (questions rules, oldest first). Returns the result with events rebuilt."""
    events = list(result['events'])
    everyday = list(result['everyday'])
    home = result['home']
    for e in edits:
        k = e['kind']
        if k == 'merge':
            parts = [ev for ev in events if _overlap(ev['sha1s'], e['members']) >= 0.5 and len(set(ev['sha1s']) & set(e['members'])) >= 0.5 * len(ev['sha1s'])]
            if len(parts) >= 2:
                ids = [i for ev in parts for i in ev['ids']]
                events = [ev for ev in events if ev not in parts]
                new = rebuild(ids, by_id, home)
                if new:
                    events.append(new)
        elif k == 'split':
            ev = match(events, e['members'])
            if not ev:
                continue
            ps = sorted((by_id[i] for i in ev['ids']), key=lambda ph: (ph['taken'], ph['id']))
            if e.get('by') == 'day':
                groups = {}
                for ph in ps:
                    groups.setdefault(ph['taken'].date(), []).append(ph['id'])
                parts = list(groups.values())
            else:
                at = sha_to_id.get(e.get('at'))
                cut = next((n for n, ph in enumerate(ps) if ph['id'] == at), None)
                if not cut:
                    continue
                parts = [[ph['id'] for ph in ps[:cut]], [ph['id'] for ph in ps[cut:]]]
            events.remove(ev)
            for ids in parts:
                new = rebuild(ids, by_id, home)
                if new:
                    events.append(new)
        elif k == 'not':
            ev = match(events, e['members'])
            if ev:
                events.remove(ev)
                everyday += ev['ids']
        elif k == 'move':
            ids = {sha_to_id[s] for s in e['members'] if s in sha_to_id}
            if not ids:
                continue
            target = match(events, e.get('target') or [], 0.5) if e.get('target') else None
            changed = []
            for ev in events:
                if ids & set(ev['ids']) and ev is not target:
                    changed.append((ev, [i for i in ev['ids'] if i not in ids]))
            for ev, rest in changed:
                events.remove(ev)
                if rest:
                    new = rebuild(rest, by_id, home)
                    if new:
                        events.append(new)
            everyday = [i for i in everyday if i not in ids]
            if target is not None:
                events.remove(target)
                new = rebuild(list(target['ids']) + [i for i in ids if i not in target['ids']], by_id, home)
                if new:
                    events.append(new)
            else:
                everyday += list(ids)
    events.sort(key=lambda ev: ev['start'])
    in_events = {i for ev in events for i in ev['ids']}
    everyday = [i for i in dict.fromkeys(everyday) if i not in in_events]
    return {**result, 'events': events, 'everyday': everyday}


# ------------------------------------------------------------------ names

def month_label(d):
    return f'{MONTHS[d.month - 1]} {d.year}'


def span_label(a, b):
    if a.date() == b.date():
        return f'{DAYS[a.weekday()]} {a.day} {MONTHS[a.month - 1]}'
    if (a.year, a.month) == (b.year, b.month):
        return f'{a.day}–{b.day} {MONTHS[a.month - 1]}'
    return f'{a.day} {MONTHS[a.month - 1]} – {b.day} {MONTHS[b.month - 1]}'


def dates_label(a, b):
    """'18–22 Jul 2024', 'Sat 9 Mar 2024'."""
    return f'{span_label(a, b)} {b.year}'


def place_of(ev, places):
    """The event's place in words from its photos' places: {city, admin1, country, cc, cities, share} or None."""
    ps = [places.get(s) for s in ev['sha1s']]
    ps = [x for x in ps if x and x.get('city')]
    if not ps:
        return None
    cities = Counter(x['city'] for x in ps)
    countries = Counter(x.get('country') for x in ps if x.get('country'))
    city, n = cities.most_common(1)[0]
    first = next(x for x in ps if x['city'] == city)
    return {'city': city, 'admin1': first.get('admin1'), 'cc': first.get('cc'), 'country': first.get('country'),
            'cities': [c for c, _ in cities.most_common(4)], 'share': round(n / len(ps), 2),
            'countries': [c for c, _ in countries.most_common(3)], 'located': len(ps), 'source': first.get('source')}


def name_for(ev, place=None):
    """(title, confidence, pattern) from the facts. The title is the name without the month: the format adds it."""
    if ev['type'] in ('trip', 'outing') and place:
        if place['share'] >= 0.6 or len(place['cities']) == 1:
            return place['city'], (0.85 if place['located'] >= 5 else 0.7), 'place'
        if place.get('countries') and len(place['countries']) == 1 and place['countries'][0]:
            return place['countries'][0], 0.7, 'place'
        return ' and '.join(place['cities'][:2]), 0.6, 'place'
    if ev.get('occasion'):
        return ev['occasion'], 0.55, 'occasion'
    if place and ev['type'] == 'occasion' and place.get('city') and ev.get('away_km') and ev['away_km'] > 20:
        return place['city'], 0.6, 'place'
    return None, 0.4, 'dates'


def full_name(ev, title, fmt='place_month', custom=False):
    """The folder name. fmt: place_month ('Lake Tahoe · Jul 2024') or date_first ('2024-07 Lake Tahoe').
    A name the owner typed is used as is (date_first still puts the month first)."""
    a = ev['start']
    if custom:
        return f'{a:%Y-%m} {title}' if fmt == 'date_first' else title
    if title is None:
        n = len(ev['ids'])
        if fmt == 'date_first':
            return f'{a:%Y-%m-%d} · {n} photos'
        return f'{span_label(a, ev["end"])} · {n} photos'
    return f'{a:%Y-%m} {title}' if fmt == 'date_first' else f'{title} · {month_label(a)}'


def facts(ev, place=None, top_tags=()):
    """What a name may be made from (and nothing else): for the local model and for the "why one event" line. The
    home town is no name for a party at home, so the place is left out for events close to home."""
    if place and not (ev.get('away_km') and ev['away_km'] > 50):
        place = None
    return {
        'type': ev['type'], 'start': ev['start'].isoformat(timespec='minutes'), 'end': ev['end'].isoformat(timespec='minutes'),
        'photos': len(ev['ids']), 'place': (place or {}).get('city'), 'region': (place or {}).get('admin1'),
        'country': (place or {}).get('country'), 'away_km': ev.get('away_km'), 'occasion': ev.get('occasion'),
        'people': ev.get('people') or None, 'with_people': ev.get('faces_share'), 'tags': list(top_tags)[:8],
    }


def facts_key(f):
    return hashlib.sha1(json.dumps(f, sort_keys=True, default=str).encode()).hexdigest()[:16]


NAME_SCHEMA = {'type': 'object', 'properties': {'title': {'type': 'string'}, 'confidence': {'type': 'number'}},
               'required': ['title', 'confidence']}


def llm_title(f, complete, model):
    """A short title from the facts through the local model (JSON schema), or None. The title must use only the facts:
    a place word not in them, a slash or a long answer is refused."""
    prompt = (
        'Name a photo album for these photos in 2 to 5 words, like "Lake Tahoe" or "Maya\'s birthday" or "Lisbon".\n'
        'Use ONLY these facts. Never invent a place, a person or an occasion that is not listed. If the facts name a place, '
        'prefer it. Do not include the month or the year: they are added separately.\n'
        f'Facts (JSON): {json.dumps(f, default=str)}\n'
        'Answer as JSON: {"title": "...", "confidence": 0.0-1.0}.'
    )
    try:
        r = complete(prompt, NAME_SCHEMA, model, temperature=0.2, max_tokens=60)
    except Exception:
        return None
    t = str((r or {}).get('title') or '').strip().strip('"').strip()
    if not t or len(t) > 40 or any(c in t for c in '/\\:*?"<>|') or '\n' in t:
        return None
    words = {w.strip(".,'’").lower() for w in t.split()}
    allowed = ' '.join(str(v) for v in (f.get('place'), f.get('region'), f.get('country'), f.get('occasion'),
                                        ' '.join(f.get('people') or []), ' '.join(f.get('tags') or []), f.get('type'))).lower()
    # A capitalised word that is not in the facts is an invented name: refuse.
    for w in t.split():
        core = w.strip(".,'’s").strip("'’")
        if core[:1].isupper() and core.lower() not in allowed and core.lower() not in {
                'trip', 'weekend', 'day', 'party', 'birthday', 'holiday', 'visit', 'outing', 'evening', 'family', 'friends',
                'dinner', 'lunch', 'picnic', 'hike', 'beach', 'park', 'garden', 'celebration', 'getaway', 'break', 'week', 'at', 'in', 'the', 'and'}:
            return None
    del words
    # The model only polishes: a title from a known place (away from home) can reach 0.75; anything else stays a guess
    # that Clarify asks about (with the title as the suggestion).
    cap = 0.75 if f.get('place') and f.get('away_km') and f['away_km'] > 50 else 0.55
    conf = max(0.0, min(cap, float((r or {}).get('confidence') or 0.5)))
    return t, conf
