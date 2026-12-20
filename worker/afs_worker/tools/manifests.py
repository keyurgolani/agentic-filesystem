"""The trusted sources: manifests/models.json and manifests/tools.json (stdlib only).

An entry's hash (sha256 of its canonical JSON) is what a consent covers: change the entry and the
consent no longer applies. server/src/tools.js computes the same hash.
"""
import hashlib
import json
import os
import platform

_CACHE = {}


def manifest_dir():
    if os.environ.get('AFS_MANIFESTS_DIR'):
        return os.environ['AFS_MANIFESTS_DIR']
    here = os.path.dirname(os.path.abspath(__file__))
    d = here
    for _ in range(5):
        cand = os.path.join(d, 'manifests')
        if os.path.isfile(os.path.join(cand, 'models.json')):
            return cand
        d = os.path.dirname(d)
    return '/app/manifests'


def _load(name):
    fp = os.path.join(manifest_dir(), name)
    st = os.stat(fp)
    key = (fp, st.st_mtime_ns, st.st_size)
    if _CACHE.get(name, (None,))[0] != key:
        with open(fp, encoding='utf-8') as f:
            _CACHE[name] = (key, json.load(f))
    return _CACHE[name][1]


def models():
    return _load('models.json')['models']


def tools():
    return _load('tools.json')['tools']


def allowed_hosts():
    return list(_load('tools.json').get('allowed_hosts') or [])


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def entry_sha256(entry):
    return hashlib.sha256(canonical(entry).encode('utf-8')).hexdigest()


def find(entry_id):
    """(kind, entry) for an id in either manifest, or (None, None)."""
    for m in models():
        if m['id'] == entry_id:
            return 'model', m
    for t in tools():
        if t['id'] == entry_id:
            return 'tool', t
    return None, None


def this_platform():
    m = platform.machine().lower()
    return 'linux-arm64' if m in ('aarch64', 'arm64') else 'linux-amd64'


def download_size(kind, entry, plat=None):
    if kind == 'model':
        return sum(f['size'] for f in entry['files'])
    p = (entry.get('platforms') or {}).get(plat or this_platform()) or {}
    return p.get('size') or 0


def source_host(kind, entry, plat=None):
    from urllib.parse import urlparse
    if kind == 'model':
        return 'huggingface.co'
    p = (entry.get('platforms') or {}).get(plat or this_platform()) or {}
    return urlparse(p.get('url') or '').hostname or ''


def hf_url(entry, f):
    return f"https://huggingface.co/{entry['repo']}/resolve/{entry['revision']}/{f['path']}"


def recommendations(cap, cuda=None):
    """Manifest ids that would unlock a capability (models first), excluding ones marked recommend=false.
    cuda: whether ONNX Runtime can use a GPU here; when known, models built for this device come first (the CPU
    worker is offered SigLIP 2 Base/16-256 before the GPU's So400m)."""
    ms = [m for m in models() if cap in (m.get('unlocks') or []) and m.get('recommend', True)]
    if cuda is not None:
        want = 'cuda' if cuda else 'cpu'
        ms.sort(key=lambda m: 0 if m.get('device', want) == want else 1)
    out = [m['id'] for m in ms]
    out += [t['id'] for t in tools() if cap in (t.get('unlocks') or []) and t.get('recommend', True)]
    return out
