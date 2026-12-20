"""Integrations in the worker (INTEGRATIONS.md; docs/integrations.md).

The server owns the rows (found / enabled / ...), the keys and the protections; the worker:
- reads them (GET /api/v1/internal/integrations, cached 30 s) and builds clients, fetching a key only for an
  enabled row and keeping it in memory only while the client lives (10 min);
- checks health (the primary worker, every 5 min; 30 min after 3 failures) and reports owned roots;
- probes the network (GET only, known names and host.docker.internal, 1 s, at most 64) and finds markers
  (#snapshot, .zfs, .snapshots) on volume roots: `found` rows only;
- answers the applier's pre-flight (in use: seeding torrents, busy Syncthing folders) and the plan preview's
  facts (restorable from a snapshot, synced to devices, already in Immich or Paperless);
- runs opt-in writes: a rescan after an applied plan, send_to from an approved action plan.
Every service answer is untrusted data; it can only make plans more conservative.
"""
import json
import os
import re
import sqlite3
import threading
import time
import traceback

from .. import config, paths, web
from . import http
from .ai import Anthropic, Ollama, OpenAIAudio, OpenAICompat
from .archives import Immich, Paperless
from .base import KINDS, Client, to_host, within
from .extract import Docling, Gotenberg, Protected, Tika
from .media import Arr, Audiobookshelf, Jellyfin, Plex, Syncthing
from .places import GoogleGeocoding, Mapbox, Nominatim, Photon
from .speech import AssemblyAI, Deepgram
from .torrents import Deluge, QBittorrent, Transmission
from .vision import AzureVision, GoogleVision

CLIENTS = {
    'qbittorrent': QBittorrent, 'transmission': Transmission, 'deluge': Deluge,
    'radarr': Arr, 'sonarr': Arr, 'lidarr': Arr, 'whisparr': Arr, 'plex': Plex, 'jellyfin': Jellyfin, 'emby': Jellyfin,
    'audiobookshelf': Audiobookshelf, 'syncthing': Syncthing,
    'ollama': Ollama, 'openai-compat': OpenAICompat, 'openai-audio': OpenAIAudio,
    'tika': Tika, 'docling': Docling, 'gotenberg': Gotenberg,
    'immich': Immich, 'paperless': Paperless,
}
# Kinds without a client of their own speak a protocol (manifests/integrations.json `protocol`): one client per
# protocol, whichever vendor runs it (OpenAI, Gemini, Mistral, Groq, OpenRouter, ... all speak `openai`).
PROTOCOLS = {
    'ollama': Ollama, 'openai': OpenAICompat, 'openai-audio': OpenAIAudio, 'anthropic': Anthropic,
    'google-vision': GoogleVision, 'azure-vision': AzureVision, 'deepgram': Deepgram, 'assemblyai': AssemblyAI,
    'nominatim': Nominatim, 'photon': Photon, 'google-geocoding': GoogleGeocoding, 'mapbox': Mapbox,
}
# The capabilities connections offer to the provider registry (providers/integrations_ai.py).
OFFER_CAPS = {'llm.chat', 'vlm.chat', 'embed.text.doc', 'asr.transcribe', 'ocr.recognize', 'geo.reverse'}
_lock = threading.RLock()
_state = {'at': 0.0, 'data': None, 'error': None}
_clients = {}   # id -> (client, built_at)
_health_due = {}
CLIENT_TTL = 600


# ------------------------------------------------------------------ rows and protections

def state(max_age=30, fetch=None):
    """The server's view (rows without keys, protections), or the last one seen, or None."""
    with _lock:
        if _state['data'] is not None and time.time() - _state['at'] < max_age:
            return _state['data']
        if fetch is None and time.time() - _state.get('failed_at', 0) < 10:
            return _state['data']   # the server did not answer a moment ago: don't wait on it again
    try:
        data = (fetch or web.get)('/api/v1/internal/integrations')
    except Exception as e:
        with _lock:
            _state['error'] = f'{type(e).__name__}: {e}'
            _state['failed_at'] = time.time()
            return _state['data']
    with _lock:
        _state.update(at=time.time(), data=data, error=None)
    _sync_config(data)
    return data


