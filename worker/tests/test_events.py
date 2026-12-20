"""The events engine (WP-P1): boundaries on a synthetic labelled library, time gaps, distance from home, people and
scenes, edits (merge, split, not an event, moves), names and their fallbacks."""
import datetime as dt
import random
import unittest

import numpy as np

from afs_worker import events as E

HOME = (37.77, -122.42)


def _unit(v):
    return v / np.linalg.norm(v)


class Lib:
    """A synthetic two-year library: everyday photos at home, trips far away, parties at home, day outings."""

    def __init__(self, seed=7, gps=True, dim=64):
        self.r = random.Random(seed)
        self.np = np.random.default_rng(seed)
        self.dim = dim
        self.photos = []
        self.truth = {}
        self.gps = gps
        self.n = 0
        self.bases = {}

    def base(self, key):
        if key not in self.bases:
            self.bases[key] = _unit(self.np.normal(size=self.dim))
        return self.bases[key]

    def add(self, t, loc, scene, faces=0, cat='nature', label=None, src='exif'):
        self.n += 1
        vec = _unit(self.base(scene) + 0.45 * _unit(self.np.normal(size=self.dim)))
        g = (loc[0] + self.np.normal(0, 0.01), loc[1] + self.np.normal(0, 0.01)) if self.gps and loc else None
        self.photos.append({'id': self.n, 'sha1': f'{self.n:040x}', 'taken': t, 'taken_src': src, 'gps': g, 'faces': faces,
                            'vec': vec.astype(np.float32), 'category': cat, 'tags': [], 'people': None})
        if label:
            self.truth[self.n] = label

    def everyday(self, start, days):
        for d in range(days):
            day = start + dt.timedelta(days=d)
            if self.r.random() > 0.45:
                continue
            for _ in range(self.r.randint(1, 3)):
                t = dt.datetime.combine(day, dt.time(self.r.randint(8, 20), self.r.randint(0, 59)))
                cat = self.r.choice(['food', 'pets', 'family', 'things', 'nature'])
                self.add(t, (HOME[0] + self.np.normal(0, 0.03), HOME[1] + self.np.normal(0, 0.03)), 'home-' + cat, self.r.randint(0, 2), cat)
            if self.r.random() < 0.1:   # a screenshot now and then: never part of anything
                self.add(dt.datetime.combine(day, dt.time(13, 0)), None, 'screens', 0, 'screenshots')

    def trip(self, key, start, days, loc):
        lat, lon = loc
        for d in range(days):
            day = start + dt.timedelta(days=d)
            lat += self.np.normal(0, 0.2)
            lon += self.np.normal(0, 0.2)
            t = dt.datetime.combine(day, dt.time(9, self.r.randint(0, 30)))
            for _ in range(self.r.randint(15, 40)):
                t += dt.timedelta(minutes=self.r.randint(2, 25))
                if t.hour >= 21:
                    break
                self.add(t, (lat, lon), key, self.r.randint(0, 3), self.r.choice(['nature', 'places', 'food', 'family']), key)

    def party(self, key, day):
        t = dt.datetime.combine(day, dt.time(18, 0))
        for _ in range(self.r.randint(25, 55)):
            t += dt.timedelta(minutes=self.r.randint(1, 9))
            self.add(t, HOME, key, self.r.choice([0, 3, 4, 5, 6]), 'family', key)

    def outing(self, key, day, loc):
        t = dt.datetime.combine(day, dt.time(10, 0))
        for _ in range(self.r.randint(18, 30)):
            t += dt.timedelta(minutes=self.r.randint(3, 15))
            self.add(t, loc, key, self.r.randint(0, 2), 'nature', key)


