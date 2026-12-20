"""AI providers behind one small interface. Feature code calls only these functions.

The registry (registry.py) holds the providers and picks one offer per capability:
- onnx-siglip2 (built-in, default): embed.image and embed.text, SigLIP 2 through ONNX Runtime;
- yunet (built-in): face.detect;
- immich-ml (optional, detect-only, never the default): embed.image, embed.text and face.detect
  in its own space, when AFS_IMMICH_ML_URL is set;
- ollama: llm.chat, vlm.chat, embed.text.doc; its /api/ps is the GPU tenancy signal;
- ppocr (built-in, wave 3): ocr.recognize, PP-OCR through ONNX Runtime once its download is approved;
- geonames (built-in): geo.reverse from the offline list;
- integrations: every enabled AI, text-reading, transcription or place-name connection (integrations/), on this
  machine, on the network or in the cloud. A cloud offer serves a use only when the admin chose it for that use, and
  every call that would reach one asks gate.may_send() about the items first; what isn't cleared stays local.

Photos keep one *active space* (photos.db meta `photos.space`): every analysis, prompt vector and
the trained head belong to one space, and vectors of different spaces are never compared. The
active space changes only when it holds no analyses yet, or when an embeddings.reembed job has
filled the new space (jobs_embed.py). Nothing installed means: rules only, everything else Unsure.
"""
import contextlib
import json
import threading

import numpy as np

from .. import config, db, ml
from . import gate
from .base import CAPABILITIES  # noqa: F401
from .ffmpeg import FFmpeg
from .geonames import GeoNames
from .immich_ml import ImmichML
from .immich_ml import space_id as immich_space  # noqa: F401
from .integrations_ai import IntegrationsAI
from .ollama import Ollama
from .onnx_siglip2 import OnnxSiglip2
from .ppocr import PPOCR
from .registry import Registry
from .yunet import YuNet

ONNX = OnnxSiglip2()
FACES = YuNet()
IMMICH = ImmichML()
OLLAMA = Ollama()
FFMPEG = FFmpeg()
INTEGRATIONS_AI = IntegrationsAI()
GEONAMES = GeoNames()
OCR = PPOCR()
REGISTRY = Registry([ONNX, FACES, FFMPEG, IMMICH, OLLAMA, INTEGRATIONS_AI, GEONAMES, OCR])


class NoProvider(RuntimeError):
    """No provider offers the capability: the feature degrades."""


# ------------------------------------------------------------------ spaces

def provider_for_space(sp):
    if not sp:
        return None
    if sp.startswith('immich:'):
        return IMMICH
    if sp.startswith('onnx:'):
        return ONNX
    return None


def resolved_space():
    """The space the registry would choose now for embed.image (None = no provider)."""
    o = REGISTRY.resolve('embed.image')
    return o.get('space_id') if o else None


def _space_count(sp):
    return db.conn().execute('SELECT count(*) FROM analyses WHERE model = ? AND prep = ? AND vec IS NOT NULL',
                             (sp, config.PREP_VERSION)).fetchone()[0]


def space():
    """The active photo space. Set on first use; it moves to a newly resolved space by itself only
    while the active one holds no analyses (otherwise an embeddings.reembed job moves it)."""
    cur = db.get_meta('photos.space')
    want = resolved_space()
    if cur is None:
        if want:
            db.set_meta('photos.space', want)
        return want
    if want and want != cur and _space_count(cur) == 0:
        db.set_meta('photos.space', want)
        return want
    return cur


def set_space(sp):
    db.set_meta('photos.space', sp)


def pending_space():
    """A newly resolved space waiting for a re-embed (or None)."""
    cur = db.get_meta('photos.space')
    want = resolved_space()
    return want if want and cur and want != cur else None


def space_ready(sp=None):
    sp = sp or space()
    p = provider_for_space(sp)
    if not p:
        return False
    if p is ONNX:
        return ONNX.entry_for_space(sp) is not None and ONNX.model(ONNX.entry_for_space(sp)['id']) is not None
    return IMMICH.configured()


# ------------------------------------------------------------------ embeddings

_about = threading.local()


@contextlib.contextmanager
def about(items, send='content'):
    """The items the calls inside are about, for a caller that hands a provider function on (structure clusters)."""
    prev = getattr(_about, 'v', None)
    _about.v = (list(items or []), send)
    try:
        yield
    finally:
        _about.v = prev