def set_state(data):
    """Tests and the refresh route: take a view directly."""
    with _lock:
        _state.update(at=time.time(), data=data, error=None)
        _clients.clear()
    _sync_config(data)


def refresh():
    with _lock:
        _state['at'] = 0
        _clients.clear()
    return state()


def protections():
    return (state() or {}).get('protections') or {}


def rows(kind=None, states=None):
    out = []
    for r in (state() or {}).get('integrations') or []:
        if kind and r['kind'] != kind and not (isinstance(kind, (list, tuple, set)) and r['kind'] in kind):
            continue
        if states and r['state'] not in states:
            continue
        out.append(r)
    return out


def row(id_):
    return next((r for r in (state() or {}).get('integrations') or [] if r['id'] == id_), None)


def enabled_url(kind):
    """The base URL of the enabled instance of a kind (the .env one included), '' when none is enabled,
    or None when the server's rows are not known (callers fall back to their env setting)."""
    st = state(max_age=60)
    if st is None:
        return None
    hit = [r for r in st.get('integrations') or [] if r['kind'] == kind and r['state'] in ('enabled', 'degraded') and r.get('base_url')]
    return hit[0]['base_url'].rstrip('/') if hit else ''


_env_urls = {'ollama': config.OLLAMA_URL, 'immich-ml': config.IMMICH_ML_URL}


def _sync_config(data):
    """The providers read config.OLLAMA_URL and config.IMMICH_ML_URL: follow the integrations.
    - Immich ML is offered only while an immich-ml row is enabled (the .env one counts as enabled).
    - Ollama: the enabled row's address; '' when the .env one was disabled in the app; otherwise the
      setting's own value (its default, as before integrations)."""
    rows_ = (data or {}).get('integrations') or []

    def enabled(kind):
        hit = [r for r in rows_ if r['kind'] == kind and r['state'] in ('enabled', 'degraded') and r.get('base_url')]
        return hit[0]['base_url'].rstrip('/') if hit else None
    ml = enabled('immich-ml')
    config.IMMICH_ML_URL = ml or ''
    ol = enabled('ollama')
    if ol:
        config.OLLAMA_URL = ol
    elif any(r['kind'] == 'ollama' and r.get('found_by') == 'env' for r in rows_):
        config.OLLAMA_URL = ''
    else:
        config.OLLAMA_URL = _env_urls['ollama']
    try:
        from .. import providers
        providers.REGISTRY.invalidate()
    except Exception:
        pass


def key_for(inst):
    if not inst.get('has_key'):
        return None
    try:
        return (web.get(f"/api/v1/internal/integrations/{inst['id']}/secret") or {}).get('key')
    except Exception:
        return None


def client_class(kind):
    return CLIENTS.get(kind) or PROTOCOLS.get((KINDS.get(kind) or {}).get('protocol')) or Client


def offer_kinds():
    """Kinds whose connections offer capabilities to the registry (ready ones; planned ones have no client)."""
    return sorted(k for k, v in KINDS.items() if v.get('status', 'ready') == 'ready'
                  and any(p.get('cap') in OFFER_CAPS for p in v.get('provides') or []))


def client(inst_or_id, with_key=True):
    inst = row(inst_or_id) if isinstance(inst_or_id, str) else inst_or_id
    if not inst:
        return None
    with _lock:
        c = _clients.get(inst['id'])
        if c and time.time() - c[1] < CLIENT_TTL and c[0].inst.get('base_url') == inst.get('base_url'):
            return c[0]
    cls = client_class(inst['kind'])
    key = key_for(inst) if with_key and inst['state'] in ('enabled', 'degraded') else None
    cl = cls(inst, key)
    with _lock:
        _clients[inst['id']] = (cl, time.time())
    return cl


# ------------------------------------------------------------------ health (primary worker)

def local_kind(kind):
    """Kinds with no address by design (Docker mounts from the host scan, snapshot folders): no network check."""
    k = KINDS.get(kind) or {}
    if k.get('where') == 'cloud' or kind in CLIENTS or k.get('protocol') in PROTOCOLS:
        return False
    return not k.get('ports') and not (k.get('health') or {}).get('path')


