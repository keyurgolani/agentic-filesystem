"""Places in words for event names (decision 7): the offline GeoNames city list, then Immich's city.

The list is a pinned download (manifests/tools.json, entry `geonames-cities1000`) the owner approves once in the app;
the installer puts `cities1000.txt` under data/tools. Nothing here reaches the network: until the list is installed,
reverse() answers None and names fall back to Immich's city (when that integration is on) or to dates.

Lookups use a k-d tree on unit vectors (scipy); among the places within 25 km the name is the one that balances
size and distance, so a lake photo is "South Lake Tahoe", not the hamlet 2 km away.
"""
import math
import os
import threading

import numpy as np

from . import db

ENTRY = 'geonames-cities1000'
FILE = 'cities1000.txt'
EARTH_KM = 6371.0088
_lock = threading.Lock()
_index = {'key': None, 'tree': None, 'rows': None}

# ISO 3166-1 alpha-2 -> short English name (the names GeoNames' countryInfo uses, shortened where common).
COUNTRIES = dict(x.split(':') for x in (
    'AD:Andorra|AE:United Arab Emirates|AF:Afghanistan|AG:Antigua and Barbuda|AL:Albania|AM:Armenia|AO:Angola|'
    'AR:Argentina|AT:Austria|AU:Australia|AW:Aruba|AZ:Azerbaijan|BA:Bosnia and Herzegovina|BB:Barbados|'
    'BD:Bangladesh|BE:Belgium|BF:Burkina Faso|BG:Bulgaria|BH:Bahrain|BI:Burundi|BJ:Benin|BM:Bermuda|BN:Brunei|'
    'BO:Bolivia|BR:Brazil|BS:Bahamas|BT:Bhutan|BW:Botswana|BY:Belarus|BZ:Belize|CA:Canada|CD:DR Congo|'
    'CF:Central African Republic|CG:Congo|CH:Switzerland|CI:Ivory Coast|CL:Chile|CM:Cameroon|CN:China|CO:Colombia|'
    'CR:Costa Rica|CU:Cuba|CV:Cape Verde|CY:Cyprus|CZ:Czechia|DE:Germany|DJ:Djibouti|DK:Denmark|DM:Dominica|'
    'DO:Dominican Republic|DZ:Algeria|EC:Ecuador|EE:Estonia|EG:Egypt|ER:Eritrea|ES:Spain|ET:Ethiopia|FI:Finland|'
    'FJ:Fiji|FO:Faroe Islands|FR:France|GA:Gabon|GB:United Kingdom|GD:Grenada|GE:Georgia|GH:Ghana|GI:Gibraltar|'
    'GL:Greenland|GM:Gambia|GN:Guinea|GR:Greece|GT:Guatemala|GU:Guam|GY:Guyana|HK:Hong Kong|HN:Honduras|'
    'HR:Croatia|HT:Haiti|HU:Hungary|ID:Indonesia|IE:Ireland|IL:Israel|IN:India|IQ:Iraq|IR:Iran|IS:Iceland|IT:Italy|'
    'JM:Jamaica|JO:Jordan|JP:Japan|KE:Kenya|KG:Kyrgyzstan|KH:Cambodia|KN:Saint Kitts and Nevis|KR:South Korea|'
    'KW:Kuwait|KY:Cayman Islands|KZ:Kazakhstan|LA:Laos|LB:Lebanon|LC:Saint Lucia|LI:Liechtenstein|LK:Sri Lanka|'
    'LR:Liberia|LS:Lesotho|LT:Lithuania|LU:Luxembourg|LV:Latvia|LY:Libya|MA:Morocco|MC:Monaco|MD:Moldova|'
    'ME:Montenegro|MG:Madagascar|MK:North Macedonia|ML:Mali|MM:Myanmar|MN:Mongolia|MO:Macao|MT:Malta|MU:Mauritius|'
    'MV:Maldives|MW:Malawi|MX:Mexico|MY:Malaysia|MZ:Mozambique|NA:Namibia|NC:New Caledonia|NE:Niger|NG:Nigeria|'
    'NI:Nicaragua|NL:Netherlands|NO:Norway|NP:Nepal|NZ:New Zealand|OM:Oman|PA:Panama|PE:Peru|PF:French Polynesia|'
    'PG:Papua New Guinea|PH:Philippines|PK:Pakistan|PL:Poland|PR:Puerto Rico|PS:Palestine|PT:Portugal|PY:Paraguay|'
    'QA:Qatar|RE:Reunion|RO:Romania|RS:Serbia|RU:Russia|RW:Rwanda|SA:Saudi Arabia|SC:Seychelles|SD:Sudan|SE:Sweden|'
    'SG:Singapore|SI:Slovenia|SK:Slovakia|SL:Sierra Leone|SM:San Marino|SN:Senegal|SO:Somalia|SR:Suriname|'
    'SV:El Salvador|SY:Syria|TC:Turks and Caicos|TH:Thailand|TJ:Tajikistan|TN:Tunisia|TO:Tonga|TR:Turkey|'
    'TT:Trinidad and Tobago|TW:Taiwan|TZ:Tanzania|UA:Ukraine|UG:Uganda|US:United States|UY:Uruguay|UZ:Uzbekistan|'
    'VA:Vatican City|VC:Saint Vincent|VE:Venezuela|VG:British Virgin Islands|VI:US Virgin Islands|VN:Vietnam|'
    'VU:Vanuatu|WS:Samoa|XK:Kosovo|YE:Yemen|ZA:South Africa|ZM:Zambia|ZW:Zimbabwe').split('|'))