def build(gps=True, seed=7):
    lib = Lib(seed=seed, gps=gps)
    lib.everyday(dt.date(2023, 1, 1), 700)
    lib.trip('tahoe', dt.date(2023, 7, 18), 5, (38.94, -119.98))
    lib.trip('lisbon', dt.date(2024, 4, 2), 6, (38.72, -9.14))
    lib.trip('ny', dt.date(2023, 10, 5), 3, (40.71, -74.0))
    lib.trip('hawaii', dt.date(2024, 9, 20), 7, (19.9, -155.6))
    lib.party('bday', dt.date(2023, 3, 11))
    lib.party('xmas', dt.date(2023, 12, 24))
    lib.party('nye', dt.date(2023, 12, 31))
    lib.party('grad', dt.date(2024, 6, 8))
    lib.outing('napa', dt.date(2023, 5, 13), (38.3, -122.29))
    lib.outing('hmb', dt.date(2024, 1, 20), (37.46, -122.43))
    lib.outing('santacruz', dt.date(2024, 8, 3), (36.97, -122.03))
    # The everyday photos on trip days were taken at home before leaving: drop them so the truth is clean.
    trip_days = {p['taken'].date() for p in lib.photos if lib.truth.get(p['id']) in ('tahoe', 'lisbon', 'ny', 'hawaii', 'napa', 'hmb', 'santacruz')}
    party_eves = {p['taken'].date() for p in lib.photos if lib.truth.get(p['id']) in ('bday', 'xmas', 'nye', 'grad')}
    lib.photos = [p for p in lib.photos if p['id'] in lib.truth or (p['taken'].date() not in trip_days and
                                                                     not (p['taken'].date() in party_eves and p['taken'].hour >= 17))]
    return lib


def boundary_f1(photos, truth, events, tol=2):
    """F1 of event boundaries (first and last photo of each event, in time order), within `tol` photos."""
    order = [p['id'] for p in sorted((p for p in photos if E.eligible(p)), key=lambda p: (p['taken'], p['id']))]
    pos = {i: n for n, i in enumerate(order)}
    true_ev = {}
    for i, k in truth.items():
        true_ev.setdefault(k, []).append(pos[i])
    tb = [b for v in true_ev.values() for b in (min(v), max(v))]
    pb = [b for e in events for b in (min(pos[i] for i in e['ids']), max(pos[i] for i in e['ids']))]
    if not tb or not pb:
        return 0.0
    match_p = sum(1 for b in pb if any(abs(b - t) <= tol for t in tb))
    match_t = sum(1 for t in tb if any(abs(b - t) <= tol for b in pb))
    prec, rec = match_p / len(pb), match_t / len(tb)
    return 2 * prec * rec / (prec + rec) if prec + rec else 0.0


class TestDetect(unittest.TestCase):
    def test_boundary_f1_with_places(self):
        for seed in (7, 11, 23):
            lib = build(gps=True, seed=seed)
            r = E.detect(lib.photos)
            f1 = boundary_f1(lib.photos, lib.truth, r['events'])
            self.assertGreaterEqual(f1, 0.85, f'seed {seed}: F1 {f1:.2f}, {len(r["events"])} events')
            self.assertIsNotNone(r['home'])
            self.assertLess(E.haversine_km(r['home'], HOME), 10)

    def test_without_gps_time_people_and_scenes(self):
        lib = build(gps=False)
        r = E.detect(lib.photos)
        f1 = boundary_f1(lib.photos, lib.truth, r['events'])
        self.assertIsNone(r['home'])
        self.assertGreaterEqual(f1, 0.8, f'F1 {f1:.2f}')

    def test_types(self):
        lib = build(gps=True)
        r = E.detect(lib.photos)
        by_truth = {}
        for e in r['events']:
            k = Counter_mode([lib.truth.get(i) for i in e['ids']])
            by_truth[k] = e
        self.assertEqual(by_truth['tahoe']['type'], 'trip')
        self.assertEqual(by_truth['napa']['type'], 'outing')
        self.assertEqual(by_truth['bday']['type'], 'occasion')
        self.assertGreater(by_truth['lisbon']['away_km'], 5000)

    def test_screenshots_and_file_dates_never_make_events(self):
        base = dt.datetime(2024, 5, 1, 12)
        shots = [{'id': i, 'sha1': f'{i:040x}', 'taken': base + dt.timedelta(minutes=i), 'taken_src': 'exif', 'gps': None,
                  'faces': 0, 'vec': None, 'category': 'screenshots'} for i in range(1, 40)]
        copies = [{'id': 100 + i, 'sha1': f'{100 + i:040x}', 'taken': base + dt.timedelta(seconds=i), 'taken_src': 'mtime',
                   'gps': None, 'faces': 0, 'vec': None, 'category': 'nature'} for i in range(40)]
        r = E.detect(shots + copies)
        self.assertEqual(r['events'], [])
        self.assertEqual(len(r['excluded']), 79)