def local_health(inst):
    """The check for an address-less kind, on what the app already has (no network probe)."""
    ev = inst.get('evidence') or {}
    if inst['kind'] == 'docker-mounts':
        n, cs = ev.get('roots_count'), ev.get('containers')
        if n is None:
            return {'ok': False, 'error': 'no host scan yet: the applier service scans once a day (afs integrations scan on the host runs one now)'}
        return {'ok': True, 'detail': f'{n} folder{"" if n == 1 else "s"} that {cs if cs is not None else "your"} containers write, from the host scan'}
    marker = ev.get('marker') or next(iter(ev.get('paths') or []), None)
    if not marker:
        return {'ok': True, 'detail': 'nothing to reach: it only restricts plans'}
    try:
        n = len(os.listdir(paths.to_fs(marker)))
    except OSError as e:
        return {'ok': False, 'error': f'{marker}: {e.strerror or e}'}
    return {'ok': True, 'detail': f'{n} entr{"y" if n == 1 else "ies"} in {marker}'}


def check(id_, candidates=True):
    """Health of one row; tries the candidate addresses when the current one fails. Reports to the server.
    A kind with no address (Docker mounts, snapshots) is checked locally, without a network probe."""
    inst = row(id_)
    if not inst:
        return {'ok': False, 'error': 'no such integration'}
    if not inst.get('base_url') and local_kind(inst['kind']):
        report = local_health(inst)
        try:
            web.post(f'/api/v1/internal/integrations/{id_}/health', report)
        except Exception:
            pass
        return report
    tried = []
    urls = [inst.get('base_url')] + ([u for u in (inst.get('evidence') or {}).get('candidates') or [] if u != inst.get('base_url')] if candidates else [])
    h, base = {'ok': False, 'error': 'no address'}, None
    for u in [x for x in urls if x][:4]:
        cl = client({**inst, 'base_url': u})
        h = cl.health()
        tried.append(u)
        if h.get('ok'):
            base = u
            break
    report = {**h, 'base_url': base}
    k = KINDS.get(inst['kind'], {})
    if h.get('ok') and inst['state'] in ('enabled', 'degraded') and k.get('library') and inst.get('has_key'):
        try:
            report['owned_roots'] = client({**inst, 'base_url': base}).owned_roots()
        except http.HttpError as e:
            report = {'ok': False, 'error': f'root folders: {e}', 'status': e.status, 'base_url': base}
    try:
        web.post(f'/api/v1/internal/integrations/{id_}/health', report)
    except Exception:
        pass
    with _lock:
        _clients.pop(id_, None)
    return report


def health_loop(stop=None):
    while not (stop and stop.is_set()):
        try:
            for r in rows(states=('enabled', 'degraded')):
                due = _health_due.get(r['id'], 0)
                if time.time() < due:
                    continue
                h = check(r['id'])
                fails = 0 if h.get('ok') else ((r.get('last_health') or {}).get('failures') or 0) + 1
                _health_due[r['id']] = time.time() + (300 if fails < 3 else 1800)
        except Exception:
            traceback.print_exc()
        time.sleep(60)


# ------------------------------------------------------------------ discovery: network probes and markers

def probe(max_probes=64, timeout=1.0):
    """GET-only probes of known service names on the worker's networks and host.docker.internal. No credentials,
    no redirects off the LAN, signature-checked; findings are `found` rows."""
    from afs_apply.hostscan import signature
    known = {r.get('base_url') for r in rows()} | {u for r in rows() for u in ((r.get('evidence') or {}).get('candidates') or [])}
    todo = []
    for kind, k in KINDS.items():
        hp = (k.get('health') or {}).get('path')
        if not hp:
            continue
        for port in (k.get('ports') or [])[:2]:
            for name in (k.get('names') or [])[:2]:
                todo.append((kind, f'http://{name}:{port}', hp))
    findings, n = [], 0
    for kind, base, hp in todo:
        if n >= max_probes:
            break
        if base in known:
            continue
        n += 1
        try:
            r = http.request('GET', base + hp, inst='probe', timeout=timeout, raise_status=False, rate=50.0)
        except http.HttpError:
            continue
        if signature(kind, r.status, r.body, r.headers):
            host = base.split('//', 1)[1]
            findings.append({'kind': kind, 'fingerprint': f'net:{host}', 'base_url': base, 'evidence': {'probe': base + hp, 'status': r.status, 'candidates': [base]}})
    if findings:
        try:
            web.post('/api/v1/internal/integrations/found', {'source': 'net-probe', 'findings': findings})
        except Exception:
            pass
    return {'probed': n, 'found': [f['fingerprint'] for f in findings]}


