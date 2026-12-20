"""HTTP clients for Immich's machine-learning service (an optional provider, see providers/immich_ml.py)
and Ollama. Both are local services on the same network. Nothing here calls the internet.
"""
import base64
import http.client
import json
import threading
import time
import urllib.parse
import uuid

import numpy as np

from . import config

_local = threading.local()


class MLError(RuntimeError):
    pass


def _conn(base):
    """One keep-alive connection per thread and service."""
    cache = getattr(_local, 'conns', None)
    if cache is None:
        cache = _local.conns = {}
    c = cache.get(base)
    if c is None:
        u = urllib.parse.urlparse(base)
        c = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=config.ML_TIMEOUT)
        cache[base] = c
    return c


def _drop(base):
    c = getattr(_local, 'conns', {}).pop(base, None)
    if c:
        try:
            c.close()
        except Exception:
            pass


def _request(base, method, path, body=None, headers=None, retries=2):
    last = None
    for attempt in range(retries + 1):
        c = _conn(base)
        try:
            c.request(method, path, body=body, headers=headers or {})
            r = c.getresponse()
            data = r.read()
            if r.status >= 500 and attempt < retries:
                last = MLError(f'{base}{path}: HTTP {r.status}')
                time.sleep(1.5 * (attempt + 1))
                continue
            if r.status >= 400:
                raise MLError(f'{base}{path}: HTTP {r.status} {data[:200]!r}')
            return data
        except (ConnectionError, http.client.HTTPException, OSError) as e:
            _drop(base)
            last = MLError(f'{base}{path}: {e}')
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    raise last


def _multipart(fields, files):
    boundary = 'ao' + uuid.uuid4().hex
    out = []
    for k, v in fields.items():
        out.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n'.encode())
        out.append(v.encode() if isinstance(v, str) else v)
        out.append(b'\r\n')
    for k, (fname, data, ctype) in files.items():
        out.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"; filename="{fname}"\r\n'
            f'Content-Type: {ctype}\r\n\r\n'.encode()
        )
        out.append(data)
        out.append(b'\r\n')
    out.append(f'--{boundary}--\r\n'.encode())
    return b''.join(out), f'multipart/form-data; boundary={boundary}'


def _vec(s):
    v = np.asarray(json.loads(s) if isinstance(s, str) else s, dtype=np.float32)
    n = np.linalg.norm(v)
    return v / n if n > 0 else v


def predict_image(jpeg, faces=True):
    """Image embedding (unit length) and face boxes for one JPEG.

    Returns (vec, faces) where faces = [[x1, y1, x2, y2, score], ...] relative to the frame.
    """
    entries = {'clip': {'visual': {'modelName': config.CLIP_MODEL}}}
    if faces:
        entries['facial-recognition'] = {
            'detection': {'modelName': config.FACE_MODEL, 'options': {'minScore': config.FACE_MIN_SCORE}},
            'recognition': {'modelName': config.FACE_MODEL},
        }
    body, ctype = _multipart({'entries': json.dumps(entries)}, {'image': ('photo.jpg', jpeg, 'image/jpeg')})
    data = json.loads(_request(config.IMMICH_ML_URL, 'POST', '/predict', body, {'Content-Type': ctype}))
    vec = _vec(data['clip'])
    w = float(data.get('imageWidth') or 1)
    h = float(data.get('imageHeight') or 1)
    out = []
    for f in data.get('facial-recognition') or []:
        b = f.get('boundingBox') or {}
        out.append([
            round(b.get('x1', 0) / w, 4), round(b.get('y1', 0) / h, 4),
            round(b.get('x2', 0) / w, 4), round(b.get('y2', 0) / h, 4),
            round(float(f.get('score', 0)), 3),
        ])
    return vec, out


def embed_text_one(text):
    """One unit text embedding from the Immich ML text tower (no cache; providers caches by space)."""
    entries = {'clip': {'textual': {'modelName': config.CLIP_MODEL}}}
    body, ctype = _multipart({'entries': json.dumps(entries), 'text': text}, {})
    data = json.loads(_request(config.IMMICH_ML_URL, 'POST', '/predict', body, {'Content-Type': ctype}))
    return _vec(data['clip'])


def ml_ping():
    if not config.IMMICH_ML_URL:
        return False
    try:
        _request(config.IMMICH_ML_URL, 'GET', '/ping', retries=0)
        return True
    except Exception:
        return False


# ------------------------------------------------------------------ Ollama (optional vision tags)

def ollama_ps():
    data = json.loads(_request(config.OLLAMA_URL, 'GET', '/api/ps', retries=0))
    return data.get('models') or []


def gpu_busy():
    """A reason to wait, or None. Waits while another large model is loaded in Ollama."""
    try:
        models = ollama_ps()
    except Exception as e:
        return f'Ollama unreachable ({e})'
    for m in models:
        name = m.get('name') or m.get('model') or ''
        size = (m.get('size_vram') or m.get('size') or 0) / 1e9
        if name != config.VLM_MODEL and size >= config.VLM_BUSY_GB:
            return f'{name} is loaded ({size:.1f} GB)'
    return None


def vision_ask(folders):
    """(prompt, JSON schema) for three tags and a folder guess: the same question for every vision model."""
    schema = {
        'type': 'object',
        'properties': {
            'tags': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 3, 'maxItems': 3},
            'folder': {'type': 'string', 'enum': folders},
        },
        'required': ['tags', 'folder'],
    }
    prompt = (
        'Look at this photo. Reply with JSON only: exactly 3 short lowercase tags (1-2 words each) naming '
        'what is in it, and the one folder it belongs in, chosen from: ' + ', '.join(folders) + '.'
    )
    return prompt, schema


def vision_result(j, folders, model):
    """The answer checked: at most 3 short lowercase tags, and a folder only from the list."""
    j = j if isinstance(j, dict) else {}
    tags = [str(t).strip().lower()[:40] for t in j.get('tags', []) if str(t).strip()][:3]
    folder = j.get('folder') if j.get('folder') in folders else None
    return {'tags': tags, 'folder': folder, 'model': model}


def vision_tags(jpeg, folders):
    """Three lowercase tags and a folder guess from the local vision model (think off, JSON schema)."""
    prompt, schema = vision_ask(folders)
    body = json.dumps({
        'model': config.VLM_MODEL,
        'stream': False,
        'think': False,
        'format': schema,
        'keep_alive': '2m',
        'options': {'temperature': 0, 'num_predict': 120},
        'messages': [{'role': 'user', 'content': prompt, 'images': [base64.b64encode(jpeg).decode()]}],
    })
    data = json.loads(_request(config.OLLAMA_URL, 'POST', '/api/chat', body, {'Content-Type': 'application/json'}, retries=1))
    content = (data.get('message') or {}).get('content') or '{}'
    return vision_result(json.loads(content), folders, config.VLM_MODEL)