def Counter_mode(xs):
    from collections import Counter
    return Counter(x for x in xs if x).most_common(1)[0][0]


class TestGaps(unittest.TestCase):
    def mk(self, times, **kw):
        return [{'id': n + 1, 'sha1': f'{n + 1:040x}', 'taken': t, 'taken_src': 'exif', 'gps': kw.get('gps'),
                 'faces': kw.get('faces', 0), 'vec': None, 'category': 'nature'} for n, t in enumerate(times)]

    def test_night_counts_less(self):
        a = dt.datetime(2024, 7, 18, 21, 0)
        b = dt.datetime(2024, 7, 19, 9, 0)
        self.assertAlmostEqual(E.night_hours(a, b), 10.0)
        self.assertAlmostEqual(E.effective_gap_h(a, b), 12 - 0.7 * 10)

    def test_a_long_pause_splits_and_a_short_one_does_not(self):
        t0 = dt.datetime(2024, 3, 9, 10, 0)
        times = [t0 + dt.timedelta(minutes=5 * i) for i in range(20)]
        times += [times[-1] + dt.timedelta(hours=1, minutes=30) + dt.timedelta(minutes=5 * i) for i in range(20)]   # lunch
        times += [times[-1] + dt.timedelta(hours=26) + dt.timedelta(minutes=5 * i) for i in range(20)]             # next week
        r = E.detect(self.mk(times))
        self.assertEqual([len(e['ids']) for e in r['events']], [40, 20])

    def test_sparse_stream_never_chains(self):
        t0 = dt.datetime(2024, 1, 1, 12)
        times = [t0 + dt.timedelta(hours=5 * i) for i in range(200)]   # one photo every five hours for 40 days
        r = E.detect(self.mk(times))
        self.assertEqual(r['events'], [])

    def test_a_flight_splits_a_run(self):
        t0 = dt.datetime(2024, 4, 2, 8, 0)
        ps = self.mk([t0 + dt.timedelta(minutes=3 * i) for i in range(20)], gps=HOME)
        later = self.mk([t0 + dt.timedelta(hours=2, minutes=3 * i) for i in range(20)], gps=(38.72, -9.14))
        for n, p in enumerate(later):
            p['id'] = p['id'] + 100
            p['sha1'] = f'{p["id"]:040x}'
        r = E.detect(ps + later, home=HOME)
        self.assertEqual(len(r['events']), 2)
        self.assertEqual(r['events'][1]['type'], 'outing')

    def test_trip_days_merge_and_separate_trips_do_not(self):
        days = []
        for d in range(4):   # four days at Lake Tahoe
            t = dt.datetime(2024, 7, 18 + d, 10, 0)
            days += [(t + dt.timedelta(minutes=10 * i), (38.94, -119.98)) for i in range(18)]
        for d in range(2):   # then, 3 days later, two days in Los Angeles
            t = dt.datetime(2024, 7, 25 + d, 10, 0)
            days += [(t + dt.timedelta(minutes=10 * i), (34.05, -118.24)) for i in range(18)]
        ps = [{'id': n + 1, 'sha1': f'{n + 1:040x}', 'taken': t, 'taken_src': 'exif', 'gps': g, 'faces': 0, 'vec': None,
               'category': 'nature'} for n, (t, g) in enumerate(days)]
        r = E.detect(ps, home=HOME)
        self.assertEqual([(len(e['ids']), e['type']) for e in r['events']], [(72, 'trip'), (36, 'trip')])

    def test_a_road_trip_through_several_cities_is_one_trip(self):
        stops = [(37.33, -121.89), (36.6, -121.9), (35.28, -120.66), (34.42, -119.7)]   # 100-200 km a day, south
        rows = []
        for d, g in enumerate(stops):
            t = dt.datetime(2024, 6, 28, 9, 0) + dt.timedelta(days=d)
            rows += [(t + dt.timedelta(minutes=20 * i), g) for i in range(16)]
        ps = [{'id': n + 1, 'sha1': f'{n + 1:040x}', 'taken': t, 'taken_src': 'exif', 'gps': g, 'faces': 0, 'vec': None,
               'category': 'nature'} for n, (t, g) in enumerate(rows)]
        r = E.detect(ps, home=(47.6, -122.3))
        self.assertEqual([(len(e['ids']), e['type']) for e in r['events']], [(64, 'trip')])

    def test_a_stray_photo_at_home_does_not_break_a_trip(self):
        days = []
        for d in range(3):
            t = dt.datetime(2024, 7, 18 + d, 10, 0)
            days += [(t + dt.timedelta(minutes=10 * i), (38.94, -119.98)) for i in range(18)]
        days.append((dt.datetime(2024, 7, 19, 19, 0), HOME))   # someone at home shared one photo that evening
        days.sort()
        ps = [{'id': n + 1, 'sha1': f'{n + 1:040x}', 'taken': t, 'taken_src': 'exif', 'gps': g, 'faces': 0, 'vec': None,
               'category': 'nature'} for n, (t, g) in enumerate(days)]
        r = E.detect(ps, home=HOME)
        self.assertEqual([(len(e['ids']), e['type']) for e in r['events']], [(54, 'trip')])
        self.assertEqual(len(r['everyday']), 1)

    def test_a_party_with_few_photos_counts(self):
        t0 = dt.datetime(2024, 3, 9, 19, 0)
        r = E.detect(self.mk([t0 + dt.timedelta(minutes=10 * i) for i in range(9)], faces=4))
        self.assertEqual(len(r['events']), 1)
        self.assertEqual(r['events'][0]['type'], 'occasion')
        r = E.detect(self.mk([t0 + dt.timedelta(minutes=10 * i) for i in range(9)], faces=0))
        self.assertEqual(r['events'], [])