SNAP_DIRS = (('#snapshot', 'synology-snapshot'), ('.zfs/snapshot', 'zfs-snapshot'), ('.snapshots', 'btrfs-snapshot'))


def snapshot_roots(root):
    """[(kind, snapshot dir)] at a volume root (listing only)."""
    out = []
    for rel, kind in SNAP_DIRS:
        d = os.path.join(paths.to_fs(root), rel)
        try:
            if os.path.isdir(d) and os.listdir(d):
                out.append((kind, os.path.join(root, rel)))
        except OSError:
            continue
    return out


def find_markers():
    """Snapshot folders on the volume roots and one level below (Synology shares) -> found rows."""
    findings = []
    roots = list(config.NAS_ROOTS)
    for r in roots:
        cands = [r]
        try:
            cands += [os.path.join(r, n) for n in sorted(os.listdir(paths.to_fs(r)))[:200] if not n.startswith(('#', '@', '.'))]
        except OSError:
            pass
        for c in cands[:200]:
            for kind, d in snapshot_roots(c):
                findings.append({'kind': kind, 'fingerprint': f'marker:{c}', 'evidence': {'marker': d, 'paths': [c]}})
    if findings:
        try:
            web.post('/api/v1/internal/integrations/found', {'source': 'marker', 'findings': findings[:200]})
        except Exception:
            pass
    return findings


# ------------------------------------------------------------------ facts cache (data/worker/facts.db)

_fdb = threading.local()
TTL = {'in_use': 60, 'snapshot': 3600, 'is_synced': 3600, 'already_in': 86400}


def _facts_db():
    c = getattr(_fdb, 'c', None)
    if c is None:
        c = sqlite3.connect(os.path.join(config.DATA_DIR, 'facts.db'), timeout=10, isolation_level=None)
        c.execute('PRAGMA journal_mode=WAL')
        c.execute('CREATE TABLE IF NOT EXISTS facts (path TEXT NOT NULL, cap TEXT NOT NULL, integration_id TEXT NOT NULL, value TEXT, '
                  'observed_at INTEGER NOT NULL, ttl_s INTEGER NOT NULL, PRIMARY KEY (path, cap, integration_id))')
        _fdb.c = c
    return c


def fact_get(path, cap, iid):
    r = _facts_db().execute('SELECT value, observed_at, ttl_s FROM facts WHERE path = ? AND cap = ? AND integration_id = ?', (path, cap, iid)).fetchone()
    if r and time.time() - r[1] < r[2]:
        return json.loads(r[0]) if r[0] else None, True
    return None, False


def fact_put(path, cap, iid, value):
    _facts_db().execute('INSERT OR REPLACE INTO facts VALUES (?, ?, ?, ?, ?, ?)', (path, cap, iid, json.dumps(value) if value is not None else None,
                                                                                  int(time.time()), TTL.get(cap, 3600)))


# ------------------------------------------------------------------ pre-flight: in use right now

def in_use(checks):
    """checks: [{integration, paths}] -> {results: {id: {available, error?, in_use: {path: reason}}}}. Live (60 s cache)."""
    out = {}
    for ch in (checks or [])[:20]:
        iid = ch.get('integration')
        inst = row(iid)
        ps = [p for p in ch.get('paths') or [] if isinstance(p, str)][:20000]
        if not inst or inst['state'] != 'enabled':
            out[iid] = {'available': False, 'error': 'not enabled'}
            continue
        if http.breaker_open(iid):
            out[iid] = {'available': False, 'error': 'failing; waiting before asking again'}
            continue
        try:
            got = client(inst).in_use(ps)
            out[iid] = {'available': True, 'in_use': {p: v for p, v in got.items()}}
        except (http.HttpError, OSError, ValueError, KeyError) as e:
            out[iid] = {'available': False, 'error': str(e)[:200]}
    return {'results': out}