def route(cap, items=None, send='content', prefer=None):
    """The offer to use for one call about these items: the registry's choice, unless it is a cloud offer the gate does
    not clear them for; then the best local offer (or None)."""
    if items is None and getattr(_about, 'v', None):
        items, send = _about.v
    o = REGISTRY.resolve(cap, prefer=prefer)
    if o and not o.get('local', True) and not gate.may_send(items, send):
        o = REGISTRY.resolve(cap, prefer=prefer, cloud_ok=False)
    return o


def detect_faces(jpeg):
    """Face boxes from the chosen face.detect offer, or None when there is none. Faces never go to a cloud service."""
    o = REGISTRY.resolve('face.detect', cloud_ok=False)
    if not o:
        return None
    if o['provider'] == FACES.id:
        return FACES.detect(jpeg)
    if o['provider'] == IMMICH.id:
        return IMMICH.embed_image(jpeg, faces=True)[1]
    return None


def recognize_text(image, limit=None, path=None):
    """{'lines': [{text, conf, box}], w, h, ms, model} from the chosen ocr.recognize offer, or None when there is none.
    A text-reading service gets the image only when the gate clears `path` before OCR (an image that is not a
    document); otherwise the built-in reader reads it, or nothing does."""
    o = route('ocr.recognize', [path] if path else None, send='before_ocr')
    if not o:
        return None
    if o['provider'] == OCR.id:
        return OCR.recognize(image, entry_id=o['model'], limit=limit)
    cl = _integration_client(o)
    if cl is None or not hasattr(cl, 'recognize'):
        return None
    out = cl.recognize(_as_jpeg(image))
    if limit:
        out['lines'] = out['lines'][:limit]
    out['model'] = f"{o['provider']}/{o['model']}"
    return out


def _as_jpeg(image):
    """JPEG bytes for a service: an RGB array or a PIL image, at most 2048 px on the long side."""
    import io

    from PIL import Image
    im = image if isinstance(image, Image.Image) else Image.fromarray(np.asarray(image).astype('uint8'))
    im = im.convert('RGB')
    if max(im.size) > 2048:
        im.thumbnail((2048, 2048))
    buf = io.BytesIO()
    im.save(buf, format='JPEG', quality=90)
    return buf.getvalue()


def ocr_model():
    """The id of the OCR model in use (a cache key: a new model reads again), or None. A text-reading service counts
    as provider/model."""
    o = REGISTRY.resolve('ocr.recognize')
    if not o:
        return None
    return o['model'] if o['provider'] == OCR.id else f"{o['provider']}/{o['model']}"


def embed_image(jpeg, faces=True, sp=None):
    """(unit vector in the active space, faces [[x1, y1, x2, y2, score], ...]) for a JPEG."""
    sp = sp or space()
    p = provider_for_space(sp)
    if p is None:
        raise NoProvider('no image-embedding provider: install the built-in model in Settings -> Tools')
    if p is IMMICH:
        fo = REGISTRY.resolve('face.detect')
        immich_faces = faces and (fo is None or fo['provider'] == IMMICH.id)
        vec, fs = IMMICH.embed_image(jpeg, faces=immich_faces)
        if faces and not immich_faces:
            fs = detect_faces(jpeg) or []
        return vec, fs
    vec = ONNX.embed_images([jpeg], space=sp)[0]
    fs = (detect_faces(jpeg) or []) if faces else []
    return vec, fs


def embed_images(jpegs, sp, faces=False):
    """Batched image vectors in one space (shadow and re-embed jobs)."""
    p = provider_for_space(sp)
    if p is ONNX:
        V = ONNX.embed_images(list(jpegs), space=sp)
        fs = [(detect_faces(j) or []) if faces else [] for j in jpegs]
        return V, fs
    if p is IMMICH:
        out = [IMMICH.embed_image(j, faces=faces) for j in jpegs]
        return np.stack([v for v, _ in out]) if out else np.zeros((0, 1)), [f for _, f in out]
    raise NoProvider(f'no provider for space {sp}')