class TestPeopleAndScenes(unittest.TestCase):
    def setUp(self):
        self.rng = np.random.default_rng(3)

    def vec(self, base):
        return _unit(base + 0.3 * _unit(self.rng.normal(size=32))).astype(np.float32)

    def seq(self, start, n, base, people, step=8):
        return [{'taken': start + dt.timedelta(minutes=step * i), 'vec': self.vec(base), 'people': set(people), 'faces': len(people)} for i in range(n)]

    def finish(self, rows):
        for n, r in enumerate(rows):
            r.update(id=n + 1, sha1=f'{n + 1:040x}', taken_src='exif', gps=None, category='family')
        return rows

    def test_same_people_alike_scenes_merge_across_a_night(self):
        party = _unit(self.rng.normal(size=32))
        rows = self.seq(dt.datetime(2024, 3, 9, 19), 30, party, {'Maya', 'Sam', 'Alex'})
        rows += self.seq(dt.datetime(2024, 3, 10, 10), 20, party, {'Maya', 'Sam'})
        r = E.detect(self.finish(rows))
        self.assertEqual(len(r['events']), 1)

    def test_other_people_do_not_merge(self):
        party = _unit(self.rng.normal(size=32))
        rows = self.seq(dt.datetime(2024, 3, 9, 19), 30, party, {'Maya', 'Sam', 'Alex'})
        rows += self.seq(dt.datetime(2024, 3, 10, 10), 20, party, {'Jo', 'Kim', 'Lee'})
        r = E.detect(self.finish(rows))
        self.assertEqual(len(r['events']), 2)

    def test_a_sharp_change_of_scene_splits(self):
        indoor, beach = _unit(self.rng.normal(size=32)), _unit(self.rng.normal(size=32))
        rows = self.seq(dt.datetime(2024, 6, 1, 10), 20, indoor, set())
        rows += self.seq(dt.datetime(2024, 6, 1, 14), 20, beach, set())   # 1h30 later, somewhere else entirely
        r = E.detect(self.finish(rows), p={'min_gap_h': 3})
        self.assertEqual([len(e['ids']) for e in r['events']], [20, 20])

    def test_close_calls_are_recorded(self):
        base = _unit(self.rng.normal(size=32))
        other = _unit(base + 0.55 * _unit(self.rng.normal(size=32)))
        rows = self.seq(dt.datetime(2024, 3, 9, 19), 30, base, {'Maya', 'Sam'})
        rows += self.seq(dt.datetime(2024, 3, 10, 11), 20, other, {'Maya', 'Sam'})
        close = []
        E.detect(self.finish(rows), decisions=close)
        self.assertEqual(len(close), 1)
        self.assertEqual(len(close[0]['a']), 30)