# ------------------------------------------------------------------ plan facts: the preview's safety net and warnings

_SNAP_RE = re.compile(r'GMT([+-]\d{1,2})-(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})')
_snap_cache = {}


def _snapshots_at(root, kind_dir):
    """Snapshot names under a snapshot folder, newest first (cached 10 min)."""
    key = (root, kind_dir)
    hit = _snap_cache.get(key)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    d = os.path.join(paths.to_fs(root), kind_dir)
    try:
        names = [n for n in os.listdir(d) if not n.startswith('.')]
    except OSError:
        names = []
    if kind_dir == '.snapshots':
        names = [n for n in names if n.isdigit() and os.path.isdir(os.path.join(d, n, 'snapshot'))]
        names.sort(key=int, reverse=True)
    elif kind_dir == '#snapshot':
        names = sorted((n for n in names if _SNAP_RE.search(n)), key=lambda n: _SNAP_RE.search(n).groups()[1:], reverse=True)
    else:
        names.sort(key=lambda n: _SNAP_RE.search(n).groups()[1:] if _SNAP_RE.search(n) else (n,), reverse=True)
    _snap_cache[key] = (time.time(), names)
    return names


def _snap_label(name):
    m = _SNAP_RE.search(name)
    if m:
        return f'{m.group(2)}-{m.group(3)}-{m.group(4)} {m.group(5)}:{m.group(6)}'
    return name


def snapshot_root(p):
    """(root, snapshot folder, kind) for the nearest ancestor of p holding snapshots, or None."""
    vols = [r for r in config.NAS_ROOTS if within(p, r)]
    stop = max(vols, key=len) if vols else '/'
    a = os.path.dirname(p)
    while True:
        for rel, kind in SNAP_DIRS:
            d = os.path.join(paths.to_fs(a), rel)
            if os.path.isdir(d):
                return a, rel, kind
        if a == stop or a == '/' or not a:
            return None
        a = os.path.dirname(a)


def snapshot_fact(p, size=None, mtime=None):
    """{snapshot, label} when p is in a snapshot with the same size and modified time (folders: every file of a
    sample), else None."""
    got, fresh = fact_get(p, 'snapshot', 'markers')
    if fresh:
        return got
    sr = snapshot_root(p)
    val = None
    if sr:
        root, rel, kind = sr
        relp = p[len(root):].lstrip('/')
        try:
            st = os.lstat(paths.to_fs(p))
        except OSError:
            st = None
        for name in _snapshots_at(root, rel)[:4]:
            base = os.path.join(paths.to_fs(root), rel, name, 'snapshot' if rel == '.snapshots' else '', relp).replace('//', '/')
            try:
                sst = os.lstat(base)
            except OSError:
                continue
            if st is None:
                break
            if os.path.isdir(paths.to_fs(p)):
                if os.path.isdir(base) and _same_tree(paths.to_fs(p), base):
                    val = {'snapshot': name, 'kind': kind, 'label': f'Restorable from the snapshot of {_snap_label(name)}'}
                    break
                continue
            if sst.st_size == st.st_size and int(sst.st_mtime) == int(st.st_mtime):
                val = {'snapshot': name, 'kind': kind, 'label': f'Restorable from the snapshot of {_snap_label(name)}'}
                break
    fact_put(p, 'snapshot', 'markers', val)
    return val


def _same_tree(live, snap, sample=50):
    n = 0
    for d, dn, fn in os.walk(live):
        for f in fn:
            lp = os.path.join(d, f)
            sp = os.path.join(snap, os.path.relpath(lp, live))
            try:
                a, b = os.lstat(lp), os.lstat(sp)
            except OSError:
                return False
            if a.st_size != b.st_size or int(a.st_mtime) != int(b.st_mtime):
                return False
            n += 1
            if n >= sample:
                return True
    return True


