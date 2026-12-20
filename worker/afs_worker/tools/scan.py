"""What the worker can use (TOOLS.md §1-2): binaries in the image or data/tools, Python features, GPUs,
installed models, AI servers, and the capabilities still missing with the manifest entries that
would unlock them. Read-only: runs `--version` style probes and GET requests only.

Stored in <data>/tools.json; refreshed at start, every 24 h and on demand (Settings -> Tools,
`afs tools scan`).
"""
import json
import os
import re
import shutil
import subprocess
import time

from . import install as I
from . import manifests as M

BINARIES = [
    # id, command, version regex, what it unlocks
    ('ffprobe', ['ffprobe', '-version'], r'ffprobe version (\S+)', ['video.probe']),
    ('ffmpeg', ['ffmpeg', '-version'], r'ffmpeg version (\S+)', ['video.keyframes', 'audio.extract']),
    ('exiftool', ['exiftool', '-ver'], r'(\S+)', ['photos.metadata']),
    ('pdftotext', ['pdftotext', '-v'], r'pdftotext version (\S+)', ['extract.pdf']),
    ('tesseract', ['tesseract', '--version'], r'tesseract (\S+)', ['ocr.recognize']),
    ('pandoc', ['pandoc', '--version'], r'pandoc (\S+)', ['extract.office']),
    ('soffice', ['soffice', '--headless', '--version'], r'LibreOffice (\S+)', ['doc.convert']),
    ('nvidia-smi', ['nvidia-smi', '--version'], r'NVIDIA-SMI version\s*:\s*(\S+)', []),
]


def _path():
    extra = [os.path.join(I.tools_dir(), 'bin')]
    return os.pathsep.join(extra + os.environ.get('PATH', '').split(os.pathsep))


def _run(cmd, timeout=8):
    exe = shutil.which(cmd[0], path=_path())
    if not exe:
        return None, None
    try:
        r = subprocess.run([exe] + cmd[1:], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return exe, None
    return exe, (r.stdout or '') + (r.stderr or '')


def binaries():
    out = []
    for bid, cmd, rx, unlocks in BINARIES:
        exe, text = _run(cmd)
        if not exe:
            continue
        m = re.search(rx, text or '')
        src = 'app' if exe.startswith(I.tools_dir()) else 'image'
        out.append({'id': bid, 'path': exe, 'version': m.group(1) if m else None, 'unlocks': unlocks, 'source': src})
    try:
        import pyvips
        out.append({'id': 'libvips', 'path': None, 'version': f'{pyvips.version(0)}.{pyvips.version(1)}', 'unlocks': ['photos.decode'],
                    'source': 'image'})
    except Exception:
        pass
    return out


def python_features():
    out = {}
    try:
        import onnxruntime as ort
        out['onnxruntime'] = {'version': ort.__version__, 'providers': ort.get_available_providers()}
    except ImportError:
        out['onnxruntime'] = None
    try:
        import cv2
        out['opencv'] = {'version': cv2.__version__}
    except ImportError:
        out['opencv'] = None
    try:
        import tokenizers
        out['tokenizers'] = {'version': tokenizers.__version__}
    except ImportError:
        out['tokenizers'] = None
    return out


def gpus():
    exe, text = _run(['nvidia-smi', '--query-gpu=name,memory.total,memory.used,driver_version', '--format=csv,noheader,nounits'])
    out = []
    if exe and text:
        for line in text.strip().splitlines():
            parts = [p.strip() for p in line.split(',')]
            if len(parts) == 4 and parts[1].isdigit():
                out.append({'kind': 'nvidia', 'name': parts[0], 'memory_mb': int(parts[1]), 'used_mb': int(parts[2]), 'driver': parts[3]})
    if not out and os.path.exists('/dev/kfd'):
        out.append({'kind': 'amd', 'name': 'AMD GPU (/dev/kfd)', 'memory_mb': None, 'used_mb': None, 'driver': None})
    return out


def hardware():
    cores = os.cpu_count()
    mem = None
    try:
        with open('/proc/meminfo') as f:
            for line in f:
                if line.startswith('MemTotal:'):
                    mem = int(line.split()[1]) // 1024
                    break
    except OSError:
        pass
    return {'cpu_cores': cores, 'memory_mb': mem}


def servers():
    """AI servers the worker talks to (GET only): the Ollama and Immich ML the providers use, and every other
    enabled AI integration (WP25: detection lives in Settings -> Integrations now)."""
    from .. import config
    from .. import providers as P
    out = []
    o = P.OLLAMA
    if o.configured():
        pr = o.probe()
        out.append({'kind': 'ollama', 'base': config.OLLAMA_URL,
                    'ok': pr.get('ok'), 'version': pr.get('version'), 'detail': pr.get('detail'), 'models': o.models() if pr.get('ok') else []})
    im = P.IMMICH
    if im.configured():
        pr = im.probe()
        out.append({'kind': 'immich-ml', 'base': pr.get('url'), 'ok': pr.get('ok'), 'detail': pr.get('detail'), 'optional': True,
                    'notice': 'Optional adapter. InsightFace face models (antelopev2, buffalo_l): non-commercial research use only.'})
    try:
        from .. import integrations
        for r in integrations.rows(('ollama', 'openai-compat', 'openai-audio', 'tika', 'docling', 'gotenberg'), states=('enabled', 'degraded')):
            if (r.get('base_url') or '').rstrip('/') in (config.OLLAMA_URL, config.IMMICH_ML_URL):
                continue
            h = r.get('last_health') or {}
            out.append({'kind': r['kind'], 'base': r.get('base_url'), 'ok': h.get('ok'), 'version': h.get('version'),
                        'detail': h.get('error') or ('up' if h.get('ok') else 'not checked yet'), 'integration': r['id']})
    except Exception:
        pass
    return out


def scan(write_to=None):
    from .. import providers as P
    P.REGISTRY.invalidate()
    caps = P.capabilities()
    feats = python_features()
    gp = gpus()
    warnings = []
    onnx = feats.get('onnxruntime') or {}
    if gp and onnx and 'CUDAExecutionProvider' not in (onnx.get('providers') or []):
        warnings.append('A GPU is visible but ONNX Runtime has no CUDA provider: photos run on the CPU (build the gpu target).')
    for row in caps['capabilities'].values():
        ch = row.get('chosen') or {}
        if gp and ch.get('provider') == 'onnx-siglip2' and ch.get('device') == 'cpu':
            warnings.append(f"{row['cap']} runs on the CPU although a GPU is visible.")
    missing = [{'cap': c, 'recommendations': [_rec(i) for i in r.get('recommendations') or []]}
               for c, r in caps['capabilities'].items() if r.get('missing') and r.get('recommendations')]
    rep = {
        'at': int(time.time() * 1000), 'hardware': hardware(), 'gpus': gp, 'binaries': binaries(), 'python': feats,
        'installed': I.installed(), 'servers': servers(), 'capabilities': caps, 'missing': missing, 'warnings': warnings,
        'platform': M.this_platform(),
    }
    if write_to:
        tmp = write_to + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(rep, f)
        os.replace(tmp, write_to)
    return rep


def _rec(entry_id):
    kind, e = M.find(entry_id)
    return {'id': entry_id, 'kind': kind, 'title': e.get('title'), 'size': M.download_size(kind, e), 'licence': e.get('licence'),
            'source_host': M.source_host(kind, e), 'unlocks': e.get('unlocks'), 'entry_sha256': M.entry_sha256(e)}


def recommend(cap):
    from ..providers.registry import _cuda
    return [_rec(i) for i in M.recommendations(cap, cuda=_cuda())]