class TestEdits(unittest.TestCase):
    def setUp(self):
        self.lib = build(gps=True)
        self.r = E.detect(self.lib.photos)
        self.by_id = {p['id']: p for p in self.lib.photos}
        self.sha = {p['sha1']: p['id'] for p in self.lib.photos}

    def ev(self, key, r=None):
        for e in (r or self.r)['events']:
            if Counter_mode([self.lib.truth.get(i) for i in e['ids']]) == key:
                return e
        return None

    def test_merge(self):
        a, b = self.ev('xmas'), self.ev('nye')
        out = E.apply_edits(self.r, [{'kind': 'merge', 'members': a['sha1s'] + b['sha1s']}], self.by_id, self.sha)
        self.assertEqual(len(out['events']), len(self.r['events']) - 1)
        merged = [e for e in out['events'] if set(a['ids']) <= set(e['ids'])][0]
        self.assertEqual(len(merged['ids']), len(a['ids']) + len(b['ids']))

    def test_split_by_day_and_at_a_photo(self):
        t = self.ev('tahoe')
        out = E.apply_edits(self.r, [{'kind': 'split', 'by': 'day', 'members': t['sha1s']}], self.by_id, self.sha)
        days = {self.by_id[i]['taken'].date() for i in t['ids']}
        self.assertEqual(len(out['events']), len(self.r['events']) - 1 + len(days))
        at = t['sha1s'][10]
        out = E.apply_edits(self.r, [{'kind': 'split', 'at': at, 'members': t['sha1s']}], self.by_id, self.sha)
        parts = [e for e in out['events'] if set(e['ids']) & set(t['ids'])]
        self.assertEqual(sorted(len(e['ids']) for e in parts), sorted([10, len(t['ids']) - 10]))

    def test_not_an_event_and_moves(self):
        n = self.ev('napa')
        out = E.apply_edits(self.r, [{'kind': 'not', 'members': n['sha1s']}], self.by_id, self.sha)
        self.assertTrue(set(n['ids']) <= set(out['everyday']))
        t, b = self.ev('tahoe'), self.ev('bday')
        move = t['sha1s'][:3]
        out = E.apply_edits(self.r, [{'kind': 'move', 'members': move, 'target': b['sha1s']}], self.by_id, self.sha)
        nb = [e for e in out['events'] if set(b['ids']) <= set(e['ids'])][0]
        self.assertEqual(len(nb['ids']), len(b['ids']) + 3)
        out = E.apply_edits(self.r, [{'kind': 'move', 'members': move, 'target': None}], self.by_id, self.sha)
        self.assertTrue({self.sha[s] for s in move} <= set(out['everyday']))

    def test_edits_survive_a_reanalysis(self):
        """Edits match events by their photos: a few new photos in the event don't lose them."""
        t = self.ev('tahoe')
        edit = {'kind': 'not', 'members': t['sha1s'][:-2]}
        out = E.apply_edits(self.r, [edit], self.by_id, self.sha)
        self.assertIsNone(self.ev('tahoe', out))