def embed_text(texts, sp=None):
    """{text: unit vector} in a space (default: the active one), cached in photos.db by (text, space)."""
    sp = sp or space()
    p = provider_for_space(sp)
    if p is None:
        raise NoProvider('no text-embedding provider for photos')
    c = db.conn()
    out, missing = {}, []
    for t in dict.fromkeys(texts):
        r = c.execute('SELECT vec FROM text_vecs WHERE text = ? AND model = ?', (t, sp)).fetchone()
        if r:
            out[t] = np.frombuffer(r[0], dtype=np.float16).astype(np.float32)
        else:
            missing.append(t)
    if missing:
        if p is ONNX:
            V = ONNX.embed_texts(missing, space=sp)
            got = list(zip(missing, V))
        else:
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=6) as ex:
                got = list(zip(missing, ex.map(lambda t: IMMICH.embed_texts([t])[0], missing)))
        with db.tx() as w:
            for t, v in got:
                w.execute('INSERT OR REPLACE INTO text_vecs (text, model, vec) VALUES (?, ?, ?)',
                          (t, sp, np.asarray(v, dtype=np.float16).tobytes()))
                out[t] = np.asarray(v, dtype=np.float32)
    return out


def available():
    sp_ok = bool(resolved_space() or db.get_meta('photos.space'))
    return {'image': sp_ok, 'text': sp_ok, 'faces': REGISTRY.resolve('face.detect') is not None,
            'llm': chat_ready('llm.chat'), 'ocr': ocr_model() is not None, 'space': db.get_meta('photos.space'), 'pending_space': pending_space()}


def ping():
    """The active image provider answers (the phase 1 `ml` health flag)."""
    p = provider_for_space(db.get_meta('photos.space') or resolved_space())
    if p is IMMICH:
        return ml.ml_ping()
    if p is ONNX:
        return ONNX.probe().get('ok', False)
    return False


def capabilities():
    st = REGISTRY.status()
    st['photos'] = {'space': db.get_meta('photos.space'), 'resolved': resolved_space(), 'pending': pending_space()}
    return st


# ------------------------------------------------------------------ GPU tenancy and local models (Ollama)

def _auto(cap):
    return REGISTRY.pin(cap) in ('auto', '')


def uses_main_ollama(cap):
    """Whether calls for this use go to the main Ollama (the auto choice with providers.ollama_url, or a pin on it)."""
    if _auto(cap):
        return bool(config.OLLAMA_URL)
    o = REGISTRY.resolve(cap)
    return bool(o and o['provider'] == OLLAMA.id)


def busy(model, cap='llm.chat'):
    """A reason to wait (another large model is loaded in the main Ollama), or None. Only when that Ollama serves the
    use (cap=None: always, for jobs that share its GPU)."""
    if cap and not uses_main_ollama(cap):
        return None
    try:
        models = ml.ollama_ps()
    except Exception:
        return None
    for m in models:
        name = m.get('name') or m.get('model') or ''
        size = (m.get('size_vram') or m.get('size') or 0) / 1e9
        if name != model and size >= config.VLM_BUSY_GB:
            return f'{name} is loaded ({size:.1f} GB)'
    return None


def chat_route(cap, model=None, items=None, send='content'):
    """How a llm.chat / vlm.chat call goes: ('ollama', None, model) for the main Ollama (the caller's model, unless the
    pin names one), ('integration', client, model) for a chosen connection, or None. A cloud connection only when the
    gate clears the items; otherwise the best local offer."""
    if _auto(cap) and config.OLLAMA_URL:
        return ('ollama', None, model)
    o = route(cap, items, send)
    if not o:
        return None
    if o['provider'] == OLLAMA.id:
        pin = REGISTRY.pin(cap)
        named = pin in (o['model'], f"{OLLAMA.id}/{o['model']}")
        return ('ollama', None, o['model'] if named or not model else model)
    cl = _integration_client(o)
    return ('integration', cl, o['model']) if cl is not None and hasattr(cl, 'complete') else None


def chat_ready(cap='llm.chat', local_only=False):
    """Whether something can answer this use at all (before any item is known). local_only: for prompts that name no
    items (they never reach a cloud service)."""
    if _auto(cap) and config.OLLAMA_URL:
        return True
    return (REGISTRY.resolve(cap, cloud_ok=False) if local_only else REGISTRY.resolve(cap)) is not None


def vision_ready():
    """Whether photos can be described: the vision model (photos.vlm_model) in Ollama, or a chosen connection."""
    if not _auto('vlm.chat'):
        return REGISTRY.resolve('vlm.chat') is not None
    try:
        return any(o.get('cap') == 'vlm.chat' and o.get('model') == config.VLM_MODEL and o.get('healthy', True) for o in REGISTRY.offers())
    except Exception:
        return False