def synced_fact(p):
    """{by, devices?, label} when p is inside a synced folder (Syncthing API when enabled, else markers)."""
    from ..units.builtin import sync_marker
    for inst in rows('syncthing', states=('enabled',)):
        try:
            got = client(inst).synced([p]).get(p)
        except (http.HttpError, OSError):
            got = None
        if got:
            return {'by': 'Syncthing', **got}
    a = p if os.path.isdir(paths.to_fs(p)) else os.path.dirname(p)
    vols = [r for r in config.NAS_ROOTS if within(p, r)]
    stop = max(vols, key=len) if vols else '/'
    while a:
        try:
            names = os.listdir(paths.to_fs(a))
        except OSError:
            names = []
        low = {n.lower() for n in names}
        who = sync_marker(low, low)
        if who:
            return {'by': who, 'folder': a, 'label': f'Synced by {who}: a move or recycle here repeats on every synced device'}
        if a == stop or a == '/':
            break
        a = os.path.dirname(a)
    return None


def plan_facts(ops, limit=2000):
    """The plan preview's facts: restorable from a snapshot (recycled items), synced folders (needs the admin's
    acknowledgement before Approve), already-archived copies. Bounded: at most `limit` items are checked."""
    recycled = [o for o in ops if o.get('op') == 'recycle' and isinstance(o.get('src'), str)][:limit]
    snap_hits, snap_names = 0, {}
    for o in recycled:
        f = snapshot_fact(o['src'])
        if f:
            snap_hits += 1
            snap_names[f['snapshot']] = snap_names.get(f['snapshot'], 0) + 1
    srcs = [o.get('src') or o.get('path') for o in ops if o.get('src') or o.get('path')][:limit]
    synced, seen = [], set()
    for p in srcs + [o.get('dst') for o in ops if o.get('dst')][:200]:
        top = os.path.dirname(p)
        if top in seen:
            continue
        seen.add(top)
        f = synced_fact(p)
        if f and not any(s.get('folder') == f.get('folder') and s.get('by') == f.get('by') for s in synced):
            synced.append(f)
        if len(synced) >= 10:
            break
    newest = max(snap_names, key=lambda n: (snap_names[n], n)) if snap_names else None
    snap = None
    if recycled:
        if snap_hits == len(recycled) and newest:
            snap = f"All {len(recycled):,} recycled item{'s are' if len(recycled) != 1 else ' is'} also in the snapshot of {_snap_label(newest)}"
        elif snap_hits:
            snap = f"{snap_hits:,} of {len(recycled):,} recycled items are also in the snapshot of {_snap_label(newest)}"
    return {'snapshot': {'checked': len(recycled), 'restorable': snap_hits, 'newest': newest, 'label': snap},
            'synced': synced, 'needs_ack': ['synced'] if synced else []}


# ------------------------------------------------------------------ already archived (badges)

def already_in(sha1s=(), paths_=()):
    """{sha1 or path: {in, label}} from the enabled Immich (by SHA-1) and Paperless (by SHA-256/MD5) rows."""
    out = {}
    for inst in rows('immich', states=('enabled',)):
        todo = []
        for s in sha1s:
            v, fresh = fact_get(s, 'already_in', inst['id'])
            if fresh:
                if v:
                    out[s] = v
            else:
                todo.append(s)
        for i in range(0, len(todo), 100):
            got = client(inst).already_in(todo[i:i + 100])
            for s in todo[i:i + 100]:
                fact_put(s, 'already_in', inst['id'], got.get(s))
                if got.get(s):
                    out[s] = got[s]
    for inst in rows('paperless', states=('enabled',)):
        todo = []
        for p in paths_:
            v, fresh = fact_get(p, 'already_in', inst['id'])
            if fresh:
                if v:
                    out[p] = v
            else:
                todo.append(p)
        for i in range(0, len(todo), 100):
            got = client(inst).already_in_paths(todo[i:i + 100])
            for p in todo[i:i + 100]:
                fact_put(p, 'already_in', inst['id'], got.get(p))
                if got.get(p):
                    out[p] = got[p]
    return out


# ------------------------------------------------------------------ remote extractors (WP26)

def extractors_for(ext):
    """Enabled remote extractors (with the content notice acknowledged) that read this extension, best first."""
    out = []
    for kind in ('docling', 'tika', 'gotenberg'):
        for inst in rows(kind, states=('enabled',)):
            cl = client(inst)
            if cl.allowed() and cl.handles(ext) and not http.breaker_open(inst['id']):
                out.append(cl)
    return out