class TestNames(unittest.TestCase):
    def ev(self, **kw):
        e = {'ids': list(range(1, 213)), 'sha1s': [f'{i:040x}' for i in range(1, 213)], 'start': dt.datetime(2024, 7, 18, 9),
             'end': dt.datetime(2024, 7, 22, 18), 'type': 'trip', 'occasion': None, 'away_km': 280}
        e.update(kw)
        return e

    def test_place_month(self):
        e = self.ev()
        places = {s: {'city': 'South Lake Tahoe', 'admin1': 'CA', 'cc': 'US', 'country': 'United States'} for s in e['sha1s']}
        pl = E.place_of(e, places)
        title, conf, pat = E.name_for(e, pl)
        self.assertEqual(E.full_name(e, title), 'South Lake Tahoe · Jul 2024')
        self.assertEqual(E.full_name(e, title, 'date_first'), '2024-07 South Lake Tahoe')
        self.assertGreaterEqual(conf, 0.8)

    def test_fallbacks_without_places_or_a_model(self):
        e = self.ev(type='occasion', start=dt.datetime(2024, 3, 9, 16), end=dt.datetime(2024, 3, 9, 23), ids=list(range(88)))
        title, conf, pat = E.name_for(e, None)
        self.assertIsNone(title)
        self.assertEqual(E.full_name(e, title), 'Sat 9 Mar · 88 photos')
        self.assertLess(conf, 0.6)
        e['occasion'] = 'Birthday'
        self.assertEqual(E.full_name(e, E.name_for(e, None)[0]), 'Birthday · Mar 2024')

    def test_custom_names_are_kept(self):
        e = self.ev()
        self.assertEqual(E.full_name(e, "Maya's birthday weekend", custom=True), "Maya's birthday weekend")
        self.assertEqual(E.full_name(e, "Maya's birthday weekend", 'date_first', custom=True), "2024-07 Maya's birthday weekend")

    def test_the_model_may_not_invent_a_place(self):
        f = E.facts(self.ev(), {'city': 'South Lake Tahoe', 'admin1': 'CA', 'country': 'United States'})
        good = lambda *a, **k: {'title': 'Lake Tahoe trip', 'confidence': 0.9}
        bad = lambda *a, **k: {'title': 'Yosemite weekend', 'confidence': 0.9}
        self.assertEqual(E.llm_title(f, good, 'm'), ('Lake Tahoe trip', 0.75))
        # At home, the town is no name for a party: the facts leave it out, and a model's title stays a guess to ask about.
        home = E.facts(self.ev(type='occasion', away_km=0), {'city': 'San Francisco', 'admin1': 'CA', 'country': 'United States'})
        self.assertIsNone(home['place'])
        self.assertEqual(E.llm_title(home, lambda *a, **k: {'title': 'Birthday party', 'confidence': 0.9}, 'm'), ('Birthday party', 0.55))
        self.assertIsNone(E.llm_title(f, bad, 'm'))
        self.assertIsNone(E.llm_title(f, lambda *a, **k: {'title': 'a/b', 'confidence': 1}, 'm'))

    def test_occasion_from_tags(self):
        ps = [{'tags': ['a birthday cake with candles']} for _ in range(5)] + [{'tags': ['people']} for _ in range(10)]
        self.assertEqual(E.occasion_of(ps), 'Birthday')
        self.assertIsNone(E.occasion_of([{'tags': ['a lake']}] * 10))


if __name__ == '__main__':
    unittest.main()