# Countries whose GeoNames admin1 codes are the usual short state names ("CA", "NY").
SHORT_ADMIN1 = {'US', 'CA', 'AU'}


def haversine_km(a, b):
    """Great-circle distance in km between (lat, lon) pairs."""
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * EARTH_KM * math.asin(min(1.0, math.sqrt(h)))


def _unit(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], axis=-1)


def tools_dir():
    return os.environ.get('AFS_TOOLS_DIR', '/data/tools')


def list_path():
    """The installed city list (data/tools/geonames-cities1000/current/cities1000.txt), or None."""
    fp = os.path.join(tools_dir(), ENTRY, 'current', FILE)
    return fp if os.path.isfile(fp) else None


def installed():
    return list_path() is not None


def _load(fp):
    """Parse GeoNames' tab-separated dump: name, lat, lon, country, admin1, population."""
    names, lat, lon, cc, adm, pop = [], [], [], [], [], []
    with open(fp, encoding='utf-8') as f:
        for line in f:
            c = line.rstrip('\n').split('\t')
            if len(c) < 15:
                continue
            try:
                la, lo = float(c[4]), float(c[5])
            except ValueError:
                continue
            names.append(c[1])
            lat.append(la)
            lon.append(lo)
            cc.append(c[8])
            adm.append(c[10])
            try:
                pop.append(int(c[14] or 0))
            except ValueError:
                pop.append(0)
    return {'name': names, 'cc': cc, 'admin1': adm, 'lat': np.array(lat), 'lon': np.array(lon), 'pop': np.array(pop, dtype=np.int64)}


def _tree():
    fp = list_path()
    if not fp:
        return None, None
    st = os.stat(fp)
    key = (fp, st.st_size, st.st_mtime_ns)
    with _lock:
        if _index['key'] != key:
            from scipy.spatial import cKDTree
            rows = _load(fp)
            _index.update(key=key, rows=rows, tree=cKDTree(_unit(rows['lat'], rows['lon'])) if rows['name'] else None)
        return _index['tree'], _index['rows']


def place(name, cc, admin1=None, source='geonames'):
    return {'city': name, 'admin1': admin1 or None, 'cc': cc or None, 'country': COUNTRIES.get(cc or '', cc or None), 'source': source}