def remote_extract(host_path, ext):
    """(how, text) from the first remote extractor that answers, or None. Protected files are never sent."""
    if paths.content_protected(host_path):
        return None
    for cl in extractors_for(ext):
        try:
            t = cl.extract(host_path)
        except Protected:
            return None
        except (http.HttpError, OSError, ValueError) as e:
            print(f'integrations: {cl.id} could not extract ({str(e)[:80]}); trying the next', flush=True)
            continue
        if t and t.strip():
            return cl.kind, t
    return None


# ------------------------------------------------------------------ writes: rescan after an applied plan, send_to

def notify_applied(plan_id, moves=None):
    """After a plan is applied: one rescan per opted-in library service and affected root (3 tries each)."""
    if moves is None:
        try:
            moves = (web.get(f'/api/v1/internal/plans/{plan_id}/moves') or {}).get('moves') or []
        except Exception:
            return []
    touched = sorted({os.path.dirname(p) for m in moves for p in (m.get('src'), m.get('dst')) if p})
    done = []
    for inst in rows(states=('enabled',)):
        if 'rescan' not in (inst.get('write_actions') or []) or inst.get('trust') != 'write':
            continue
        roots = [r['host_path'] for r in inst.get('owned_roots') or []]
        hits = sorted({r for r in roots for p in touched if within(p, r)})
        if not hits:
            continue
        cl = client(inst)
        for root in hits:
            err = None
            for attempt in range(3):
                try:
                    res = cl.act('rescan', {'paths': [p for p in touched if within(p, root)], 'root': root})
                    done.append({'integration': inst['id'], 'root': root, 'result': res})
                    err = None
                    break
                except http.HttpError as e:
                    err = str(e)[:200]
                    time.sleep(2 ** attempt)
            try:
                web.post(f"/api/v1/internal/integrations/{inst['id']}/log", {'action': 'rescan', 'plan': plan_id, 'detail': {'root': root, 'error': err}})
            except Exception:
                pass
    return done


def run_action_plan(ap_id):
    """Run an approved action plan (send_to): read each file read-only and upload it. Nothing on a volume changes."""
    try:
        d = web.get(f'/api/v1/internal/action-plans/{ap_id}')
    except Exception as e:
        return {'error': str(e)}
    ap = d.get('action_plan') or {}
    if not d.get('approved'):
        return {'error': 'not approved'}
    web.post(f'/api/v1/internal/action-plans/{ap_id}/result', {'state': 'running'})
    sent, problems = [], []
    for op in (ap.get('body') or {}).get('ops') or []:
        inst = row(op.get('integration'))
        if not inst or inst['state'] != 'enabled' or 'send_to' not in (inst.get('write_actions') or []):
            problems.append({'path': op.get('path'), 'error': 'send_to is not enabled'})
            continue
        try:
            r = client(inst).act('send_to', {'path': op['path'], 'sha1': op.get('sha1')})
            sent.append({'path': op['path'], **r})
        except (http.HttpError, OSError) as e:
            problems.append({'path': op.get('path'), 'error': str(e)[:200]})
    state_ = 'done' if not problems else ('partial' if sent else 'failed')
    result = {'sent': sent, 'problems': problems, 'archived': [s['path'] for s in sent if s.get('archived')]}
    web.post(f'/api/v1/internal/action-plans/{ap_id}/result', {'state': state_, 'result': result})
    return result


# ------------------------------------------------------------------ provider offers (WP25)

def ai_offers():
    """Offers from enabled connections (AI, text reading, transcription, place names) other than the Ollama the Ollama
    provider already serves. Cloud ones are local=False: the registry decides whether a use may have them."""
    out = []
    for inst in rows(offer_kinds(), states=('enabled',)):
        if inst['kind'] == 'ollama' and (inst.get('base_url') or '').rstrip('/') == config.OLLAMA_URL:
            continue
        try:
            for o in client(inst).offers():
                if o.get('cap') in OFFER_CAPS:
                    o['where'] = (KINDS.get(inst['kind']) or {}).get('where')
                    out.append(o)
        except (http.HttpError, OSError, ValueError) as e:
            out.append({'cap': None, 'provider': inst['id'], 'error': str(e)[:200]})
    return out