def complete(prompt, schema, model, images=None, temperature=0.2, max_tokens=300, ctx=8192, items=None, send='content'):
    """A JSON object from the chosen chat model (thinking off and a JSON schema for Ollama; the service's own way for a
    connection). `items`: the files the prompt is about; a cloud service is used only when the gate clears them."""
    cap = 'vlm.chat' if images else 'llm.chat'
    r = chat_route(cap, model, items, send)
    if not r:
        raise NoProvider(cap)
    how, cl, m = r
    if how == 'integration':
        out = cl.complete(prompt, m, schema=schema, max_tokens=max_tokens, images=images)
        return out if isinstance(out, dict) else {}
    msg = {'role': 'user', 'content': prompt}
    if images:
        import base64
        msg['images'] = [base64.b64encode(i).decode() for i in images]
    body = json.dumps({'model': m, 'stream': False, 'think': False, 'format': schema, 'keep_alive': '5m',
                       'options': {'temperature': temperature, 'num_predict': max_tokens, 'num_ctx': ctx}, 'messages': [msg]})
    data = json.loads(ml._request(config.OLLAMA_URL, 'POST', '/api/chat', body, {'Content-Type': 'application/json'}, retries=1))
    return json.loads((data.get('message') or {}).get('content') or '{}')


def caption(jpeg, folders, path=None):
    """Three tags and a folder guess from the vision model: the main Ollama's photos.vlm_model, or the chosen connection
    (a cloud one only for a photo the gate clears)."""
    r = chat_route('vlm.chat', config.VLM_MODEL, [path] if path else None)
    if r and r[0] == 'integration':
        prompt, schema = ml.vision_ask(folders)
        return ml.vision_result(r[1].complete(prompt, r[2], schema=schema, max_tokens=120, images=[jpeg]), folders, f'{r[1].id}/{r[2]}')
    if r is None and not _auto('vlm.chat'):
        raise NoProvider('vlm.chat')
    return ml.vision_tags(jpeg, folders)


def embed_semantic(texts, model):
    """Text-to-text embeddings (unit vectors) from Ollama's /api/embed."""
    body = json.dumps({'model': model, 'input': list(texts), 'keep_alive': '5m'})
    data = json.loads(ml._request(config.OLLAMA_URL, 'POST', '/api/embed', body, {'Content-Type': 'application/json'}, retries=1))
    out = []
    for v in data.get('embeddings') or []:
        a = np.asarray(v, dtype=np.float32)
        n = np.linalg.norm(a)
        out.append(a / n if n else a)
    return out


# ------------------------------------------------------------------ capabilities served by integrations (WP25)

def _integration_client(offer_):
    from .. import integrations
    return integrations.client(offer_['provider']) if offer_ and offer_.get('provider') not in (OLLAMA.id, None) else None


def embed_doc(texts, prefer=None, items=None, send='content'):
    """Document embeddings (unit vectors) from whichever provider the registry picks for embed.text.doc. One call is one
    space: when the gate does not clear every item, the whole batch stays local."""
    o = route('embed.text.doc', items, send, prefer=prefer)
    if not o:
        raise NoProvider('embed.text.doc')
    if o['provider'] == OLLAMA.id:
        return embed_semantic(texts, o['model'])
    cl = _integration_client(o)
    out = []
    for v in cl.embed(texts, o['model']):
        a = np.asarray(v, dtype=np.float32)
        n = np.linalg.norm(a)
        out.append(a / n if n else a)
    return out


def transcribe(host_path, prefer=None, language=None):
    """{text, segments} for an audio or video file through a transcription connection (asr.transcribe). A cloud
    service only for a recording the gate clears."""
    o = route('asr.transcribe', [host_path], prefer=prefer)
    if not o:
        raise NoProvider('asr.transcribe')
    cl = _integration_client(o)
    return cl.transcribe(host_path, model=o['model'] or None, language=language)


def place_name(lat, lon, items=None):
    """A place for a point ({city, admin1, cc, country, km, source}), or None: the built-in list, or the chosen
    place-name connection (a cloud one only for photos the gate clears, by name). Answers are cached by rounded point."""
    from .. import geo
    o = route('geo.reverse', items, send='names')
    if not o:
        return None
    if o['provider'] == GEONAMES.id:
        return geo.reverse(lat, lon) if geo.installed() else None
    cl = _integration_client(o)
    if cl is None or not hasattr(cl, 'reverse'):
        return None
    return geo.remote_reverse(o['provider'], cl, lat, lon)