def reverse(lat, lon, radius_km=25.0):
    """The place a point is in or near: {city, admin1, cc, country, km} or None (no list installed, or the open sea)."""
    tree, rows = _tree()
    if tree is None:
        return None
    k = min(12, len(rows['name']))
    d, idx = tree.query(_unit(lat, lon), k=k)
    d = np.atleast_1d(d) * EARTH_KM   # chord ≈ arc at these distances
    idx = np.atleast_1d(idx)
    best, best_s = None, None
    for dist, i in zip(d, idx):
        if dist > radius_km:
            continue
        # Size against distance: a town of 20,000 at 8 km beats a hamlet of 1,000 at 2 km.
        s = math.log10(int(rows['pop'][i]) + 10) - dist / 8.0
        if best_s is None or s > best_s:
            best, best_s = (int(i), float(dist)), s
    if best is None:
        if d[0] > 150:
            return None
        best = (int(idx[0]), float(d[0]))
    i, dist = best
    out = place(rows['name'][i], rows['cc'][i], rows['admin1'][i] if rows['cc'][i] in SHORT_ADMIN1 else None)
    out['km'] = round(dist, 1)
    return out


# ------------------------------------------------------------------ a place-name service (the admin's choice)

_remote = {}            # (provider, lat, lon rounded) -> place or None
_remote_budget = {'t0': 0.0, 'n': 0}
REMOTE_PER_MINUTE = 60  # new lookups a minute, whatever the service allows: a library is named over time, not at once


def remote_reverse(provider, client, lat, lon):
    """A place from a place-name service (integrations/places.py), cached by its rounded point; None when the service
    has no answer, fails, or this minute's lookups are spent (the caller keeps what it has and tries again later)."""
    la, lo = client.point(lat, lon)
    key = (provider, la, lo)
    with _lock:
        if key in _remote:
            return _remote[key]
        now = __import__('time').time()
        if now - _remote_budget['t0'] > 60:
            _remote_budget.update(t0=now, n=0)
        if _remote_budget['n'] >= REMOTE_PER_MINUTE:
            return None
        _remote_budget['n'] += 1
    try:
        pl = client.reverse(la, lo)
    except Exception:
        return None
    if pl and pl.get('keep', True):   # a service whose terms say not to store its answers is asked again next time
        with _lock:
            if len(_remote) > 50000:
                _remote.clear()
            _remote[key] = pl
    return pl


# ------------------------------------------------------------------ cached places per photo (and Immich's city)

def cached(sha1s):
    """{sha1: place} already known (GeoNames or Immich)."""
    import json
    out = {}
    sha1s = list(sha1s)
    c = db.conn()
    for i in range(0, len(sha1s), 500):
        chunk = sha1s[i:i + 500]
        for r in c.execute(f'SELECT sha1, data FROM photo_places WHERE sha1 IN ({",".join("?" * len(chunk))})', chunk):
            out[r[0]] = json.loads(r[1])
    return out


def remember(rows):
    """rows: [(sha1, place, source)]"""
    import json
    with db.tx() as w:
        w.executemany('INSERT OR REPLACE INTO photo_places (sha1, data, source, created_at) VALUES (?, ?, ?, ?)',
                      [(s, json.dumps(p), src, db.now_ms()) for s, p, src in rows if p])


def immich_places(sha1s, limit=6):
    """Immich's city for a few photos it already has (by SHA-1), when the Immich integration is on. Best effort."""
    try:
        from . import integrations
        rows = integrations.rows('immich', states=('enabled',))
        if not rows:
            return {}
        hits = integrations.already_in(list(sha1s)[:limit])
        cl = integrations.client(rows[0])
    except Exception:
        return {}
    out = []
    for s, h in hits.items():
        if not h or not h.get('asset') or not hasattr(cl, 'place'):
            continue
        try:
            p = cl.place(h['asset'])
        except Exception:
            continue
        if p and p.get('city'):
            pl = place(p['city'], None, p.get('state'), source='immich')
            pl['country'] = p.get('country')
            out.append((s, pl, 'immich'))
    remember(out)
    return {s: p for s, p, _ in out}
